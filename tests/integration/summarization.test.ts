/**
 * Integration tests for the summarization router's read path.
 *
 * The key security invariant: cached AI summaries are re-sanitized on read with
 * the *current* sanitizer rules before being returned for `dangerouslySetInnerHTML`
 * rendering. This means a rules change that closes a sanitizer hole reaches every
 * stored summary on the next read, with no version column or migration (see the
 * read-path comment in src/server/services/summarization.ts). These tests lock
 * that in so the sanitize-on-read guarantee can't be silently dropped.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { users, entrySummaries } from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { createCaller } from "../../src/server/trpc/root";
import { getAppErrorCode } from "../../src/server/errors";
import { DEFAULT_SUMMARIZATION_MODELS } from "../../src/lib/summarization/constants";
import { PLAN_LIMITS } from "../../src/lib/plans";
import { CURRENT_PROMPT_VERSION } from "../../src/server/services/summarization";
import {
  createAuthContext,
  createTestEntry,
  createTestEntrySummary,
  createTestFeed,
  createTestSubscription,
  createTestUser,
  createTestUserEntries,
  withPlanLimits,
} from "./helpers";

/**
 * Creates an entry and makes it reachable the way the app does. The router
 * reads through `visible_entries`, so a `user_entries` row alone isn't enough:
 * an ordinary entry also needs an active subscription (`unsubscribed: true`
 * soft-deletes it, hiding an unstarred entry), while a `saved: true` article
 * lives in the per-user saved feed and is visible on its type alone.
 */
async function createVisibleEntry(
  userId: string,
  contentHash: string,
  options: {
    unsubscribed?: boolean;
    saved?: boolean;
    fullContentHash?: string;
    contentCleaned?: string;
  } = {}
): Promise<string> {
  const now = new Date();
  let owner: string; // the entry's feed, or for a saved article its user
  if (options.saved) {
    owner = userId;
  } else {
    // The fetch timestamps are what make the entry current for this
    // subscription; createTestFeed builds a never-polled feed.
    owner = await createTestFeed({
      title: "Test Feed",
      lastFetchedAt: now,
      lastEntriesUpdatedAt: now,
    });
    await createTestSubscription(userId, owner, {
      unsubscribedAt: options.unsubscribed ? now : null,
    });
  }
  const entryId = await createTestEntry(owner, {
    type: options.saved ? "saved" : "web",
    title: "Test Entry",
    contentCleaned: options.contentCleaned ?? "<p>Some article content to summarize.</p>",
    // The summary cache is keyed off this, so it's the caller's value verbatim.
    contentHash,
    ...(options.fullContentHash
      ? {
          fullContentHash: options.fullContentHash,
          fullContentCleaned: "<p>The full article body, fetched from the site.</p>",
        }
      : {}),
    fetchedAt: now,
  });
  // Not createTestEntry's `userIds`, which can't express the explicit change
  // stamps. subscription_id is filled by the user_entries_fill_denormalized
  // trigger.
  await createTestUserEntries({
    userId,
    entryId,
    read: false,
    starred: false,
    readChangedAt: now,
    starredChangedAt: now,
    updatedAt: now,
  });
  return entryId;
}

const createdUserIds: string[] = [];
const PROVIDER_ENV = [
  "ANTHROPIC_API_KEY",
  "CEREBRAS_API_KEY",
  "OPENROUTER_API_KEY",
  "SUMMARIZATION_MODEL",
  "SERVER_KEY_MODELS",
  "SERVER_KEY_MAX_INPUT_PRICE",
  "SERVER_KEY_MAX_OUTPUT_PRICE",
  "SERVER_KEY_MAX_SPEECH_PRICE",
  "ANTHROPIC_BASE_URL",
  "API_KEY_ENCRYPTION_KEY",
] as const;
const previousEnv = Object.fromEntries(PROVIDER_ENV.map((name) => [name, process.env[name]]));

