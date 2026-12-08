/**
 * Concurrency tests for the unread counters (#1806): with the lock order in
 * src/server/CLAUDE.md, concurrent writes neither deadlock nor lose a counter
 * update. Each test
 * asserts only what every interleaving guarantees: the calls the design says
 * succeed do, and the counters match their definition afterwards.
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import pg from "pg";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../../src/server/db";
import {
  entries,
  feeds,
  subscriptionEntries,
  subscriptionTags,
  subscriptions,
  tags,
  userEntries,
  users,
} from "../../src/server/db/schema";
import { addEntriesToCollection, createCollection } from "../../src/server/services/collections";
import {
  markAllEntriesRead,
  markEntriesRead,
  updateEntriesStarred,
} from "../../src/server/services/entry-state";
import { setEntryScores } from "../../src/server/services/entry-scores";
import {
  createSubscription,
  migrateSubscriptionsToExistingFeed,
} from "../../src/server/services/subscribe";
import { setSubscriptionTags, unsubscribe } from "../../src/server/services/subscription-updates";
import { deleteTag, lockUserTagLinks } from "../../src/server/services/tags";
import { createUserEntriesForFeed } from "../../src/server/feed/entry-processor";
import { reconcileCounters } from "../../src/server/services/reconcile-counters";
import { deleteUser } from "../../src/server/services/users";
import { getAppErrorCode } from "../../src/server/errors";
import {
  createTestEntry,
  createTestFeed,
  createTestSubscription,
  createWatchingSubscription,
  createTestTag,
  createTestUser,
  waitUntilBlockedBy,
  holdTransaction,
  waitForLockWaiter,
} from "./helpers";

async function cleanup(): Promise<void> {
  await db.delete(userEntries);
  await db.delete(entries);
  await db.delete(subscriptionTags);
  await db.delete(tags);
  await db.delete(subscriptions);
  await db.delete(feeds);
  await db.delete(users);
}

async function expectNoDrift(): Promise<void> {
  expect(await reconcileCounters(db)).toEqual({
    userEntriesFixed: 0,
    membershipsFixed: 0,
    tagEntriesFixed: 0,
    subscriptionsFixed: 0,
    usersFixed: 0,
    tagsFixed: 0,
  });
}

async function expectAllFulfilled(promises: Array<Promise<unknown>>): Promise<void> {
  const results = await Promise.allSettled(promises);
  expect(results.filter((r) => r.status === "rejected")).toEqual([]);
}

async function createUsers(count: number): Promise<string[]> {
  const userIds: string[] = [];
  for (let i = 0; i < count; i++) userIds.push(await createTestUser());
  return userIds;
}

/** Creates `count` feeds every user subscribes to. */
async function subscribeAll(userIds: string[], count: number): Promise<string[]> {
  const feedIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const feedId = await createTestFeed();
    for (const userId of userIds) await createTestSubscription(userId, feedId);
    feedIds.push(feedId);
  }
  return feedIds;
}

async function feedWithEntries(userId: string, count: number) {
  const feedId = await createTestFeed();
  const subscriptionId = await createTestSubscription(userId, feedId);
  const entryIds: string[] = [];
  for (let i = 0; i < count; i++) {
    entryIds.push(await createTestEntry(feedId, { userIds: [userId] }));
  }
  return { subscriptionId, entryIds };
}

/** Fans each feed's new article out to its subscribers, as fetches do. */
function fanOutNewEntries(feedIds: string[]): Array<Promise<unknown>> {
  return feedIds.map(async (feedId) => {
    const entryId = await createTestEntry(feedId);
    await createUserEntriesForFeed(db, feedId, [entryId], null);
  });
}

