/**
 * Integration tests for a feed's fetch schedule on its own row (#2510).
 */

import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { feeds, subscriptions, users } from "../../src/server/db/schema";
import {
  claimDueFeed,
  finishFeedFetch,
  finishThrownFeedFetch,
  requestFeedRefresh,
  scheduleFeedFetchBy,
  scheduleFeedForSubscriber,
  unscheduleUnsubscribedFeed,
} from "../../src/server/feed/fetch-schedule";
import { STALE_JOB_THRESHOLD_MS } from "../../src/server/jobs/queue";
import { createSubscription } from "../../src/server/services/subscribe";
import {
  createTestFeed,
  createTestSubscription,
  createTestUser,
  holdTransaction,
  waitForLockWaiter,
} from "./helpers";

const HOUR_MS = 60 * 60 * 1000;

async function readFeed(feedId: string) {
  const [feed] = await db.select().from(feeds).where(eq(feeds.id, feedId));
  return feed;
}

async function cleanup(): Promise<void> {
  await db.delete(subscriptions);
  await db.delete(feeds);
  await db.delete(users);
}

beforeEach(cleanup);
afterAll(cleanup);

describe("claimDueFeed", () => {
  it("claims the earliest-due feed and marks it running", async () => {
    await createTestFeed({ nextFetchAt: new Date(Date.now() - 1000) });
    const earliest = await createTestFeed({ nextFetchAt: new Date(Date.now() - 2000) });

    const claimed = await claimDueFeed();

    expect(claimed?.id).toBe(earliest);
    expect((await readFeed(earliest)).fetchStartedAt).not.toBeNull();
  });

  it("skips feeds that aren't due, are unscheduled, or are running", async () => {
    await createTestFeed({ nextFetchAt: new Date(Date.now() + HOUR_MS) });
    await createTestFeed({ nextFetchAt: null });
    await createTestFeed({ nextFetchAt: new Date(), fetchStartedAt: new Date() });

    expect(await claimDueFeed()).toBeNull();
  });

  it("claims a feed whose fetch has been running past the stale threshold", async () => {
    const feedId = await createTestFeed({
      nextFetchAt: new Date(),
      fetchStartedAt: new Date(Date.now() - STALE_JOB_THRESHOLD_MS - 1000),
    });

    expect((await claimDueFeed())?.id).toBe(feedId);
  });

  it("never hands one feed to two concurrent claims", async () => {
    await createTestFeed({ nextFetchAt: new Date() });

    const claims = await Promise.all(Array.from({ length: 5 }, () => claimDueFeed()));

    expect(claims.filter((feed) => feed !== null)).toHaveLength(1);
  });
});

