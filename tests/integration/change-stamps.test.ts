/**
 * The database stamps updated_at on the tables delta sync reads, and
 * user_entries.changed_at, from its own clock after the row lock is held
 * (migrations 0199–0202, #2215).
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Temporal } from "temporal-polyfill";
import { db, pool } from "../../src/server/db";
import {
  entries,
  feeds,
  subscriptions,
  tags,
  userEntries,
  users,
} from "../../src/server/db/schema";
import { parseTimestamptz } from "../../src/server/db/temporal";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { markEntriesRead } from "../../src/server/services/entry-state";
import { createCaller } from "../../src/server/trpc/root";
import {
  createAuthContext,
  createTestEntry,
  createTestFeed,
  createTestSubscription,
  createTestTag,
  createTestUser,
  createTestUserEntries,
  waitUntilBlockedBy,
} from "./helpers";

async function cleanup(): Promise<void> {
  await db.delete(userEntries);
  await db.delete(entries);
  await db.delete(subscriptions);
  await db.delete(tags);
  await db.delete(feeds);
  await db.delete(users);
}

async function userEntryStamps(
  userId: string,
  entryId: string
): Promise<{ updatedAt: Temporal.Instant; changedAt: Temporal.Instant }> {
  const [row] = await db
    .select({
      updatedAt: sql`${userEntries.updatedAt}`.mapWith(parseTimestamptz),
      changedAt: sql`${userEntries.changedAt}`.mapWith(parseTimestamptz),
    })
    .from(userEntries)
    .where(and(eq(userEntries.userId, userId), eq(userEntries.entryId, entryId)));
  return row;
}

async function setUp(): Promise<{ userId: string; entryId: string; subscriptionId: string }> {
  const userId = await createTestUser();
  const feedId = await createTestFeed();
  const subscriptionId = await createTestSubscription(userId, feedId);
  const entryId = await createTestEntry(feedId);
  await createTestUserEntries({ userId, entryId });
  return { userId, entryId, subscriptionId };
}

const isAfter = (a: Temporal.Instant, b: Temporal.Instant) => Temporal.Instant.compare(a, b) > 0;

describe("database-clock change stamps (#2215)", () => {
  beforeEach(cleanup);
  afterAll(cleanup);

  it("stamps a state change after the row lock it waited for, not when it started", async () => {
    const { userId, entryId } = await setUp();

    const held = await pool.connect();
    let releasedAt: Temporal.Instant;
    try {
      await held.query("BEGIN");
      await held.query(
        "SELECT 1 FROM user_entries WHERE user_id = $1 AND entry_id = $2 FOR UPDATE",
        [userId, entryId]
      );
      const write = markEntriesRead(db, userId, [{ id: entryId }], true);
      await waitUntilBlockedBy(held);
      const {
        rows: [{ now }],
      } = await held.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
      releasedAt = parseTimestamptz(now);
      await held.query("COMMIT");
      await write;
    } finally {
      await held.query("ROLLBACK");
      held.release();
    }

    const { updatedAt, changedAt } = await userEntryStamps(userId, entryId);
    expect(isAfter(updatedAt, releasedAt)).toBe(true);
    expect(changedAt.equals(updatedAt)).toBe(true);
  });

  it("stamps the creation times sync reads as new, on insert and on resubscribe", async () => {
    const userId = await createTestUser();
    const feedId = await createTestFeed();
    const before = Temporal.Now.instant();
    const epoch = new Date(0);

    const [entry] = await db
      .insert(entries)
      .values({
        id: generateUuidv7(),
        ownerFeedId: feedId,
        type: "web",
        guid: "stamped",
        contentHash: "hash",
        fetchedAt: epoch,
        lastSeenAt: epoch,
        createdAt: epoch,
        updatedAt: epoch,
      })
      .returning({
        createdAt: sql`${entries.createdAt}`.mapWith(parseTimestamptz),
        updatedAt: sql`${entries.updatedAt}`.mapWith(parseTimestamptz),
      });
    expect(isAfter(entry.createdAt, before)).toBe(true);
    expect(entry.updatedAt.equals(entry.createdAt)).toBe(true);

    const tagId = await createTestTag(userId, { createdAt: epoch, updatedAt: epoch });
    const [tag] = await db
      .select({ createdAt: sql`${tags.createdAt}`.mapWith(parseTimestamptz) })
      .from(tags)
      .where(eq(tags.id, tagId));
    expect(isAfter(tag.createdAt, before)).toBe(true);

    const subscriptionId = await createTestSubscription(userId, feedId, {
      unsubscribedAt: new Date(),
    });
    const resubscribedFrom = Temporal.Now.instant();
    const [resubscribed] = await db
      .update(subscriptions)
      .set({ unsubscribedAt: null, subscribedAt: epoch })
      .where(eq(subscriptions.id, subscriptionId))
      .returning({
        subscribedAt: sql`${subscriptions.subscribedAt}`.mapWith(parseTimestamptz),
        updatedAt: sql`${subscriptions.updatedAt}`.mapWith(parseTimestamptz),
      });
    expect(isAfter(resubscribed.subscribedAt, resubscribedFrom)).toBe(true);
    expect(resubscribed.updatedAt.equals(resubscribed.subscribedAt)).toBe(true);
  });

  it("replaces the time a write supplies with the database clock", async () => {
    const { userId, subscriptionId } = await setUp();
    const tagId = await createTestTag(userId);
    const before = Temporal.Now.instant();

    const [subscription] = await db
      .update(subscriptions)
      .set({ customTitle: "Renamed", updatedAt: new Date(0) })
      .where(eq(subscriptions.id, subscriptionId))
      .returning({ at: sql`${subscriptions.updatedAt}`.mapWith(parseTimestamptz) });
    const [tag] = await db
      .update(tags)
      .set({ name: "Renamed", updatedAt: new Date(0) })
      .where(eq(tags.id, tagId))
      .returning({ at: sql`${tags.updatedAt}`.mapWith(parseTimestamptz) });

    // The test runs on the database's host, so the two clocks agree.
    expect(isAfter(subscription.at, before)).toBe(true);
    expect(isAfter(tag.at, before)).toBe(true);
  });

  it("leaves the stamp alone when a write keeps updated_at as it was", async () => {
    const { userId, entryId } = await setUp();
    const before = await userEntryStamps(userId, entryId);

    await db
      .update(userEntries)
      .set({ starred: false, updatedAt: sql`${userEntries.updatedAt}` })
      .where(eq(userEntries.entryId, entryId));

    expect(await userEntryStamps(userId, entryId)).toEqual(before);
  });

  it("delivers a state change on a row whose changed_at is ahead of the clock", async () => {
    const { userId, entryId } = await setUp();
    // A content stamp from a clock that ran ahead, carried to the row.
    const ahead = "2099-01-01T00:00:00Z";
    await db.execute(
      sql`UPDATE user_entries SET changed_at = ${ahead}::timestamptz WHERE entry_id = ${entryId}::uuid`
    );
    // A client's cursor sits on that stamp.
    const caller = createCaller(await createAuthContext(userId));
    const cursor = (await caller.sync.cursors()).entries!;

    await markEntriesRead(db, userId, [{ id: entryId }], true);

    const { events } = await caller.sync.events({ cursors: { entries: cursor } });
    expect(events).toContainEqual(
      expect.objectContaining({ type: "entry_state_changed", entryId, read: true })
    );
  });

  it("advances updated_at on every change within one transaction", async () => {
    const { userId, entryId } = await setUp();

    const stamps = await db.transaction(async (tx) => {
      const out: Temporal.Instant[] = [];
      for (const read of [true, false]) {
        const [row] = await tx
          .update(userEntries)
          // now() is the transaction's start, the same for both writes.
          .set({ read, updatedAt: sql`now()` })
          .where(and(eq(userEntries.userId, userId), eq(userEntries.entryId, entryId)))
          .returning({ at: sql`${userEntries.updatedAt}`.mapWith(parseTimestamptz) });
        out.push(row.at);
      }
      return out;
    });

    expect(isAfter(stamps[1], stamps[0])).toBe(true);
  });
});