describe("unread counters under concurrent writes", () => {
  beforeEach(cleanup);
  afterAll(cleanup);

  it("concurrent adds to one collection all succeed", async () => {
    const userId = await createTestUser();
    const { entryIds } = await feedWithEntries(userId, 20);
    const { subscription } = await createCollection(db, userId, "C");

    await expectAllFulfilled(
      entryIds.map((id) => addEntriesToCollection(db, userId, subscription.id, [id]))
    );
    await expectNoDrift();
  });

  it("adding articles to a collection while they're read all succeeds", async () => {
    const userId = await createTestUser();
    const { entryIds } = await feedWithEntries(userId, 10);
    const { subscription } = await createCollection(db, userId, "C");

    await expectAllFulfilled(
      entryIds.flatMap((id) => [
        addEntriesToCollection(db, userId, subscription.id, [id]),
        markEntriesRead(db, userId, [{ id }], true),
      ])
    );
    await expectNoDrift();
  });

  it("deleting tags while their articles are read all succeeds", async () => {
    const userId = await createTestUser();
    const { subscriptionId, entryIds } = await feedWithEntries(userId, 10);
    const tagIds: string[] = [];
    for (let i = 0; i < entryIds.length; i++) {
      tagIds.push(await createTestTag(userId, { subscriptionIds: [subscriptionId] }));
    }

    await expectAllFulfilled(
      entryIds.flatMap((id, i) => [
        deleteTag(db, userId, tagIds[i]),
        markEntriesRead(db, userId, [{ id }], true),
      ])
    );
    await expectNoDrift();
  });

  it("unsubscribing, resubscribing and deleting collections while articles are read all succeeds", async () => {
    // (Un)subscribing moves every member's active_memberships (#1846), so it
    // must lock their rows before the subscription's, like a mark-read.
    const userId = await createTestUser();
    const sources = [await feedWithEntries(userId, 5), await feedWithEntries(userId, 5)];
    const [{ url }] = await db
      .select({ url: feeds.url })
      .from(feeds)
      .innerJoin(subscriptions, eq(subscriptions.feedId, feeds.id))
      .where(eq(subscriptions.id, sources[1].subscriptionId));
    await unsubscribe(db, userId, sources[1].subscriptionId);
    // Starred, so the unsubscribed feed's articles stay visible and readable.
    await db
      .update(userEntries)
      .set({ starred: true })
      .where(
        and(eq(userEntries.userId, userId), inArray(userEntries.entryId, sources[1].entryIds))
      );
    const { subscription } = await createCollection(db, userId, "C");
    const all = sources.flatMap((f) => f.entryIds);
    await addEntriesToCollection(db, userId, subscription.id, all);

    await expectAllFulfilled([
      unsubscribe(db, userId, sources[0].subscriptionId),
      createSubscription(db, userId, { url: url! }),
      unsubscribe(db, userId, subscription.id),
      ...all.map((id) => markEntriesRead(db, userId, [{ id }], true)),
    ]);
    await expectNoDrift();
  });

  it("a mark-read locks its article's subscriptions in id order", async () => {
    // Two mark-reads of articles in the same feed and collection deadlocked
    // when each updated the two subscription rows in the order its plan met
    // them, which follows where the rows sit on disk (CI run 37675879817).
    const userId = await createTestUser();
    const { subscriptionId, entryIds } = await feedWithEntries(userId, 1);
    const { subscription } = await createCollection(db, userId, "C");
    await addEntriesToCollection(db, userId, subscription.id, entryIds);
    const [lower, higher] = [subscriptionId, subscription.id].sort();
    // Rewrite the lower row, so on disk it comes after the higher one.
    await db
      .update(subscriptions)
      .set({ updatedAt: new Date() })
      .where(eq(subscriptions.id, lower));

    const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
    const probe = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    await probe.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM subscriptions WHERE id = $1 FOR NO KEY UPDATE", [lower]);
      const markRead = markEntriesRead(db, userId, [{ id: entryIds[0] }], true);
      await waitUntilBlockedBy(holder);
      // Waiting for the lower row, the mark-read must not hold the higher one.
      await probe.query("BEGIN");
      await probe.query("SELECT 1 FROM subscriptions WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
        higher,
      ]);
      await probe.query("ROLLBACK");
      await holder.query("COMMIT");
      await markRead;
    } finally {
      await holder.end();
      await probe.end();
    }
    await expectNoDrift();
  });

  it.each<[string, (userId: string, entryIds: string[]) => Promise<unknown>]>([
    [
      "marking read",
      (userId, ids) =>
        markEntriesRead(
          db,
          userId,
          ids.map((id) => ({ id })),
          true
        ),
    ],
    [
      "starring",
      (userId, ids) =>
        updateEntriesStarred(
          db,
          userId,
          ids.map((id) => ({ id })),
          true
        ),
    ],
    [
      "scoring",
      (userId, ids) =>
        setEntryScores(
          db,
          userId,
          ids.map((entryId) => ({ entryId, score: 1 }))
        ),
    ],
    // Names no articles: it marks every unread one, here both (#2231).
    ["marking all read", (userId) => markAllEntriesRead(db, { userId, showSpam: false })],
  ])(
    "%s a batch locks its articles in id order, whatever order it names them",
    async (_, write) => {
      // An UPDATE locks rows in plan order, so two batches naming the same
      // articles in opposite orders could each hold one the other waits for.
      const userId = await createTestUser();
      const { entryIds } = await feedWithEntries(userId, 2);
      const [lower, higher] = [...entryIds].sort();
      // Rewrite the lower row, so on disk it comes after the higher one.
      await db
        .update(userEntries)
        .set({ updatedAt: new Date() })
        .where(and(eq(userEntries.userId, userId), eq(userEntries.entryId, lower)));

      const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
      const probe = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await holder.connect();
      await probe.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          "SELECT 1 FROM user_entries WHERE user_id = $1 AND entry_id = $2 FOR NO KEY UPDATE",
          [userId, lower]
        );
        const pending = write(userId, [higher, lower]);
        await waitUntilBlockedBy(holder);
        // Waiting for the lower row, the write must not hold the higher one.
        await probe.query("BEGIN");
        await probe.query(
          "SELECT 1 FROM user_entries WHERE user_id = $1 AND entry_id = $2 FOR NO KEY UPDATE NOWAIT",
          [userId, higher]
        );
        await probe.query("ROLLBACK");
        await holder.query("COMMIT");
        await pending;
      } finally {
        await holder.end();
        await probe.end();
      }
      await expectNoDrift();
    }
  );

  it("tagging a subscription with a tag being deleted doesn't link the deleted tag", async () => {
    // A setTags reading the tag as live while deleteTag runs would link it
    // after the delete's sweep, hiding the subscription from Uncategorized
    // behind a tag nobody can see.
    const userId = await createTestUser();
    const { subscriptionId } = await feedWithEntries(userId, 1);
    const tagId = await createTestTag(userId);

    // deleteTag, paused between taking its lock and committing the tombstone.
    const deleting = await holdTransaction(async (tx) => {
      await lockUserTagLinks(tx, userId);
      await tx.update(tags).set({ deletedAt: new Date() }).where(eq(tags.id, tagId));
    });
    const tagging = setSubscriptionTags(db, userId, subscriptionId, [tagId]);
    await waitForLockWaiter("%pg_advisory_xact_lock%");
    await deleting.commit();
    await expect(tagging.catch(getAppErrorCode)).resolves.toBe("VALIDATION_ERROR");

    expect(
      await db
        .select()
        .from(subscriptionTags)
        .where(eq(subscriptionTags.subscriptionId, subscriptionId))
    ).toEqual([]);
    await expectNoDrift();
  });

  it("deleting a tag while it's being linked sweeps the new link", async () => {
    // The reverse order: deleteTag must wait for a setTags that has already
    // linked the tag, or its sweep misses the uncommitted link.
    const userId = await createTestUser();
    const { subscriptionId } = await feedWithEntries(userId, 1);
    const tagId = await createTestTag(userId);

    // setTags, paused after linking the tag.
    const tagging = await holdTransaction(async (tx) => {
      await lockUserTagLinks(tx, userId);
      await tx.insert(subscriptionTags).values({ subscriptionId, tagId });
    });
    const deleting = deleteTag(db, userId, tagId);
    await waitForLockWaiter("%pg_advisory_xact_lock%");
    await tagging.commit();
    await deleting;

    expect(
      await db.select().from(subscriptionTags).where(eq(subscriptionTags.tagId, tagId))
    ).toEqual([]);
    await expectNoDrift();
  });

  it("concurrent fan-outs of feeds with shared subscribers all succeed", async () => {
    // Each fan-out is one statement inserting rows for every subscriber. A
    // feed fetches one at a time (one job per feed), so the concurrency is
    // across feeds.
    const userIds = await createUsers(20);
    const feeds = await subscribeAll(userIds, 20);

    await expectAllFulfilled(fanOutNewEntries(feeds));
    await expectNoDrift();
  });

  it("fan-outs while their subscribers mark articles read all succeed", async () => {
    // A fan-out's membership triggers lock the subscriptions before its row
    // triggers lock the users, the order a mark-read takes them in.
    const userIds = await createUsers(10);
    const feeds = await subscribeAll(userIds, 5);
    const existing: string[] = [];
    for (const feedId of feeds) {
      const entryId = await createTestEntry(feedId);
      await createUserEntriesForFeed(db, feedId, [entryId], null);
      existing.push(entryId);
    }

    await expectAllFulfilled([
      ...fanOutNewEntries(feeds),
      ...userIds.flatMap((userId) =>
        existing.map((id) => markEntriesRead(db, userId, [{ id }], true))
      ),
    ]);
    await expectNoDrift();
  });

  it("deleting a user survives a deadlock with a write holding one of their articles", async () => {
    // The deletion's cascade locks the user before their rows, the reverse of
    // a mark-read, which holds the row and then locks the user (for All): it
    // must retry rather than fail (#2092). Postgres may abort either side, and
    // only the deletion retries: a write for a user being deleted may fail
    // (#2174).
    const userId = await createTestUser();
    const { entryIds } = await feedWithEntries(userId, 1);

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT 1 FROM user_entries WHERE user_id = $1 AND entry_id = $2 FOR NO KEY UPDATE",
        [userId, entryIds[0]]
      );
      const deletion = deleteUser(db, userId);
      await waitUntilBlockedBy(client);
      const write = await client
        .query("UPDATE user_entries SET read = true WHERE user_id = $1 AND entry_id = $2", [
          userId,
          entryIds[0],
        ])
        .then(
          () => null,
          (err: unknown) => err
        );
      if (write === null) {
        await client.query("COMMIT");
      } else {
        expect(write).toMatchObject({ code: "40P01" });
        await client.query("ROLLBACK");
      }
      await deletion;
    } finally {
      await client.end();
    }

    expect(await db.select().from(users).where(eq(users.id, userId))).toEqual([]);
    await expectNoDrift();
  });

  it("a redirect merge of many users while their other feeds fan out all succeeds", async () => {
    const userIds = await createUsers(20);
    const merged = await createTestFeed();
    // Subscribe in reverse id order, so the merge meets the users in an order
    // other than their id order.
    for (const userId of [...userIds].reverse()) await createTestSubscription(userId, merged);
    const live = await subscribeAll(userIds, 10);
    for (const userId of userIds) {
      await createTestTag(userId, {
        subscriptionIds: (
          await db
            .select({ id: subscriptions.id })
            .from(subscriptions)
            .where(and(eq(subscriptions.userId, userId), eq(subscriptions.feedId, merged)))
        ).map((r) => r.id),
      });
    }
    await createTestEntry(merged, { userIds });
    const [oldFeed] = await db.select().from(feeds).where(eq(feeds.id, merged));
    const [newFeed] = await db
      .select()
      .from(feeds)
      .where(eq(feeds.id, await createTestFeed()));

    const merge = migrateSubscriptionsToExistingFeed(db, oldFeed, newFeed);
    await expectAllFulfilled([merge, ...fanOutNewEntries(live)]);
    await expectNoDrift();
  });

  it.each([false, true])(
    "a fan-out racing an unsubscribe leaves the new article hidden (read: %s)",
    async (read) => {
      // The fan-out picks the subscription while the unsubscribe is still
      // uncommitted, so the unsubscribe's trigger can't see the new row: the
      // membership trigger must notice the unsubscribe itself, even when
      // nothing it inserts is unread (a backfill).
      const userId = await createTestUser();
      const feedId = await createTestFeed();
      const subscriptionId = await (read ? createWatchingSubscription : createTestSubscription)(
        userId,
        feedId
      );
      const entryId = await createTestEntry(
        feedId,
        read ? { publishedAt: new Date("2020-01-01T00:00:00Z") } : {}
      );

      const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query("UPDATE subscriptions SET unsubscribed_at = now() WHERE id = $1", [
          subscriptionId,
        ]);
        const fanout = createUserEntriesForFeed(db, feedId, [entryId], read ? new Date() : null);
        // Commit only once the fan-out is waiting on the unsubscribe's lock,
        // so the race this test is about always happens.
        await waitUntilBlockedBy(client);
        await client.query("COMMIT");
        await fanout;
      } finally {
        await client.end();
      }

      const [row] = await db
        .select({ activeMemberships: userEntries.activeMemberships })
        .from(userEntries)
        .where(and(eq(userEntries.userId, userId), eq(userEntries.entryId, entryId)));
      expect(row).toEqual({ activeMemberships: 0 });
      await expectNoDrift();
    }
  );

  it("a recompute waits for a statement that moves articles between tags", async () => {
    // Read one article of a T1 feed and unread one of a T2 feed in one
    // statement: All and Uncategorized don't change, only T1 and T2 do. A
    // recompute for the same user (tagging a collection) must still wait for
    // it, or it computes T1 from counters that predate the statement and
    // overwrites the statement's change when it commits.
    const userId = await createTestUser();
    const t1 = await feedWithEntries(userId, 1);
    const t2 = await feedWithEntries(userId, 1);
    const t1Tag = await createTestTag(userId, { subscriptionIds: [t1.subscriptionId] });
    await createTestTag(userId, { subscriptionIds: [t2.subscriptionId] });
    await markEntriesRead(db, userId, [{ id: t2.entryIds[0] }], true);
    const other = await feedWithEntries(userId, 1);
    const { subscription } = await createCollection(db, userId, "C");
    await addEntriesToCollection(db, userId, subscription.id, other.entryIds);

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE user_entries SET read = NOT read WHERE user_id = $1 AND entry_id = ANY($2)",
        [userId, [t1.entryIds[0], t2.entryIds[0]]]
      );
      const recompute = setSubscriptionTags(db, userId, subscription.id, [t1Tag]);
      await waitUntilBlockedBy(client);
      await client.query("COMMIT");
      await recompute;
    } finally {
      await client.end();
    }

    await expectNoDrift();
  });
});

