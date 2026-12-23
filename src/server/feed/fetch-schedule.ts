/**
 * A web feed's fetch schedule, which lives on its `feeds` row (#2510): when it
 * is next due (`next_fetch_at`), whether a fetch is running
 * (`fetch_started_at`), a pending forced refresh (`refresh_requested_at`) and
 * its failure streak. The worker claims due feeds straight from `feeds`.
 *
 * A feed nobody subscribes to is unscheduled (`next_fetch_at` NULL) the first
 * time it comes due, so the claim never walks feeds it can't fetch, and a
 * subscribe schedules it again ({@link scheduleFeedForSubscriber}).
 */

import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { db, type DbOrTx } from "../db";
import { feeds, type Feed } from "../db/schema";
import { calculateExceptionRetryDelayMs, STALE_JOB_THRESHOLD_MS } from "../jobs/queue";

/**
 * Claims the earliest-due feed: due, not claimed within
 * {@link STALE_JOB_THRESHOLD_MS} (a run past that is assumed crashed, and the
 * fetch is idempotent), and not row-locked by a concurrent claim.
 *
 * @returns The claimed feed as it was at the claim, or null if none is due
 */
export async function claimDueFeed(): Promise<Feed | null> {
  const now = new Date();
  const staleThreshold = new Date(now.getTime() - STALE_JOB_THRESHOLD_MS);
  const [feed] = await db
    .update(feeds)
    .set({ fetchStartedAt: now })
    .where(
      sql`${feeds.id} = (
        SELECT f.id FROM feeds f
        WHERE f.next_fetch_at <= ${now}
          AND (f.fetch_started_at IS NULL OR f.fetch_started_at < ${staleThreshold})
        ORDER BY f.next_fetch_at
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )`
    )
    .returning();
  return feed ?? null;
}

export interface FeedFetchOutcome {
  success: boolean;
  nextFetchAt: Date;
  error?: string;
}

/**
 * Records a claimed fetch's outcome: its next fetch time and failure streak.
 *
 * A successful fetch also satisfies the forced refresh it was claimed with. If
 * the request changed while it ran (a subscribe asked again, or asked during an
 * ordinary poll), the fetch didn't cover it: the request stays and the feed is
 * due now. A failed fetch keeps the request, so its retry is forced too.
 *
 * @param claimed The feed as {@link claimDueFeed} returned it
 */
export async function finishFeedFetch(claimed: Feed, outcome: FeedFetchOutcome): Promise<void> {
  const { success, nextFetchAt, error } = outcome;
  // Requests are stamped from a JS Date, so the claimed copy compares equal.
  const requestUnchanged = sql`${feeds.refreshRequestedAt} IS NOT DISTINCT FROM ${claimed.refreshRequestedAt}`;
  await db
    .update(feeds)
    .set({
      fetchStartedAt: null,
      ...(success
        ? {
            nextFetchAt: sql`CASE WHEN ${requestUnchanged} THEN ${nextFetchAt}::timestamptz ELSE ${new Date()}::timestamptz END`,
            refreshRequestedAt: sql`CASE WHEN ${requestUnchanged} THEN NULL ELSE ${feeds.refreshRequestedAt} END`,
            consecutiveFailures: 0,
            lastError: null,
          }
        : {
            nextFetchAt,
            consecutiveFailures: sql`${feeds.consecutiveFailures} + 1`,
            lastError: error ?? "Unknown error",
          }),
    })
    .where(eq(feeds.id, claimed.id));
}

/**
 * Records a claimed fetch that threw (a deadlock, a processing bug) as a failure
 * of the feed, so it shows as failing. It retries on the worker's exception
 * backoff, which starts at a minute because a throw is often transient, but
 * counted by the feed's own failure streak.
 */
export async function finishThrownFeedFetch(claimed: Feed, error: string): Promise<void> {
  const nextFetchAt = new Date(
    Date.now() + calculateExceptionRetryDelayMs(claimed.consecutiveFailures)
  );
  await finishFeedFetch(claimed, { success: false, nextFetchAt, error });
}

/**
 * Unschedules a claimed feed if nobody subscribes to it any more.
 *
 * The check runs after locking the feed row, in a statement of its own, so it
 * sees any subscribe that got the lock first ({@link scheduleFeedForSubscriber});
 * one that comes after finds the feed unscheduled and schedules it.
 *
 * @returns Whether the feed was unscheduled
 */
export async function unscheduleUnsubscribedFeed(feedId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.select({ id: feeds.id }).from(feeds).where(eq(feeds.id, feedId)).for("update");
    const unscheduled = await tx
      .update(feeds)
      .set({ nextFetchAt: null, fetchStartedAt: null })
      .where(
        and(
          eq(feeds.id, feedId),
          sql`NOT EXISTS (
            SELECT 1 FROM subscriptions s
            WHERE s.feed_id = ${feeds.id} AND s.unsubscribed_at IS NULL
          )`
        )
      )
      .returning({ id: feeds.id });
    return unscheduled.length > 0;
  });
}

/**
 * Schedules a feed someone just subscribed to, if it was unscheduled. Call it
 * in the transaction that activates the subscription: the share lock it takes
 * until commit is what keeps {@link unscheduleUnsubscribedFeed} from
 * unscheduling the feed under the new subscriber.
 */
export async function scheduleFeedForSubscriber(tx: DbOrTx, feedId: string): Promise<void> {
  await tx.select({ id: feeds.id }).from(feeds).where(eq(feeds.id, feedId)).for("key share");
  await tx
    .update(feeds)
    .set({ nextFetchAt: new Date() })
    .where(and(eq(feeds.id, feedId), isNull(feeds.nextFetchAt)));
}

/**
 * Moves a feed's next fetch up to `runAt`, leaving one due sooner, or an
 * unscheduled feed, alone.
 */
export async function scheduleFeedFetchBy(feedId: string, runAt: Date): Promise<void> {
  await db
    .update(feeds)
    .set({ nextFetchAt: runAt })
    .where(and(eq(feeds.id, feedId), gt(feeds.nextFetchAt, runAt)));
}

/**
 * Asks for a forced refresh of a feed, now: the fetch ignores cache validators
 * and reprocesses every entry it lists even if the feed hasn't changed, so a new
 * subscriber to a stale feed gets its current entries (see
 * `handleFetchFeed`). Requests coalesce into the feed's
 * next fetch, and a feed already overdue keeps its earlier time.
 */
export async function requestFeedRefresh(executor: DbOrTx, feedId: string): Promise<void> {
  const now = new Date();
  await executor
    .update(feeds)
    // LEAST ignores NULL, so an unscheduled feed is due now.
    .set({
      nextFetchAt: sql`LEAST(${feeds.nextFetchAt}, ${now}::timestamptz)`,
      refreshRequestedAt: now,
    })
    .where(eq(feeds.id, feedId));
}
