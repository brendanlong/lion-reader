/**
 * Integration tests for collections (#1806): membership counters, visibility,
 * entry filters, deletion, and cross-user isolation.
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import {
  subscriptionEntries,
  entries,
  entryTombstones,
  feeds,
  subscriptionTags,
  subscriptions,
  tags,
  userEntries,
  users,
} from "../../src/server/db/schema";
import {
  addEntriesToCollection,
  createCollection,
  removeEntriesFromCollection,
} from "../../src/server/services/collections";
import { getEntries } from "../../src/server/services/entry-reads";
import { listEntries } from "../../src/server/services/entries";
import {
  markAllEntriesRead,
  markEntriesRead,
  updateEntryStarred,
} from "../../src/server/services/entry-state";
import { getBulkEntryRelatedCounts, getUserUnreadCounts } from "../../src/server/services/counts";
import { reconcileCounters } from "../../src/server/services/reconcile-counters";
import { deleteSavedArticle, uploadArticle, uploadFile } from "../../src/server/services/saved";
import { createCaller } from "../../src/server/trpc/root";
import {
  createAuthContext,
  createTestEntry,
  createTestEntryBatch,
  createTestFeed,
  createTestMembership,
  createTestSubscription,
  createTestTag,
  createTestUser,
  createTestUserEntries,
  withPlanLimits,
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

async function counters(subscriptionId: string) {
  const [row] = await db
    .select({ unread: subscriptions.unreadCount })
    .from(subscriptions)
    .where(eq(subscriptions.id, subscriptionId));
  return row;
}

async function savedEntryCount(userId: string): Promise<number> {
  const rows = await db
    .select({ id: entries.id })
    .from(entries)
    .innerJoin(userEntries, eq(userEntries.entryId, entries.id))
    .where(and(eq(userEntries.userId, userId), eq(entries.type, "saved")));
  return rows.length;
}

async function tagUnread(tagId: string): Promise<number> {
  const [row] = await db.select({ unread: tags.unreadCount }).from(tags).where(eq(tags.id, tagId));
  return row.unread;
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

async function listIds(
  userId: string,
  filter: { subscriptionId?: string; tagId?: string; uncategorized?: boolean }
) {
  const { items } = await listEntries(db, { userId, ...filter, showSpam: false });
  return items.map((item) => item.id).sort();
}

/** A user subscribed to one feed with two unread entries, and an empty collection. */
async function setup() {
  const userId = await createTestUser();
  const feedId = await createTestFeed();
  const sourceId = await createTestSubscription(userId, feedId);
  const entryA = await createTestEntry(feedId, { userIds: [userId] });
  const entryB = await createTestEntry(feedId, { userIds: [userId] });
  const { subscription } = await createCollection(db, userId, "Research");
  return { userId, feedId, sourceId, entryA, entryB, collectionId: subscription.id };
}

