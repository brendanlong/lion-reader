import { afterEach, describe, expect, it, vi } from "vitest";
import { openRouterSpeech } from "@/server/services/openrouter";

describe("openRouterSpeech", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fails, so the request can fail over, when the answer has no audio (#2207)", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(new ReadableStream({ start: (controller) => controller.close() }), {
          headers: { "Content-Type": "audio/pcm;rate=24000;channels=1" },
        })
    );
    await expect(
      openRouterSpeech("key", "model", "voice", "Hi.", new AbortController().signal)
    ).rejects.toThrow("Speech audio was empty");
  });
});
