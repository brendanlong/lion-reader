import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import {
  BUSY_FIRST_WAIT_MS,
  BUSY_RETRY_AFTER_SECONDS,
  KEPT_VOICE_FAILURE_TTL_MS,
  speakWhenFree,
  speechErrorAnswer,
  SpeechRejectedError,
  SpeechRequestError,
  SpeechUnavailableError,
} from "@/server/services/speech";
import {
  classifyProviderError,
  classifyProviderStatus,
  ProviderBusyError,
  providerError,
  ProviderRejectedError,
} from "@/server/services/provider-errors";

const signal = () => new AbortController().signal;

describe("speakWhenFree", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Waits by moving the clock. */
  const advance = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  };

  it("asks a busy provider again until it answers", async () => {
    let calls = 0;
    const result = await speakWhenFree(
      async () => {
        if (++calls < 3) throw new ProviderBusyError("busy", 0);
        return "speech";
      },
      signal(),
      undefined,
      advance
    );
    expect(result).toBe("speech");
    expect(calls).toBe(3);
  });

  it("asks again when the provider couldn't be reached", async () => {
    let calls = 0;
    const result = await speakWhenFree(
      async () => {
        if (++calls < 2) throw new TypeError("fetch failed");
        return "speech";
      },
      signal(),
      undefined,
      advance
    );
    expect(result).toBe("speech");
    expect(calls).toBe(2);
  });

  it("passes the busy error on once it has waited long enough", async () => {
    const busy = new ProviderBusyError("busy", 10);
    await expect(
      speakWhenFree(
        async () => {
          throw busy;
        },
        signal(),
        1_000,
        advance
      )
    ).rejects.toBe(busy);
  });

  it("counts only its waits against the budget, not time spent asking (#2207)", async () => {
    let calls = 0;
    const result = await speakWhenFree(
      async () => {
        // As long as the whole budget: a host that never started speaking.
        await advance(2 * BUSY_FIRST_WAIT_MS);
        if (++calls < 2) throw new ProviderBusyError("busy", null);
        return "speech";
      },
      signal(),
      2 * BUSY_FIRST_WAIT_MS,
      advance
    );
    expect(result).toBe("speech");
  });

  it("gives up on a provider that stays unreachable within the same budget", async () => {
    let calls = 0;
    const unreachable = new TypeError("fetch failed");
    await expect(
      speakWhenFree(
        async () => {
          calls++;
          throw unreachable;
        },
        signal(),
        2 * BUSY_FIRST_WAIT_MS,
        advance
      )
    ).rejects.toBe(unreachable);
    // The first wait (jittered, at most 1.2x) fits in the budget; the doubled
    // second one (at least 0.8x of twice that) doesn't.
    expect(calls).toBe(2);
  });

  it("doesn't retry other failures, and stops when the client goes away", async () => {
    let calls = 0;
    await expect(
      speakWhenFree(async () => {
        calls++;
        throw new Error("refused");
      }, signal())
    ).rejects.toThrow("refused");
    expect(calls).toBe(1);

    const controller = new AbortController();
    let asked!: () => void;
    const busyOnce = new Promise<void>((resolve) => (asked = resolve));
    const waiting = speakWhenFree(async () => {
      asked();
      throw new ProviderBusyError("busy", 1);
    }, controller.signal);
    // While it waits to ask again.
    await busyOnce;
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("providerError", () => {
  it("is a busy error for 429, with how long to wait", async () => {
    const error = await providerError(
      "BreezeBlue",
      new Response(JSON.stringify({ detail: "Your plan's concurrent generation limit" }), {
        status: 429,
        headers: { "Retry-After": "3" },
      })
    );
    expect(error).toBeInstanceOf(ProviderBusyError);
    expect((error as ProviderBusyError).retryAfterSeconds).toBe(3);
    expect(error.message).toContain("concurrent generation limit");
  });

  it("reads OpenAI-style messages, and is a rejection for the provider's refusals", async () => {
    const error = await providerError(
      "OpenRouter",
      new Response(JSON.stringify({ error: { message: "No credits" } }), { status: 402 })
    );
    expect(error).not.toBeInstanceOf(ProviderBusyError);
    expect(error).toBeInstanceOf(ProviderRejectedError);
    expect(error).toMatchObject({ provider: "OpenRouter", detail: "No credits" });
    expect(error.message).toBe("OpenRouter request failed with status 402: No credits");
  });

  it("isn't a rejection for a request made without a key", async () => {
    const error = await providerError("DeepInfra", new Response("{}", { status: 403 }), {
      keyed: false,
    });
    expect(error).not.toBeInstanceOf(ProviderRejectedError);
  });

  it("is a busy error for a timeout, an overloaded or unavailable provider", async () => {
    for (const status of [408, 502, 503, 504, 529]) {
      const error = await providerError("DeepInfra", new Response("oops", { status }));
      expect(error).toBeInstanceOf(ProviderBusyError);
      expect((error as ProviderBusyError).retryAfterSeconds).toBeNull();
    }
  });

  it("is a plain error for other trouble", async () => {
    for (const status of [409, 500]) {
      const error = await providerError("DeepInfra", new Response("oops", { status }));
      expect(error).not.toBeInstanceOf(ProviderRejectedError);
      expect(error).not.toBeInstanceOf(ProviderBusyError);
      expect(error.message).toBe(`DeepInfra request failed with status ${status}`);
    }
  });
});

describe("classifyProviderStatus", () => {
  it.each([
    [408, "busy"],
    [429, "busy"],
    [502, "busy"],
    [503, "busy"],
    [504, "busy"],
    [529, "busy"],
    [400, "rejected"],
    [401, "rejected"],
    [402, "rejected"],
    [403, "rejected"],
    [409, "failed"],
    [500, "failed"],
  ] as const)("%i is %s", (status, expected) => {
    expect(classifyProviderStatus(status)).toBe(expected);
  });

  it("never calls a keyless request's answer a rejection", () => {
    expect(classifyProviderStatus(403, { keyed: false })).toBe("failed");
    expect(classifyProviderStatus(429, { keyed: false })).toBe("busy");
  });
});

describe("classifyProviderError", () => {
  it("treats a busy answer and an unreachable provider as busy", () => {
    expect(classifyProviderError(new ProviderBusyError("busy", null))).toBe("busy");
    expect(classifyProviderError(new TypeError("fetch failed"))).toBe("busy");
    expect(classifyProviderError(new DOMException("timed out", "TimeoutError"))).toBe("busy");
  });

  it("passes on rejections, and calls anything else a failure", () => {
    expect(classifyProviderError(new ProviderRejectedError("402", "DeepInfra", null, 402))).toBe(
      "rejected"
    );
    expect(classifyProviderError(new DOMException("gone", "AbortError"))).toBe("failed");
    expect(classifyProviderError(new Error("oops"))).toBe("failed");
  });
});

describe("speechErrorAnswer", () => {
  it("tells the client to come back when the provider asked, or when the catalog may be back", () => {
    expect(speechErrorAnswer(new ProviderBusyError("busy", 2.5), {})).toMatchObject({
      status: 503,
      headers: { "Retry-After": "3" },
    });
    expect(speechErrorAnswer(new ProviderBusyError("busy", null), {})).toMatchObject({
      status: 503,
      headers: { "Retry-After": String(Math.ceil(BUSY_RETRY_AFTER_SECONDS)) },
    });
    expect(speechErrorAnswer(new SpeechUnavailableError("try again shortly"), {})).toMatchObject({
      status: 503,
      message: "try again shortly",
      headers: { "Retry-After": String(Math.ceil(KEPT_VOICE_FAILURE_TTL_MS / 1000)) },
    });
  });

  it("ends narration with the message a refusal is written to show", () => {
    expect(speechErrorAnswer(new SpeechRequestError("No such model"), {})).toEqual({
      status: 400,
      code: "BAD_REQUEST",
      message: "No such model",
      headers: {},
    });
    expect(speechErrorAnswer(new SpeechRejectedError("Check your key"), {})).toEqual({
      status: 422,
      code: "UNPROCESSABLE_CONTENT",
      message: "Check your key",
      headers: {},
    });
  });

  it("doesn't show anything else's message", () => {
    const answer = speechErrorAnswer(new Error("bucket password is hunter2"), {});
    expect(answer.status).toBe(500);
    expect(answer.message).not.toContain("hunter2");
  });
});