describe("a fan-out that loses a deadlock (#1846)", () => {
  beforeEach(cleanup);
  afterAll(cleanup);

  it("retries, so the fetch's new entries still reach every subscriber", async () => {
    // A WebSub push runs outside the per-feed job, so two fan-outs of the
    // same entries can deadlock. Force one by hand: another writer takes the
    // row, the fetch's fan-out (memberships first) waits on it, then the
    // other waits on the fan-out's membership. The fetch waited first, so it's
    // the victim; a fetch never fans the same entries out again, so it must
    // retry. The retry can retake the membership before other's waiting insert
    // does, deadlocking again with other as the victim this time; either way
    // the fan-out's entries must land.
    const [first, second] = await createUsers(2);
    const [feedId] = await subscribeAll([first, second], 1);
    const entryId = await createTestEntry(feedId);
    const [{ id: firstSub }] = await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(and(eq(subscriptions.userId, first), eq(subscriptions.feedId, feedId)));

    const other = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query("BEGIN");
      await other.query("INSERT INTO user_entries (user_id, entry_id) VALUES ($1, $2)", [
        first,
        entryId,
      ]);
      const fanout = createUserEntriesForFeed(db, feedId, [entryId], null);
      await waitUntilBlockedBy(other);
      const write = await other
        .query(
          `INSERT INTO subscription_entries (subscription_id, user_id, entry_id, published_or_fetched_at)
           SELECT $1, user_id, entry_id, published_or_fetched_at FROM user_entries
           WHERE user_id = $2 AND entry_id = $3`,
          [firstSub, first, entryId]
        )
        .then(
          () => null,
          (err: unknown) => err
        );
      if (write === null) {
        await other.query("COMMIT");
      } else {
        expect(write).toMatchObject({ code: "40P01" });
        await other.query("ROLLBACK");
      }
      await fanout;
    } finally {
      await other.end();
    }

    const held = await db
      .select({ userId: subscriptionEntries.userId })
      .from(subscriptionEntries)
      .where(eq(subscriptionEntries.entryId, entryId));
    expect(held.map((r) => r.userId).sort()).toEqual([first, second].sort());
    await expectNoDrift();
  });
});