describe("collections", () => {
  beforeEach(cleanup);
  afterAll(cleanup);

  describe("counters", () => {
    it("tracks unread members through add, read, star and remove", async () => {
      const { userId, entryA, entryB, collectionId } = await setup();

      await addEntriesToCollection(db, userId, collectionId, [entryA, entryB]);
      expect(await counters(collectionId)).toEqual({ unread: 2 });

      await markEntriesRead(db, userId, [{ id: entryA }], true);
      await updateEntryStarred(db, userId, entryB, true);
      expect(await counters(collectionId)).toEqual({ unread: 1 });
      expect((await getUserUnreadCounts(db, userId)).starredUnread).toBe(1);

      await removeEntriesFromCollection(db, userId, collectionId, [entryB]);
      expect(await counters(collectionId)).toEqual({ unread: 0 });
      await expectNoDrift();
    });

    it("drops a member's contribution exactly once when its entry is deleted", async () => {
      // The user_entries delete trigger takes the member's contribution off
      // before removing the membership, so nothing is counted out twice.
      const { userId, collectionId } = await setup();
      const saved = await uploadArticle(db, userId, { content: "Body", title: "Paper" });
      await addEntriesToCollection(db, userId, collectionId, [saved.id]);
      expect(await counters(collectionId)).toEqual({ unread: 1 });

      await deleteSavedArticle(db, userId, saved.id);

      expect(await counters(collectionId)).toEqual({ unread: 0 });
      await expectNoDrift();
    });

    it("counts an article in both its feed and a collection once toward All", async () => {
      const { userId, entryA, collectionId } = await setup();

      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      expect((await getUserUnreadCounts(db, userId)).allUnread).toBe(2);
    });

    it("moves a tag holding the article's feed and collection by one per read", async () => {
      const { userId, sourceId, entryA, collectionId } = await setup();
      const tagId = await createTestTag(userId, { subscriptionIds: [sourceId, collectionId] });
      await addEntriesToCollection(db, userId, collectionId, [entryA]);
      expect(await tagUnread(tagId)).toBe(2);

      const { counts } = await markEntriesRead(db, userId, [{ id: entryA }], true);

      expect(await tagUnread(tagId)).toBe(1);
      expect(counts?.tags).toEqual([{ id: tagId, unread: 1 }]);
      await expectNoDrift();
    });

    it("counts an untagged collection's members once in Uncategorized", async () => {
      // New collections start untagged, alongside untagged feeds.
      const { userId, entryA, collectionId } = await setup();

      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      const [user] = await db
        .select({ uncategorized: users.uncategorizedUnreadCount })
        .from(users)
        .where(eq(users.id, userId));
      expect(user.uncategorized).toBe(2);
    });

    it("keeps the counters exact when a user with members is deleted", async () => {
      const { userId, entryA, collectionId } = await setup();
      const other = await setup();
      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      await db.delete(users).where(eq(users.id, userId));

      expect((await getUserUnreadCounts(db, other.userId)).allUnread).toBe(2);
      await expectNoDrift();
    });

    it("returns the collections holding a marked entry among the affected counts", async () => {
      const { userId, sourceId, entryA, collectionId } = await setup();
      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      const { counts } = await markEntriesRead(db, userId, [{ id: entryA }], true);

      expect(counts?.subscriptions).toEqual(
        expect.arrayContaining([
          { id: sourceId, unread: 1, tagIds: [] },
          { id: collectionId, unread: 0, tagIds: [] },
        ])
      );
    });
  });

  describe("visibility", () => {
    it("keeps members visible after unsubscribing from their source, until removed", async () => {
      const { userId, sourceId, entryA, entryB, collectionId } = await setup();
      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      await db
        .update(subscriptions)
        .set({ unsubscribedAt: new Date() })
        .where(eq(subscriptions.id, sourceId));

      expect((await getEntries(db, userId, [entryA, entryB])).map((e) => e.id)).toEqual([entryA]);
      expect(await listIds(userId, { subscriptionId: collectionId })).toEqual([entryA]);
      expect((await getUserUnreadCounts(db, userId)).allUnread).toBe(1);

      await removeEntriesFromCollection(db, userId, collectionId, [entryA]);

      expect(await getEntries(db, userId, [entryA])).toEqual([]);
      expect((await getUserUnreadCounts(db, userId)).allUnread).toBe(0);
    });

    it("deleting a collection keeps its memberships and hides members of unsubscribed sources", async () => {
      const { userId, sourceId, entryA, collectionId } = await setup();
      await addEntriesToCollection(db, userId, collectionId, [entryA]);
      await db
        .update(subscriptions)
        .set({ unsubscribedAt: new Date() })
        .where(eq(subscriptions.id, sourceId));
      const caller = createCaller(await createAuthContext(userId));

      await caller.subscriptions.delete({ id: collectionId });

      // Like an unsubscribed feed's, the memberships stay and stop counting
      // anywhere but the collection's own counter (#1846).
      expect(
        await db
          .select({ entryId: subscriptionEntries.entryId })
          .from(subscriptionEntries)
          .where(eq(subscriptionEntries.subscriptionId, collectionId))
      ).toEqual([{ entryId: entryA }]);
      expect(await getEntries(db, userId, [entryA])).toEqual([]);
      expect(await counters(collectionId)).toEqual({ unread: 1 });
      expect((await getUserUnreadCounts(db, userId)).allUnread).toBe(0);
      await expectNoDrift();
    });
  });

  describe("deleting with its saved articles", () => {
    it("deletes only saved articles in no other active collection", async () => {
      const { userId, entryA, collectionId } = await setup();
      const caller = createCaller(await createAuthContext(userId));
      const { subscription: kept } = await createCollection(db, userId, "Kept");
      const { subscription: deleted } = await createCollection(db, userId, "Deleted");
      const upload = (title: string, collectionIds: string[]) =>
        uploadArticle(db, userId, { content: "Body", title, collectionIds });
      const onlyHere = await upload("Only here", [collectionId]);
      const alsoKept = await upload("Also kept", [collectionId, kept.id]);
      const alsoDeleted = await upload("Also in a deleted one", [collectionId, deleted.id]);
      const notInIt = await upload("Not in it", []);
      await addEntriesToCollection(db, userId, collectionId, [entryA]);
      await caller.collections.delete({ id: deleted.id });

      const { counts } = await caller.collections.delete({
        id: collectionId,
        deleteSavedArticles: true,
      });

      const remaining = await getEntries(db, userId, [
        onlyHere.id,
        alsoKept.id,
        alsoDeleted.id,
        notInIt.id,
        entryA,
      ]);
      expect(remaining.map((e) => e.id).sort()).toEqual([alsoKept.id, notInIt.id, entryA].sort());
      const tombstones = await db
        .select({ entryId: entryTombstones.entryId })
        .from(entryTombstones)
        .where(eq(entryTombstones.userId, userId));
      expect(tombstones.map((t) => t.entryId).sort()).toEqual([onlyHere.id, alsoDeleted.id].sort());
      expect(counts.saved).toEqual({ unread: 2 });
      await expectNoDrift();
    });

    it("refuses another user's collection", async () => {
      const { userId, collectionId } = await setup();
      const article = await uploadArticle(db, userId, {
        content: "Body",
        title: "Mine",
        collectionIds: [collectionId],
      });
      const otherCaller = createCaller(await createAuthContext(await createTestUser()));

      await expect(
        otherCaller.collections.delete({ id: collectionId, deleteSavedArticles: true })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await getEntries(db, userId, [article.id])).toHaveLength(1);
    });

    it("refuses to delete a feed subscription as a collection", async () => {
      const { userId, sourceId, entryA } = await setup();
      const caller = createCaller(await createAuthContext(userId));

      await expect(
        caller.collections.delete({ id: sourceId, deleteSavedArticles: true })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await getEntries(db, userId, [entryA])).toHaveLength(1);
    });
  });

  it("counts only newly added articles toward the size cap (#2288)", async () => {
    const { userId, feedId, collectionId } = await setup();
    const cap = 3;
    const members = await createTestEntryBatch(feedId, cap, {
      start: new Date("2025-01-01T00:00:00Z"),
    });
    await createTestMembership(collectionId, userId, members);
    const [extra] = await createTestEntryBatch(feedId, 1, { start: new Date() });
    await createTestUserEntries({ userId, entryId: extra });

    await withPlanLimits("unlimited", { maxCollectionEntries: cap }, async () => {
      const retry = await addEntriesToCollection(db, userId, collectionId, [members[0]]);
      expect(retry.entryIds).toEqual([]);

      await expect(
        addEntriesToCollection(db, userId, collectionId, [members[0], extra])
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
    const [rejected] = await getEntries(db, userId, [extra]);
    expect(rejected.subscriptionIds).not.toContain(collectionId);
  });

  it("keeps the counters exact when a collection is deleted while being added to", async () => {
    for (let i = 0; i < 5; i++) {
      const { userId, entryA, collectionId } = await setup();
      const caller = createCaller(await createAuthContext(userId));

      await Promise.allSettled([
        addEntriesToCollection(db, userId, collectionId, [entryA]),
        caller.subscriptions.delete({ id: collectionId }),
      ]);

      await expectNoDrift();
    }
  });

  describe("delta sync", () => {
    // An article from an unsubscribed feed is visible only through the
    // collection, so joining or leaving it must reach offline clients.
    /** A sync cursor strictly before anything written after it returns. */
    async function cursorNow(): Promise<string> {
      const now = new Date().toISOString();
      // Writes stamp updated_at with millisecond JS dates; one in the same
      // millisecond as the cursor wouldn't sort after it.
      await new Promise((resolve) => setTimeout(resolve, 2));
      return now;
    }

    async function changesSince(userId: string, since: string) {
      const caller = createCaller(await createAuthContext(userId));
      const result = await caller.sync.changes({ entries: since, entriesSince: since });
      return {
        delivered: result.events.flatMap((e) =>
          e.type === "entry_state_changed" ? [e.entryId] : []
        ),
        hidden: result.deletions.map((d) => d.entryId),
        memberships: result.collectionMemberships,
      };
    }

    /** entryA in the collection, its feed unsubscribed: visible only through it. */
    async function setupCollectedOnly() {
      const world = await setup();
      await addEntriesToCollection(db, world.userId, world.collectionId, [world.entryA]);
      await db
        .update(subscriptions)
        .set({ unsubscribedAt: new Date() })
        .where(eq(subscriptions.id, world.sourceId));
      return world;
    }

    it("re-delivers an article that joins or leaves a collection with its memberships", async () => {
      const { userId, entryA, collectionId } = await setup();
      let since = await cursorNow();

      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      expect(await changesSince(userId, since)).toMatchObject({
        delivered: [entryA],
        memberships: [{ entryId: entryA, subscriptionIds: [collectionId] }],
      });

      since = await cursorNow();
      await removeEntriesFromCollection(db, userId, collectionId, [entryA]);

      // Still visible through its feed, so delivered with no collections.
      expect(await changesSince(userId, since)).toMatchObject({
        delivered: [entryA],
        memberships: [{ entryId: entryA, subscriptionIds: [] }],
      });
    });

    it("syncs a change to an article visible only through a collection as visible", async () => {
      // The sync visibility predicate repeats visible_entries'; without the
      // membership arm this would come back as hidden.
      const { userId, entryA, collectionId } = await setupCollectedOnly();
      const since = await cursorNow();

      await markEntriesRead(db, userId, [{ id: entryA }], true);

      expect(await changesSince(userId, since)).toEqual({
        delivered: [entryA],
        hidden: [],
        memberships: [{ entryId: entryA, subscriptionIds: [collectionId] }],
      });
    });

    it("reports only the user's own collections holding an article", async () => {
      const { userId, feedId, entryA, collectionId } = await setup();
      const otherId = await createTestUser();
      await createTestSubscription(otherId, feedId);
      await createTestUserEntries({ userId: otherId, entryId: entryA });
      const other = await createCollection(db, otherId, "Theirs");
      await addEntriesToCollection(db, otherId, other.subscription.id, [entryA]);
      const since = await cursorNow();

      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      expect((await changesSince(userId, since)).memberships).toEqual([
        { entryId: entryA, subscriptionIds: [collectionId] },
      ]);
    });

    it("reports an article hidden when it leaves its only route into view", async () => {
      const removed = await setupCollectedOnly();
      let since = await cursorNow();
      await removeEntriesFromCollection(db, removed.userId, removed.collectionId, [removed.entryA]);
      expect((await changesSince(removed.userId, since)).hidden).toEqual([removed.entryA]);

      const deleted = await setupCollectedOnly();
      since = await cursorNow();
      await createCaller(await createAuthContext(deleted.userId)).subscriptions.delete({
        id: deleted.collectionId,
      });
      expect((await changesSince(deleted.userId, since)).hidden).toEqual([deleted.entryA]);
    });
  });

  describe("filters", () => {
    it("lists a collection's members and marks only them read", async () => {
      const { userId, entryA, entryB, collectionId } = await setup();
      await addEntriesToCollection(db, userId, collectionId, [entryA]);

      expect(await listIds(userId, { subscriptionId: collectionId })).toEqual([entryA]);

      const { entryIds: marked } = await markAllEntriesRead(db, {
        userId,
        subscriptionId: collectionId,
        showSpam: false,
      });
      expect(marked).toEqual([entryA]);
      const [rowB] = await db
        .select({ read: userEntries.read })
        .from(userEntries)
        .where(and(eq(userEntries.userId, userId), eq(userEntries.entryId, entryB)));
      expect(rowB.read).toBe(false);
    });

    it("a tag holding a feed and a collection lists each article once", async () => {
      const { userId, sourceId, entryA, entryB, collectionId } = await setup();
      const otherFeed = await createTestFeed();
      await createTestSubscription(userId, otherFeed);
      const otherEntry = await createTestEntry(otherFeed, { userIds: [userId] });
      await addEntriesToCollection(db, userId, collectionId, [entryA, otherEntry]);
      const tagId = await createTestTag(userId, { subscriptionIds: [sourceId, collectionId] });

      expect(await listIds(userId, { tagId })).toEqual([entryA, entryB, otherEntry].sort());
    });
  });

  it("reports the tag lists holding each changed article, as its lists list it", async () => {
    const { userId, feedId, entryA, entryB, collectionId } = await setup();
    const tagId = await createTestTag(userId, { subscriptionIds: [collectionId] });
    const saved = await uploadArticle(db, userId, { content: "Body", title: "Paper" });
    // Another user's tag on the same feed never reaches this user's lists.
    const otherUser = await createTestUser();
    const otherSubscription = await createTestSubscription(otherUser, feedId);
    await createTestTag(otherUser, { subscriptionIds: [otherSubscription] });
    const tagLists = async (added: boolean) => {
      const change = added ? addEntriesToCollection : removeEntriesFromCollection;
      const result = await change(db, userId, collectionId, [entryA, saved.id]);
      return Object.fromEntries(result.tagLists.map(({ entryId, ...lists }) => [entryId, lists]));
    };

    expect(await tagLists(true)).toEqual({
      [entryA]: { tagIds: [tagId], uncategorized: true },
      // Saved is never Uncategorized.
      [saved.id]: { tagIds: [tagId], uncategorized: false },
    });
    expect(await listIds(userId, { tagId })).toEqual([entryA, saved.id].sort());
    expect(await listIds(userId, { uncategorized: true })).toEqual([entryA, entryB].sort());

    expect(await tagLists(false)).toEqual({
      [entryA]: { tagIds: [], uncategorized: true },
      [saved.id]: { tagIds: [], uncategorized: false },
    });
    expect(await listIds(userId, { tagId })).toEqual([]);
  });

  describe("isolation", () => {
    it("skips articles the user can't see", async () => {
      const { userId, collectionId } = await setup();
      const otherUser = await createTestUser();
      const otherFeed = await createTestFeed();
      await createTestSubscription(otherUser, otherFeed);
      const foreignEntry = await createTestEntry(otherFeed, { userIds: [otherUser] });

      const result = await addEntriesToCollection(db, userId, collectionId, [foreignEntry]);

      expect(result.entryIds).toEqual([]);
      expect(await listIds(userId, { subscriptionId: collectionId })).toEqual([]);
    });

    it("rejects another user's collection and plain feed subscriptions", async () => {
      const { userId, sourceId, entryA, collectionId } = await setup();
      const otherUser = await createTestUser();
      const otherCaller = createCaller(await createAuthContext(otherUser));
      const caller = createCaller(await createAuthContext(userId));

      await expect(
        otherCaller.collections.addEntries({ id: collectionId, entryIds: [entryA] })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        caller.collections.addEntries({ id: sourceId, entryIds: [entryA] })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("skips an article the user has a row for but can't see", async () => {
      const { userId, sourceId, entryA, collectionId } = await setup();
      await db
        .update(subscriptions)
        .set({ unsubscribedAt: new Date() })
        .where(eq(subscriptions.id, sourceId));

      const result = await addEntriesToCollection(db, userId, collectionId, [entryA]);

      expect(result.entryIds).toEqual([]);
      expect(await getEntries(db, userId, [entryA])).toEqual([]);
    });

    it("rejects adding to a collection that was just deleted", async () => {
      const { userId, entryA, collectionId } = await setup();
      await createCaller(await createAuthContext(userId)).subscriptions.delete({
        id: collectionId,
      });

      await expect(
        addEntriesToCollection(db, userId, collectionId, [entryA])
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("checks a save's collections before saving, and needs a reader scope for them", async () => {
      const { userId, collectionId } = await setup();
      const other = await setup();
      const caller = createCaller(await createAuthContext(userId));
      const html = "<html><head><title>T</title></head><body><p>Body</p></body></html>";

      await expect(
        caller.saved.save({
          url: "https://example.com/a",
          html,
          collectionIds: [other.collectionId],
        })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await savedEntryCount(userId)).toBe(0);

      const saveOnly = createCaller({
        ...(await createAuthContext(userId)),
        authType: "api_token",
        scopes: ["saved:write"],
      });
      await expect(
        saveOnly.saved.save({ url: "https://example.com/b", html, collectionIds: [collectionId] })
      ).rejects.toMatchObject({ code: "FORBIDDEN" });

      const { article, counts } = await caller.saved.save({
        url: "https://example.com/c",
        html,
        collectionIds: [collectionId],
      });
      expect(await listIds(userId, { subscriptionId: collectionId })).toEqual([article.id]);
      // The counts cover the collections it joined, not just the global lists.
      expect(counts).toMatchObject({
        all: { unread: 3 },
        saved: { unread: 1 },
        subscriptions: [{ id: collectionId, unread: 1 }],
      });
    });

    it("checks an upload's collections before saving, and files it into them", async () => {
      const { userId, collectionId } = await setup();
      const other = await setup();
      const file = { content: Buffer.from("# Notes\n\nBody").toString("base64"), filename: "a.md" };
      const markdown = { content: "# Notes\n\nBody", title: "Notes" };

      await expect(
        uploadFile(db, userId, { ...file, collectionIds: [other.collectionId] })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        uploadArticle(db, userId, { ...markdown, collectionIds: [other.collectionId] })
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await savedEntryCount(userId)).toBe(0);

      const caller = createCaller(await createAuthContext(userId));
      const { article: uploaded, counts } = await caller.saved.uploadFile({
        ...file,
        collectionIds: [collectionId],
      });
      // The counts cover the collections it joined, not just the global lists.
      expect(counts).toMatchObject({
        all: { unread: 3 },
        saved: { unread: 1 },
        subscriptions: [{ id: collectionId, unread: 1 }],
      });
      const written = await uploadArticle(db, userId, {
        ...markdown,
        collectionIds: [collectionId],
      });
      expect(await listIds(userId, { subscriptionId: collectionId })).toEqual(
        [uploaded.id, written.id].sort()
      );
    });

    it("returns the counts of the collections a deleted article left (#2018)", async () => {
      const { userId, collectionId } = await setup();
      const tagId = await createTestTag(userId, { subscriptionIds: [collectionId] });
      const caller = createCaller(await createAuthContext(userId));
      const saved = await uploadArticle(db, userId, {
        content: "Body",
        title: "Paper",
        collectionIds: [collectionId],
      });

      const { counts } = await caller.saved.delete({ id: saved.id });

      expect(counts).toMatchObject({
        all: { unread: 2 },
        saved: { unread: 0 },
        subscriptions: [{ id: collectionId, unread: 0, tagIds: [tagId] }],
        tags: [{ id: tagId, unread: 0 }],
      });
    });
  });

  it("counts a new collection's tags in the affected counts", async () => {
    const { userId, entryA, collectionId } = await setup();
    const tagId = await createTestTag(userId, { subscriptionIds: [collectionId] });

    const { counts } = await addEntriesToCollection(db, userId, collectionId, [entryA]);

    expect(counts?.tags).toEqual([{ id: tagId, unread: 1 }]);
    expect(
      (await getBulkEntryRelatedCounts(db, userId, [{ id: entryA, subscriptionId: null }])).tags
    ).toEqual([{ id: tagId, unread: 1 }]);
  });

  describe("names (#1846)", () => {
    async function collectionIds(userId: string): Promise<string[]> {
      const rows = await db
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(and(eq(subscriptions.userId, userId), eq(subscriptions.type, "collection")));
      return rows.map((row) => row.id);
    }

    it("returns the existing collection, ignoring case, with its real counts", async () => {
      const { userId, entryA, collectionId } = await setup();
      const tagId = await createTestTag(userId, { subscriptionIds: [collectionId] });
      await addEntriesToCollection(db, userId, collectionId, [entryA]);
      const caller = createCaller(await createAuthContext(userId));

      const again = await caller.collections.create({ name: "research" });

      expect(again).toMatchObject({
        created: false,
        subscription: {
          id: collectionId,
          title: "Research",
          unreadCount: 1,
          tags: [{ id: tagId }],
        },
        counts: { subscriptions: [{ id: collectionId, unread: 1 }] },
      });
      expect(await collectionIds(userId)).toEqual([collectionId]);
    });

    it("gives concurrent creates of one name the same collection", async () => {
      const userId = await createTestUser();

      const results = await Promise.all([
        createCollection(db, userId, "Same"),
        createCollection(db, userId, "same"),
      ]);

      expect(new Set(results.map((r) => r.subscription.id)).size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      expect(await collectionIds(userId)).toHaveLength(1);
    });

    it("lets a deleted collection's name be reused", async () => {
      const { userId, collectionId } = await setup();
      const caller = createCaller(await createAuthContext(userId));
      await caller.subscriptions.delete({ id: collectionId });

      const again = await caller.collections.create({ name: "Research" });

      expect(again.created).toBe(true);
      expect(again.subscription.id).not.toBe(collectionId);
    });

    it("refuses renaming a collection onto another's name, ignoring case", async () => {
      const { userId, collectionId } = await setup();
      await createCollection(db, userId, "Reading");
      const caller = createCaller(await createAuthContext(userId));

      await expect(
        caller.subscriptions.update({ id: collectionId, customTitle: " reading " })
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "A collection with this name already exists",
      });
    });

    it("allows renaming a collection to another capitalization of its own name", async () => {
      const { userId, collectionId } = await setup();
      const caller = createCaller(await createAuthContext(userId));

      const result = await caller.subscriptions.update({
        id: collectionId,
        customTitle: "RESEARCH",
      });

      expect(result.title).toBe("RESEARCH");
    });

    it.each([null, "", "  "])("refuses clearing a collection's name (%j)", async (customTitle) => {
      const { userId, collectionId } = await setup();
      const caller = createCaller(await createAuthContext(userId));

      await expect(
        caller.subscriptions.update({ id: collectionId, customTitle })
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect((await caller.subscriptions.get({ id: collectionId })).title).toBe("Research");
    });

    it("lets a feed take a collection's name", async () => {
      const { userId, sourceId } = await setup();
      const caller = createCaller(await createAuthContext(userId));

      const result = await caller.subscriptions.update({ id: sourceId, customTitle: "research" });

      expect(result.title).toBe("research");
    });
  });
});