describe("finishFeedFetch", () => {
  async function claimFeed(overrides: Partial<typeof feeds.$inferInsert> = {}) {
    const feedId = await createTestFeed({ nextFetchAt: new Date(), ...overrides });
    const claimed = await claimDueFeed();
    expect(claimed?.id).toBe(feedId);
    return claimed!;
  }

  it("records a success: next fetch, no failures, no longer running", async () => {
    const claimed = await claimFeed({ consecutiveFailures: 3, lastError: "boom" });
    const next = new Date(Date.now() + HOUR_MS);

    await finishFeedFetch(claimed, { success: true, nextFetchAt: next });

    const after = await readFeed(claimed.id);
    expect(after.nextFetchAt).toEqual(next);
    expect(after.consecutiveFailures).toBe(0);
    expect(after.lastError).toBeNull();
    expect(after.fetchStartedAt).toBeNull();
  });

  it("records a failure on the feed's streak", async () => {
    const claimed = await claimFeed({ consecutiveFailures: 2 });
    const backoff = new Date(Date.now() + 4 * HOUR_MS);

    await finishFeedFetch(claimed, { success: false, nextFetchAt: backoff, error: "HTTP 500" });

    const after = await readFeed(claimed.id);
    expect(after.nextFetchAt).toEqual(backoff);
    expect(after.consecutiveFailures).toBe(3);
    expect(after.lastError).toBe("HTTP 500");
  });

  it("satisfies the refresh request it was claimed with", async () => {
    const feedId = await createTestFeed({ nextFetchAt: new Date(Date.now() + HOUR_MS) });
    await requestFeedRefresh(db, feedId);
    const claimed = (await claimDueFeed())!;
    expect(claimed.refreshRequestedAt).not.toBeNull();
    const next = new Date(Date.now() + HOUR_MS);

    await finishFeedFetch(claimed, { success: true, nextFetchAt: next });

    const after = await readFeed(feedId);
    expect(after.refreshRequestedAt).toBeNull();
    expect(after.nextFetchAt).toEqual(next);
  });

  it.each([
    { claimedWithRequest: true, case: "a request renewed while a forced fetch ran" },
    { claimedWithRequest: false, case: "a request made while an ordinary poll ran" },
  ])("keeps $case and makes the feed due now", async ({ claimedWithRequest }) => {
    const feedId = await createTestFeed({ nextFetchAt: new Date() });
    if (claimedWithRequest) {
      await requestFeedRefresh(db, feedId);
    }
    const claimed = (await claimDueFeed())!;
    // A later request than the claimed one.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await requestFeedRefresh(db, feedId);

    const before = Date.now();
    await finishFeedFetch(claimed, {
      success: true,
      nextFetchAt: new Date(Date.now() + HOUR_MS),
    });

    const after = await readFeed(feedId);
    expect(after.refreshRequestedAt).not.toBeNull();
    expect(after.nextFetchAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(after.nextFetchAt!.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("keeps the refresh request through a failure, so the retry is forced too", async () => {
    const feedId = await createTestFeed({ nextFetchAt: new Date() });
    await requestFeedRefresh(db, feedId);
    const claimed = (await claimDueFeed())!;

    await finishFeedFetch(claimed, {
      success: false,
      nextFetchAt: new Date(Date.now() + HOUR_MS),
      error: "HTTP 500",
    });

    expect((await readFeed(feedId)).refreshRequestedAt).toEqual(claimed.refreshRequestedAt);
  });
});

describe("finishThrownFeedFetch", () => {
  it("counts a thrown fetch as a failure the feed shows and backs off on", async () => {
    const feedId = await createTestFeed({ nextFetchAt: new Date(), consecutiveFailures: 1 });
    const claimed = (await claimDueFeed())!;

    await finishThrownFeedFetch(claimed, "deadlock detected");

    const after = await readFeed(feedId);
    expect(after.consecutiveFailures).toBe(2);
    expect(after.lastError).toBe("deadlock detected");
    expect(after.nextFetchAt!.getTime()).toBeGreaterThan(Date.now());
    expect(after.fetchStartedAt).toBeNull();
  });
});

describe("unscheduling feeds nobody subscribes to", () => {
  it("unschedules a feed without an active subscriber", async () => {
    const feedId = await createTestFeed({ nextFetchAt: new Date() });
    await createTestSubscription(await createTestUser(), feedId, { unsubscribedAt: new Date() });

    expect(await unscheduleUnsubscribedFeed(feedId)).toBe(true);
    expect((await readFeed(feedId)).nextFetchAt).toBeNull();
  });

  it("leaves a feed with an active subscriber scheduled", async () => {
    const due = new Date();
    const feedId = await createTestFeed({ nextFetchAt: due });
    await createTestSubscription(await createTestUser(), feedId);

    expect(await unscheduleUnsubscribedFeed(feedId)).toBe(false);
    expect((await readFeed(feedId)).nextFetchAt).toEqual(due);
  });

  it("schedules an unscheduled feed again when someone subscribes", async () => {
    const feedId = await createTestFeed({ nextFetchAt: null });
    const { url } = await readFeed(feedId);

    await createSubscription(db, await createTestUser(), { url: url! });

    expect((await readFeed(feedId)).nextFetchAt).not.toBeNull();
  });

  it("doesn't unschedule a feed under a reactivation that hasn't committed yet", async () => {
    // A reactivated subscription row isn't an insert, so no foreign-key check
    // locks the feed: only scheduleFeedForSubscriber's lock makes the
    // unschedule wait to see it.
    const feedId = await createTestFeed({ nextFetchAt: new Date() });
    const subscriptionId = await createTestSubscription(await createTestUser(), feedId, {
      unsubscribedAt: new Date(),
    });

    const reactivation = await holdTransaction(async (tx) => {
      await tx
        .update(subscriptions)
        .set({ unsubscribedAt: null })
        .where(eq(subscriptions.id, subscriptionId));
      await scheduleFeedForSubscriber(tx, feedId);
    });
    const unschedule = unscheduleUnsubscribedFeed(feedId);
    await waitForLockWaiter('%from "feeds"%for update%');
    await reactivation.commit();

    expect(await unschedule).toBe(false);
    expect((await readFeed(feedId)).nextFetchAt).not.toBeNull();
  });
});

describe("scheduleFeedFetchBy", () => {
  it("moves a feed's next fetch up but never later", async () => {
    const feedId = await createTestFeed({ nextFetchAt: new Date(Date.now() + 24 * HOUR_MS) });

    const sooner = new Date(Date.now() + HOUR_MS);
    await scheduleFeedFetchBy(feedId, sooner);
    expect((await readFeed(feedId)).nextFetchAt).toEqual(sooner);

    await scheduleFeedFetchBy(feedId, new Date(Date.now() + 2 * HOUR_MS));
    expect((await readFeed(feedId)).nextFetchAt).toEqual(sooner);
  });

  it("leaves an unscheduled feed unscheduled", async () => {
    const feedId = await createTestFeed({ nextFetchAt: null });

    await scheduleFeedFetchBy(feedId, new Date());

    expect((await readFeed(feedId)).nextFetchAt).toBeNull();
  });
});

describe("requestFeedRefresh", () => {
  it.each([
    { case: "scheduled later", nextFetchAt: new Date(Date.now() + HOUR_MS) },
    { case: "unscheduled", nextFetchAt: null },
  ])("makes a feed $case due now", async ({ nextFetchAt }) => {
    const feedId = await createTestFeed({ nextFetchAt });

    await requestFeedRefresh(db, feedId);

    const after = await readFeed(feedId);
    expect(after.nextFetchAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(after.refreshRequestedAt).not.toBeNull();
  });

  it("keeps an overdue feed's earlier time", async () => {
    const overdue = new Date(Date.now() - HOUR_MS);
    const feedId = await createTestFeed({ nextFetchAt: overdue });

    await requestFeedRefresh(db, feedId);

    expect((await readFeed(feedId)).nextFetchAt).toEqual(overdue);
  });
});