/**
 * What the stand-in for Anthropic answers every request with, unless a test
 * says otherwise: an error, or for a 200, a summary of `message`.
 */
const PROVIDER_REFUSAL = { status: 400, type: "invalid_request_error", message: "stub refused" };
let providerAnswer = PROVIDER_REFUSAL;
/** A key the stand-in refuses (401), whatever `providerAnswer` says. */
let refusedKey: string | null = null;
let providerRequests = 0;
let providerStub: Server;

/** Expects `promise` to fail after the router sent the stand-in a request. */
async function expectProviderFailure(promise: Promise<unknown>): Promise<void> {
  const before = providerRequests;
  await expect(promise).rejects.toThrow("Failed to generate summary");
  expect(providerRequests).toBe(before + 1);
}

beforeAll(async () => {
  // Make summarization "available" via the server key so the router reaches the
  // cached read path. Nothing else is configured, so a developer's own keys
  // can't turn a failing generation into a real call; generation goes to a
  // local stand-in for Anthropic that refuses it. The SDK reads
  // ANTHROPIC_BASE_URL when a client is made.
  for (const name of PROVIDER_ENV) delete process.env[name];
  providerStub = createServer((req, res) => {
    providerRequests++;
    req.resume();
    req.on("end", () => {
      if (refusedKey && req.headers.authorization === `Bearer ${refusedKey}`) {
        res.writeHead(401, { "Content-Type": "application/json", "x-should-retry": "false" });
        res.end(
          JSON.stringify({
            type: "error",
            error: { type: "authentication_error", message: "invalid key" },
          })
        );
        return;
      }
      res.writeHead(providerAnswer.status, {
        "Content-Type": "application/json",
        // Otherwise the SDK retries a 429/5xx itself, with backoff.
        "x-should-retry": "false",
      });
      res.end(
        JSON.stringify(
          providerAnswer.status === 200
            ? {
                id: "msg_stub",
                type: "message",
                role: "assistant",
                model: "claude-test",
                content: [{ type: "text", text: `<summary>${providerAnswer.message}</summary>` }],
                stop_reason: "end_turn",
                usage: { input_tokens: 1, output_tokens: 1 },
              }
            : {
                type: "error",
                error: { type: providerAnswer.type, message: providerAnswer.message },
              }
        )
      );
    });
  });
  await new Promise<void>((resolve) => providerStub.listen(0, "127.0.0.1", resolve));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(providerStub.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-server-key";
  process.env.API_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});

afterAll(async () => {
  await new Promise<void>((resolve) => providerStub.close(() => resolve()));
  for (const name of PROVIDER_ENV) {
    const previous = previousEnv[name];
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
  for (const userId of createdUserIds) {
    await db.delete(users).where(eq(users.id, userId));
  }
});

describe("summarization.generate cached read path", () => {
  let userId: string;

  beforeEach(async () => {
    userId = await createTestUser({ emailPrefix: "summ" });
    createdUserIds.push(userId);
  });

  it("re-sanitizes a cached summary containing disallowed HTML on read", async () => {
    const contentHash = `hash-${generateUuidv7()}`;
    const entryId = await createVisibleEntry(userId, contentHash);

    // Simulate a summary stored before a sanitizer hardening: it still carries a
    // <script> tag and an inline event handler that the current sanitizer strips.
    await createTestEntrySummary(
      userId,
      contentHash,
      '<p onclick="steal()">Summary body</p><script>alert(1)</script><img src=x onerror="alert(2)">'
    );

    const caller = createCaller(await createAuthContext(userId));
    const result = await caller.summarization.generate({ entryId, useFullContent: false });

    expect(result.cached).toBe(true);
    // The safe text survives; the dangerous markup is gone.
    expect(result.summary).toContain("Summary body");
    expect(result.summary).not.toContain("<script>");
    expect(result.summary.toLowerCase()).not.toContain("onclick");
    expect(result.summary.toLowerCase()).not.toContain("onerror");
  });
});

describe("summarization.generate entry visibility", () => {
  let userId: string;

  beforeEach(async () => {
    userId = await createTestUser({ emailPrefix: "summ" });
    createdUserIds.push(userId);
  });

  // The router reads through `visible_entries`, so it applies exactly the rule
  // the entry list does: a `user_entries` row alone doesn't grant access (#1468).
  it("rejects an entry hidden by visibility even though a user_entries row exists", async () => {
    const entryId = await createVisibleEntry(userId, `hash-${generateUuidv7()}`, {
      unsubscribed: true,
    });
    const caller = createCaller(await createAuthContext(userId));

    await expect(caller.summarization.generate({ entryId })).rejects.toThrow("Entry not found");
  });

  it("rejects another user's entry", async () => {
    const otherUserId = await createTestUser({ emailPrefix: "summ" });
    createdUserIds.push(otherUserId);
    const entryId = await createVisibleEntry(otherUserId, `hash-${generateUuidv7()}`);
    const caller = createCaller(await createAuthContext(userId));

    await expect(caller.summarization.generate({ entryId })).rejects.toThrow("Entry not found");
  });

  // ...and the arm of that rule with no subscription row at all still resolves,
  // which is the risk in reading through the view.
  it("summarizes a saved article, which has no subscription row", async () => {
    const contentHash = `hash-${generateUuidv7()}`;
    const entryId = await createVisibleEntry(userId, contentHash, { saved: true });
    await createTestEntrySummary(userId, contentHash, "<p>Saved article summary</p>");

    const caller = createCaller(await createAuthContext(userId));
    const result = await caller.summarization.generate({ entryId, useFullContent: false });

    expect(result.cached).toBe(true);
    expect(result.summary).toContain("Saved article summary");
  });
});

/**
 * `regenerate: true` is documented as "skip the cache and regenerate", and the
 * REST/OpenAPI and MCP surfaces can send it without `useFullContent` (the web
 * client always sends the flag). These lock in that the `useFullContent`-omitted
 * branch honours it too.
 *
 * Once the router gets past the cache, the stand-in provider refuses the
 * request, and reaching that error is itself the proof that the cached summary
 * was not served.
 */
describe("summarization.generate regenerate bypasses the cache", () => {
  async function createUser(): Promise<string> {
    const userId = await createTestUser({ emailPrefix: "summ" });
    createdUserIds.push(userId);
    return userId;
  }

  it("skips the cached feed summary when regenerate is true", async () => {
    const userId = await createUser();
    const contentHash = `hash-${generateUuidv7()}`;
    const entryId = await createVisibleEntry(userId, contentHash);
    await createTestEntrySummary(userId, contentHash, "<p>Cached feed summary</p>", {
      modelId: DEFAULT_SUMMARIZATION_MODELS.anthropic,
    });

    const caller = createCaller(await createAuthContext(userId));

    await expectProviderFailure(caller.summarization.generate({ entryId, regenerate: true }));

    // The failed regeneration leaves the stored summary for the next read.
    const [row] = await db
      .select()
      .from(entrySummaries)
      .where(eq(entrySummaries.userId, userId))
      .limit(1);
    expect(row.summaryText).toContain("Cached feed summary");
  });

  it("skips the cached full-content summary when regenerate is true", async () => {
    const userId = await createUser();
    const contentHash = `hash-${generateUuidv7()}`;
    const fullContentHash = `full-hash-${generateUuidv7()}`;
    const entryId = await createVisibleEntry(userId, contentHash, { fullContentHash });
    await createTestEntrySummary(userId, fullContentHash, "<p>Cached full-content summary</p>", {
      modelId: DEFAULT_SUMMARIZATION_MODELS.anthropic,
    });

    const caller = createCaller(await createAuthContext(userId));

    // Control: without the flag the full-content summary is served.
    const cached = await caller.summarization.generate({ entryId });
    expect(cached.cached).toBe(true);
    expect(cached.summary).toContain("Cached full-content summary");

    await expectProviderFailure(caller.summarization.generate({ entryId, regenerate: true }));
  });
});

/**
 * One rule for every caller (#2514): pick the content (full content when the
 * caller asks for it, or doesn't say and it has been fetched), and serve its
 * stored summary unless an older built-in prompt made it. The web always sends
 * `useFullContent`; the native app never does.
 */
describe("summarization.generate replaces a summary from an older prompt version", () => {
  afterEach(() => {
    providerAnswer = PROVIDER_REFUSAL;
  });

  it.each([
    { useFullContent: undefined, fullContent: false, summarizes: "feed" },
    { useFullContent: undefined, fullContent: true, summarizes: "full" },
    { useFullContent: false, fullContent: true, summarizes: "feed" },
    { useFullContent: true, fullContent: true, summarizes: "full" },
  ] as const)(
    "useFullContent $useFullContent, full content fetched: $fullContent",
    async ({ useFullContent, fullContent, summarizes }) => {
      providerAnswer = { status: 200, type: "", message: "Fresh summary" };
      const userId = await createTestUser({ emailPrefix: "summ" });
      createdUserIds.push(userId);
      const contentHash = `hash-${generateUuidv7()}`;
      const fullContentHash = `full-hash-${generateUuidv7()}`;
      const entryId = await createVisibleEntry(userId, contentHash, {
        ...(fullContent ? { fullContentHash } : {}),
      });
      const summarizedHash = summarizes === "full" ? fullContentHash : contentHash;
      await createTestEntrySummary(userId, summarizedHash, "<p>Old summary</p>", {
        modelId: DEFAULT_SUMMARIZATION_MODELS.anthropic,
        promptVersion: CURRENT_PROMPT_VERSION - 1,
      });

      const caller = createCaller(await createAuthContext(userId));
      const result = await caller.summarization.generate({ entryId, useFullContent });

      expect(result.cached).toBe(false);
      expect(result.summary).toContain("Fresh summary");
      const rows = await db.select().from(entrySummaries).where(eq(entrySummaries.userId, userId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        contentHash: summarizedHash,
        promptVersion: CURRENT_PROMPT_VERSION,
      });
    }
  );
});

/**
 * `entry_summaries` is unique on `(user_id, content_hash)`, so two requests for
 * the same entry from one user at the same time (a double-click, or the web
 * client and an MCP client together) both generate and both write. They must
 * converge on one row, not fail on a unique violation.
 */
describe("summarization.generate concurrent requests", () => {
  afterEach(() => {
    providerAnswer = PROVIDER_REFUSAL;
  });

  it("both succeed and leave one summary", async () => {
    providerAnswer = { status: 200, type: "", message: "Concurrent summary" };
    const userId = await createTestUser({ emailPrefix: "summ" });
    createdUserIds.push(userId);
    const contentHash = `hash-${generateUuidv7()}`;
    const entryId = await createVisibleEntry(userId, contentHash);
    const callers = await Promise.all([
      createAuthContext(userId).then(createCaller),
      createAuthContext(userId).then(createCaller),
    ]);

    const results = await Promise.all(
      callers.map((caller) => caller.summarization.generate({ entryId }))
    );

    // The second request may start after the first stored its summary, and
    // then serves it from the cache.
    expect(results.some((result) => !result.cached)).toBe(true);
    for (const result of results) {
      expect(result.summary).toContain("Concurrent summary");
    }
    const rows = await db.select().from(entrySummaries).where(eq(entrySummaries.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].summaryText).toContain("Concurrent summary");
  });
});

/** Provider failures, answered by the stand-in with the status each test sets. */
describe("summarization.generate provider failures", () => {
  beforeEach(() => {
    providerRequests = 0;
  });

  afterEach(() => {
    providerAnswer = PROVIDER_REFUSAL;
  });

  async function setUp(): Promise<{
    caller: ReturnType<typeof createCaller>;
    entryId: string;
    userId: string;
  }> {
    const userId = await createTestUser({ emailPrefix: "summ" });
    createdUserIds.push(userId);
    const entryId = await createVisibleEntry(userId, `hash-${generateUuidv7()}`);
    return { caller: createCaller(await createAuthContext(userId)), entryId, userId };
  }

  async function failure(promise: Promise<unknown>): Promise<TRPCError> {
    const error = await promise.then(
      () => null,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(TRPCError);
    return error as TRPCError;
  }

  it("answers a busy provider as retryable and tries again on the next request", async () => {
    providerAnswer = { status: 529, type: "overloaded_error", message: "Overloaded" };
    const { caller, entryId } = await setUp();

    const error = await failure(caller.summarization.generate({ entryId }));
    expect(error.code).toBe("TOO_MANY_REQUESTS");
    expect(getAppErrorCode(error)).toBe("AI_PROVIDER_BUSY");

    // The app's plain retry (no `regenerate`) reaches the provider.
    await failure(caller.summarization.generate({ entryId }));
    expect(providerRequests).toBe(2);
  });

  it("keeps the provider's message to itself on the server's key", async () => {
    providerAnswer = {
      status: 401,
      type: "authentication_error",
      message: "Key for operator account acct-1234 was revoked",
    };
    const { caller, entryId } = await setUp();

    const error = await failure(caller.summarization.generate({ entryId }));
    expect(error.code).toBe("INTERNAL_SERVER_ERROR");
    expect(error.message).toBe("Failed to generate summary. Please try again later.");
  });

  it("passes the provider's message on when the user's own key was rejected", async () => {
    providerAnswer = { status: 401, type: "authentication_error", message: "invalid x-api-key" };
    const { caller, entryId } = await setUp();
    await caller.users["me.updatePreferences"]({ apiKeys: { anthropic: "sk-ant-user-key" } });

    const error = await failure(caller.summarization.generate({ entryId }));
    expect(error.code).toBe("BAD_REQUEST");
    expect(getAppErrorCode(error)).toBe("AI_PROVIDER_REJECTED");
    expect(error.message).toBe("Anthropic rejected the request: invalid x-api-key");
  });

  it("records nothing, so the next request tries again and can succeed", async () => {
    providerAnswer = { status: 401, type: "authentication_error", message: "invalid x-api-key" };
    const { caller, entryId, userId } = await setUp();

    await failure(caller.summarization.generate({ entryId }));
    expect(await db.select().from(entrySummaries).where(eq(entrySummaries.userId, userId))).toEqual(
      []
    );

    // The same plain request, straight away: no backoff turns it away.
    await failure(caller.summarization.generate({ entryId }));
    expect(providerRequests).toBe(2);

    providerAnswer = { status: 200, type: "", message: "It worked this time" };
    const result = await caller.summarization.generate({ entryId });
    expect(result.cached).toBe(false);
    expect(result.summary).toContain("It worked this time");
    expect(providerRequests).toBe(3);
  });

  describe("on a plan (#2225)", () => {
    async function onPlan(plan: "free" | "paid") {
      const set = await setUp();
      await db.update(users).set({ plan }).where(eq(users.id, set.userId));
      return set;
    }
    const oneSummary = {
      quotas: { ...PLAN_LIMITS.paid.quotas, summaries: { burst: 1, perDay: 1 } },
    };

    it("counts summaries on the server's key, refusing past the quota without calling anyone", async () => {
      providerAnswer = { status: 200, type: "", message: "Summary" };
      const { caller, entryId, userId } = await onPlan("paid");
      const other = await createVisibleEntry(userId, `hash-${generateUuidv7()}`);

      await withPlanLimits("paid", oneSummary, async () => {
        await caller.summarization.generate({ entryId });
        const error = await failure(caller.summarization.generate({ entryId: other }));
        expect(getAppErrorCode(error)).toBe("QUOTA_EXCEEDED");
        expect(providerRequests).toBe(1);
      });
    });

    it("doesn't count summaries on the user's own key", async () => {
      providerAnswer = { status: 200, type: "", message: "Summary" };
      const { caller, entryId, userId } = await onPlan("paid");
      await caller.users["me.updatePreferences"]({ apiKeys: { anthropic: "sk-ant-user-key" } });
      const other = await createVisibleEntry(userId, `hash-${generateUuidv7()}`);

      await withPlanLimits("paid", oneSummary, async () => {
        await caller.summarization.generate({ entryId });
        await caller.summarization.generate({ entryId: other });
        expect(providerRequests).toBe(2);
      });
    });

    it("counts a failover from the user's refused key onto the server's", async () => {
      providerAnswer = { status: 200, type: "", message: "Summary" };
      const { caller, entryId, userId } = await onPlan("paid");
      await caller.users["me.updatePreferences"]({ apiKeys: { anthropic: "sk-ant-user-key" } });
      const other = await createVisibleEntry(userId, `hash-${generateUuidv7()}`);
      refusedKey = "sk-ant-user-key";
      vi.stubEnv("MODEL_FAILOVER", `${DEFAULT_SUMMARIZATION_MODELS.anthropic},anthropic:backup`);
      try {
        await withPlanLimits("paid", oneSummary, async () => {
          // Refused on their key, then said on the server's, which counts.
          await caller.summarization.generate({ entryId });
          expect(providerRequests).toBe(2);
          // Out of quota: no failover, just their key's refusal.
          await expect(caller.summarization.generate({ entryId: other })).rejects.toThrow();
          expect(providerRequests).toBe(3);
        });
      } finally {
        refusedKey = null;
        vi.unstubAllEnvs();
      }
    });

    it("isn't available on the server's key to a plan without its models", async () => {
      const { caller, entryId } = await onPlan("free");

      vi.stubEnv("PLAN_FREE_SERVER_KEY_MODELS", "none");
      try {
        expect(await caller.summarization.isAvailable()).toEqual({ available: false });
        const error = await failure(caller.summarization.generate({ entryId }));
        expect(getAppErrorCode(error)).toBe("AI_NOT_CONFIGURED");
        expect(providerRequests).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("refuses, without calling anyone, content that's only a script and a stylesheet", async () => {
    providerAnswer = { status: 200, type: "", message: "Summary" };
    const userId = await createTestUser({ emailPrefix: "summ" });
    createdUserIds.push(userId);
    const entryId = await createVisibleEntry(userId, `hash-${generateUuidv7()}`, {
      contentCleaned: "<style>p { color: red; }</style><script>track();</script>",
    });
    const caller = createCaller(await createAuthContext(userId));

    const error = await failure(caller.summarization.generate({ entryId }));
    expect(error.code).toBe("BAD_REQUEST");
    expect(error.message).toBe("Entry has no content to summarize");
    expect(providerRequests).toBe(0);
  });

  it("says so, without calling anyone, when the user's saved key can't be read", async () => {
    const { caller, entryId } = await setUp();
    await caller.users["me.updatePreferences"]({ apiKeys: { anthropic: "sk-ant-user-key" } });
    const savedUnder = process.env.API_KEY_ENCRYPTION_KEY;
    process.env.API_KEY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
    try {
      const error = await failure(caller.summarization.generate({ entryId }));
      expect(error.code).toBe("BAD_REQUEST");
      expect(getAppErrorCode(error)).toBe("AI_PROVIDER_KEY_UNREADABLE");
      expect(error.message).toBe(
        "Your saved Anthropic API key can't be read; enter it again in Settings."
      );
      // Not quietly on the server's key instead.
      expect(providerRequests).toBe(0);
    } finally {
      process.env.API_KEY_ENCRYPTION_KEY = savedUnder;
    }
  });
});
