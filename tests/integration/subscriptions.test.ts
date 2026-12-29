/**
 * Integration tests for feed subscriptions.
 *
 * These tests verify the subscribe-to-existing feed logic, ensuring that
 * users see only current entries (based on lastSeenAt) and don't see older
 * entries from previous fetches.
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../src/server/db";
import {
  users,
  feeds,
  entries,
  entrySightings,
  subscriptions,
  userEntries,
  jobs,
} from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { createCaller } from "../../src/server/trpc/root";
import * as subscriptionsService from "../../src/server/services/subscriptions";
import {
  createAuthContext,
  createTestEntry,
  createTestSubscription,
  createTestTag,
  createTestUser,
  createTestFeed as createSharedTestFeed,
  withoutLinkConstraints,
} from "./helpers";

// ============================================================================
// Test Helpers
// ============================================================================

/**
 * Wraps the shared feed factory with a feed that is not stale, so the
 * subscribe flow doesn't attempt a real network refresh
 * (shouldRefetchOnSubscribe → false). Tests that exercise the forced-refresh
 * path override staleAt.
 */
async function createTestFeed(overrides: Partial<typeof feeds.$inferInsert>): Promise<string> {
  return createSharedTestFeed({
    staleAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  });
}

/**
 * Gets user_entries count for a user.
 */
async function getUserEntriesCount(userId: string): Promise<number> {
  const result = await db.select().from(userEntries).where(eq(userEntries.userId, userId));
  return result.length;
}

/**
 * Gets specific user_entries for a user.
 */
async function getUserEntries(userId: string): Promise<Array<{ entryId: string }>> {
  const result = await db
    .select({ entryId: userEntries.entryId })
    .from(userEntries)
    .where(eq(userEntries.userId, userId));
  return result;
}

// ============================================================================
// Tests
// ============================================================================

describe("Subscriptions - Subscribe to Existing Feed", () => {
  async function cleanup(): Promise<void> {
    await db.delete(userEntries);
    await db.delete(entries);
    await db.delete(subscriptions);
    await db.delete(feeds);
    await db.delete(users);
  }

  beforeEach(cleanup);
  afterAll(cleanup);

  describe("Entry visibility based on lastSeenAt", () => {
    it("shows only current entries when subscribing to existing feed", async () => {
      // User A subscribes to a feed
      const userAId = await createTestUser({ emailPrefix: "userA" });

      // Create a feed that has been fetched
      const feedUrl = "https://example.com/feed.xml";
      const fetch1Time = new Date("2024-01-01T10:00:00Z");
      const fetch2Time = new Date("2024-01-02T10:00:00Z");

      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: fetch2Time,
        lastEntriesUpdatedAt: fetch2Time,
      });

      // First fetch had entries 1 and 2
      const entry1Id = await createTestEntry(feedId, {
        guid: "entry-1",
        title: "Old Entry 1",
        fetchedAt: fetch1Time,
        lastSeenAt: fetch1Time, // Old timestamp
      });

      const entry2Id = await createTestEntry(feedId, {
        guid: "entry-2",
        title: "Old Entry 2",
        fetchedAt: fetch1Time,
        lastSeenAt: fetch1Time, // Old timestamp
      });

      // Second fetch has entries 2, 3, and 4 (entry 1 disappeared, 3 and 4 are new)
      // Entry 2 is updated to current fetch time
      await db
        .update(entrySightings)
        .set({ lastSeenAt: fetch2Time })
        .where(eq(entrySightings.entryId, entry2Id));

      const entry3Id = await createTestEntry(feedId, {
        guid: "entry-3",
        title: "Current Entry 3",
        fetchedAt: fetch2Time,
        lastSeenAt: fetch2Time, // Current timestamp
      });

      const entry4Id = await createTestEntry(feedId, {
        guid: "entry-4",
        title: "Current Entry 4",
        fetchedAt: fetch2Time,
        lastSeenAt: fetch2Time, // Current timestamp
      });

      // User A already subscribed
      await createTestSubscription(userAId, feedId);

      // User B subscribes to the same feed
      const userBId = await createTestUser({ emailPrefix: "userB" });
      const ctxB = await createAuthContext(userBId);
      const callerB = createCaller(ctxB);

      const result = await callerB.subscriptions.create({ url: feedUrl });

      expect(result.url).toBe(feedUrl);
      expect(result.unreadCount).toBe(3);

      // Verify User B has user_entries for only the current entries (2, 3, 4)
      const userBEntries = await getUserEntries(userBId);
      const userBEntryIds = userBEntries.map((e) => e.entryId).sort();

      expect(userBEntryIds).toHaveLength(3);
      expect(userBEntryIds).toContain(entry2Id);
      expect(userBEntryIds).toContain(entry3Id);
      expect(userBEntryIds).toContain(entry4Id);
      expect(userBEntryIds).not.toContain(entry1Id); // Old entry should not be visible
    });

    it("grants a new subscriber everything current unread, however old (#2036)", async () => {
      // Everything is news to someone who hasn't seen the feed before: the
      // backfill guard is only for subscribers who were already watching, even
      // for an archive replay a push vouches for.
      const feedUrl = `https://example.com/backfill-${generateUuidv7()}.xml`;
      const now = Date.now();
      const lastPoll = new Date(now - 30 * 60 * 1000);
      const pushedAt = new Date(now - 10 * 60 * 1000);
      const archiveDate = new Date("2022-03-01T00:00:00Z");

      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: lastPoll,
        lastEntriesUpdatedAt: lastPoll,
        websubActive: true,
      });
      const listedOldId = await createTestEntry(feedId, {
        publishedAt: archiveDate,
        fetchedAt: lastPoll,
        lastSeenAt: lastPoll,
      });
      const pushedOldId = await createTestEntry(feedId, {
        publishedAt: archiveDate,
        fetchedAt: pushedAt,
        lastSeenAt: null,
        pushedAt,
      });
      const pushedFreshId = await createTestEntry(feedId, {
        publishedAt: pushedAt,
        fetchedAt: pushedAt,
        lastSeenAt: null,
        pushedAt,
      });

      const userId = await createTestUser({ emailPrefix: "backfillsub" });
      const caller = createCaller(await createAuthContext(userId));
      const result = await caller.subscriptions.create({ url: feedUrl });

      const rows = await db
        .select({ entryId: userEntries.entryId, read: userEntries.read })
        .from(userEntries)
        .where(eq(userEntries.userId, userId));
      const readById = Object.fromEntries(rows.map((r) => [r.entryId, r.read]));
      expect(readById).toEqual({
        [listedOldId]: false,
        [pushedOldId]: false,
        [pushedFreshId]: false,
      });
      expect(result.unreadCount).toBe(3);
    });

    it.each([
      {
        case: "inserted by a push since the last poll",
        lastSeenAt: null,
        pushedAgoMin: 10,
        granted: true,
      },
      {
        case: "re-announced by a push since the last poll",
        lastSeenAt: new Date("2024-01-01T09:00:00Z"),
        pushedAgoMin: 10,
        granted: true,
      },
      // That poll didn't list it, so the publisher has removed it (#1959).
      {
        case: "pushed before the last poll, which didn't list it",
        lastSeenAt: null,
        pushedAgoMin: 60,
        granted: false,
      },
    ])("grants an entry $case: $granted", async ({ lastSeenAt, pushedAgoMin, granted }) => {
      // A hub announcing an entry after the last poll says it's in the feed
      // until the next poll, which stamps it or leaves it out.
      const userId = await createTestUser();
      const feedUrl = `https://example.com/pushed-${generateUuidv7()}.xml`;
      const pollTime = new Date("2024-01-01T10:00:00Z");
      const now = Date.now();
      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: new Date(now - 30 * 60 * 1000),
        lastEntriesUpdatedAt: pollTime,
        websubActive: true,
      });
      const polledId = await createTestEntry(feedId, { fetchedAt: pollTime, lastSeenAt: pollTime });
      const pushedId = await createTestEntry(feedId, {
        fetchedAt: pollTime,
        lastSeenAt,
        pushedAt: new Date(now - pushedAgoMin * 60 * 1000),
      });

      const caller = createCaller(await createAuthContext(userId));
      await caller.subscriptions.create({ url: feedUrl });

      const entryIds = (await getUserEntries(userId)).map((e) => e.entryId).sort();
      expect(entryIds).toEqual(granted ? [polledId, pushedId].sort() : [polledId]);
    });
  });

  describe("Edge cases", () => {
    it("handles feed with no lastEntriesUpdatedAt (never had entry changes)", async () => {
      const userId = await createTestUser();

      const feedUrl = "https://example.com/feed-no-changes.xml";
      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: new Date("2024-01-01T10:00:00Z"),
        lastEntriesUpdatedAt: null, // Never had entry changes
      });

      // Create some entries (shouldn't be visible since lastEntriesUpdatedAt is null)
      await createTestEntry(feedId, {
        guid: "entry-1",
        title: "Entry 1",
      });

      const caller = createCaller(await createAuthContext(userId));

      const result = await caller.subscriptions.create({ url: feedUrl });

      expect(result.unreadCount).toBe(0);

      // Verify no user_entries created
      const count = await getUserEntriesCount(userId);
      expect(count).toBe(0);
    });

    it("handles resubscribing after unsubscribing", async () => {
      const userId = await createTestUser();

      const feedUrl = "https://example.com/resubscribe.xml";
      const fetchTime = new Date("2024-01-01T10:00:00Z");

      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
      });

      await createTestEntry(feedId, {
        guid: "entry-1",
        title: "Entry 1",
        fetchedAt: fetchTime,
        lastSeenAt: fetchTime,
      });

      await createTestEntry(feedId, {
        guid: "entry-2",
        title: "Entry 2",
        fetchedAt: fetchTime,
        lastSeenAt: fetchTime,
      });

      const caller = createCaller(await createAuthContext(userId));

      // First subscription
      const result1 = await caller.subscriptions.create({ url: feedUrl });
      const subscriptionId = result1.id;

      expect(result1.unreadCount).toBe(2);

      // Verify user_entries exist
      let userEntriesResult = await getUserEntries(userId);
      expect(userEntriesResult).toHaveLength(2);

      // Unsubscribe
      await caller.subscriptions.delete({ id: subscriptionId });

      // Verify subscription is soft-deleted
      const unsubscribed = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.id, subscriptionId))
        .limit(1);
      expect(unsubscribed[0].unsubscribedAt).not.toBeNull();

      // Resubscribe
      const result2 = await caller.subscriptions.create({ url: feedUrl });

      // Should reactivate the same subscription
      expect(result2.id).toBe(subscriptionId);
      expect(result2.unreadCount).toBe(2);

      // Verify subscription is reactivated
      const reactivated = await db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.id, subscriptionId))
        .limit(1);
      expect(reactivated[0].unsubscribedAt).toBeNull();

      // Verify user_entries are populated again
      userEntriesResult = await getUserEntries(userId);
      expect(userEntriesResult).toHaveLength(2);
    });

    it("runs feed discovery for a known-but-never-fetched feed (unresolved URL)", async () => {
      const userId = await createTestUser();

      // A row with lastFetchedAt=null can be an unresolved/raw URL (e.g. inserted
      // by an OPML import, which may be an HTML page), so the
      // subscribe path must still run feed discovery rather than trusting the URL
      // as a feed. Discovery fetches the URL, which isn't reachable in tests, so
      // it throws — surfacing as a subscribe error, as before.
      const feedUrl = "https://example.com/never-fetched.xml";
      await createTestFeed({
        url: feedUrl,
        lastFetchedAt: null,
        lastEntriesUpdatedAt: null,
      });

      const caller = createCaller(await createAuthContext(userId));
      await expect(caller.subscriptions.create({ url: feedUrl })).rejects.toThrow();
    });

    it("defers population and schedules a forced refresh for a stale feed", async () => {
      const userId = await createTestUser();

      // A previously-fetched feed (lastFetchedAt set) that is now due for a poll
      // is stale: its cached entries can't be trusted as the current set. The
      // subscribe path skips the synchronous populate and schedules an immediate
      // forced background refresh instead; the refresh's fanout populates the
      // subscriber from ground truth once the worker runs it. So subscribing
      // succeeds immediately with no entries yet (and never touches the network
      // on the request path).
      const feedUrl = "https://example.com/known-stale.xml";
      const fetchTime = new Date("2024-01-01T10:00:00Z");
      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
        staleAt: new Date("2024-01-01T11:00:00Z"), // long past
      });
      await createTestEntry(feedId, {
        guid: "known-stale-a",
        fetchedAt: fetchTime,
        lastSeenAt: fetchTime,
      });

      const caller = createCaller(await createAuthContext(userId));
      const result = await caller.subscriptions.create({ url: feedUrl });

      // No synchronous populate — entries arrive via the background refresh.
      expect(result.unreadCount).toBe(0);
      expect(await getUserEntriesCount(userId)).toBe(0);

      // A forced-reprocess fetch job was scheduled to run now.
      const [job] = await db
        .select({ payload: jobs.payload, nextRunAt: jobs.nextRunAt })
        .from(jobs)
        .where(and(eq(jobs.type, "fetch_feed"), sql`${jobs.payload}->>'feedId' = ${feedId}`));
      expect(job).toBeDefined();
      expect(
        typeof (job.payload as { forceReprocessRequestedAt?: string }).forceReprocessRequestedAt
      ).toBe("string");
      expect(job.nextRunAt).not.toBeNull();
      expect(job.nextRunAt!.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it("handles feed where all entries have disappeared (no current entries)", async () => {
      const userId = await createTestUser();

      const feedUrl = "https://example.com/all-disappeared.xml";
      const fetch1Time = new Date("2024-01-01T10:00:00Z");
      const fetch2Time = new Date("2024-01-02T10:00:00Z");

      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: fetch2Time,
        lastEntriesUpdatedAt: fetch2Time,
      });

      // First fetch had entries
      await createTestEntry(feedId, {
        guid: "entry-1",
        title: "Old Entry 1",
        fetchedAt: fetch1Time,
        lastSeenAt: fetch1Time,
      });

      await createTestEntry(feedId, {
        guid: "entry-2",
        title: "Old Entry 2",
        fetchedAt: fetch1Time,
        lastSeenAt: fetch1Time,
      });

      // Second fetch had no entries (all disappeared)
      // lastEntriesUpdatedAt is fetch2Time but no entries have that lastSeenAt

      const caller = createCaller(await createAuthContext(userId));

      const result = await caller.subscriptions.create({ url: feedUrl });

      expect(result.unreadCount).toBe(0);

      // Verify no user_entries created
      const count = await getUserEntriesCount(userId);
      expect(count).toBe(0);
    });
  });

  describe("Idempotent subscribe", () => {
    it("returns existing subscription when subscribing twice", async () => {
      const userId = await createTestUser();

      const feedUrl = "https://example.com/idempotent.xml";
      const fetchTime = new Date("2024-01-01T10:00:00Z");

      const feedId = await createTestFeed({
        url: feedUrl,
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
      });

      await createTestEntry(feedId, {
        guid: "entry-1",
        fetchedAt: fetchTime,
        lastSeenAt: fetchTime,
      });

      await createTestEntry(feedId, {
        guid: "entry-2",
        fetchedAt: fetchTime,
        lastSeenAt: fetchTime,
      });

      const caller = createCaller(await createAuthContext(userId));

      // First subscribe
      const result1 = await caller.subscriptions.create({ url: feedUrl });
      expect(result1.unreadCount).toBe(2);

      // Second subscribe — should return same subscription, not error
      const result2 = await caller.subscriptions.create({ url: feedUrl });
      expect(result2.id).toBe(result1.id);
      expect(result2.unreadCount).toBe(2);
      expect(result2.subscribedAt).toEqual(result1.subscribedAt);

      // Should not duplicate user_entries
      const entriesResult = await getUserEntries(userId);
      expect(entriesResult).toHaveLength(2);
    });
  });

  // Feeds are found by exact URL, stored in one normalized form, so any
  // spelling of a stored feed's URL must reach its row, not create another.
  describe("Feed URLs stored normalized", () => {
    async function storedFeed(): Promise<{ feedId: string; spelling: string }> {
      const path = `${generateUuidv7()}/Feed`;
      const fetchTime = new Date("2024-01-01T10:00:00Z");
      const feedId = await createTestFeed({
        url: `https://blog.example.com/${path}`,
        lastFetchedAt: fetchTime,
      });
      return { feedId, spelling: `https://Blog.Example.com:443/${path}#latest` };
    }

    async function feedIdsOfSubscriptions(userId: string): Promise<(string | null)[]> {
      const rows = await db
        .select({ feedId: subscriptions.feedId })
        .from(subscriptions)
        .where(eq(subscriptions.userId, userId));
      return rows.map((r) => r.feedId);
    }

    it("joins another user to the same feed row from any spelling", async () => {
      const { feedId, spelling } = await storedFeed();
      await createTestSubscription(await createTestUser(), feedId);
      const userId = await createTestUser();

      await createCaller(await createAuthContext(userId)).subscriptions.create({ url: spelling });

      expect(await feedIdsOfSubscriptions(userId)).toEqual([feedId]);
    });

    it("reactivates the same subscription after unsubscribing", async () => {
      const { feedId, spelling } = await storedFeed();
      const userId = await createTestUser();
      const caller = createCaller(await createAuthContext(userId));
      const first = await caller.subscriptions.create({ url: spelling });
      await caller.subscriptions.delete({ id: first.id });

      const again = await caller.subscriptions.create({ url: spelling });

      expect(again.id).toBe(first.id);
      expect(await feedIdsOfSubscriptions(userId)).toEqual([feedId]);
    });
  });

  describe("Reactivation preserves settings", () => {
    it("preserves custom title and fetchFullContent after resubscribe", async () => {
      const userId = await createTestUser();

      const feedUrl = "https://example.com/reactivate-settings.xml";
      const fetchTime = new Date("2024-01-01T10:00:00Z");

      const feedId = await createTestFeed({
        url: feedUrl,
        title: "Original Title",
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
      });

      await createTestEntry(feedId, {
        guid: "entry-1",
        fetchedAt: fetchTime,
        lastSeenAt: fetchTime,
      });

      const caller = createCaller(await createAuthContext(userId));

      // Subscribe
      const result1 = await caller.subscriptions.create({ url: feedUrl });
      const subscriptionId = result1.id;

      // Set custom title and fetchFullContent
      await db
        .update(subscriptions)
        .set({ customTitle: "My Custom Title", fetchFullContent: true })
        .where(eq(subscriptions.id, subscriptionId));

      // Unsubscribe
      await caller.subscriptions.delete({ id: subscriptionId });

      // Resubscribe
      const result2 = await caller.subscriptions.create({ url: feedUrl });

      // Should reactivate same subscription with preserved settings
      expect(result2.id).toBe(subscriptionId);
      expect(result2.title).toBe("My Custom Title");
      expect(result2.fetchFullContent).toBe(true);
      expect(result2.originalTitle).toBe("Original Title");
    });
  });

  describe("Full content by default (plugin opt-in)", () => {
    it("defaults fetchFullContent on for a Bluesky RSS feed", async () => {
      const userId = await createTestUser();
      const feedUrl = "https://bsky.app/profile/someone.bsky.social/rss";
      const fetchTime = new Date("2024-01-01T10:00:00Z");
      await createTestFeed({
        url: feedUrl,
        title: "Someone",
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
      });

      const caller = createCaller(await createAuthContext(userId));
      const result = await caller.subscriptions.create({ url: feedUrl });

      expect(result.fetchFullContent).toBe(true);
    });

    it("leaves fetchFullContent off for an ordinary feed", async () => {
      const userId = await createTestUser();
      const feedUrl = "https://example.com/ordinary.xml";
      const fetchTime = new Date("2024-01-01T10:00:00Z");
      await createTestFeed({
        url: feedUrl,
        title: "Ordinary",
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
      });

      const caller = createCaller(await createAuthContext(userId));
      const result = await caller.subscriptions.create({ url: feedUrl });

      expect(result.fetchFullContent).toBe(false);
    });

    it("does not override a resubscribe's stored preference", async () => {
      const userId = await createTestUser();
      const feedUrl = "https://bsky.app/profile/optout.bsky.social/rss";
      const fetchTime = new Date("2024-01-01T10:00:00Z");
      await createTestFeed({
        url: feedUrl,
        title: "Opt Out",
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
      });

      const caller = createCaller(await createAuthContext(userId));
      const first = await caller.subscriptions.create({ url: feedUrl });
      expect(first.fetchFullContent).toBe(true);

      // User turns it off, unsubscribes, then resubscribes.
      await db
        .update(subscriptions)
        .set({ fetchFullContent: false })
        .where(eq(subscriptions.id, first.id));
      await caller.subscriptions.delete({ id: first.id });

      const second = await caller.subscriptions.create({ url: feedUrl });
      expect(second.id).toBe(first.id);
      expect(second.fetchFullContent).toBe(false);
    });
  });

  describe("Absolute counts on create/delete", () => {
    async function seedFeedWithUnread(url: string, count: number): Promise<string> {
      const fetchTime = new Date("2024-01-01T10:00:00Z");
      const feedId = await createTestFeed({
        url,
        lastFetchedAt: fetchTime,
        lastEntriesUpdatedAt: fetchTime,
      });
      for (let i = 0; i < count; i++) {
        await createTestEntry(feedId, {
          guid: `${url}-${i}`,
          fetchedAt: fetchTime,
          lastSeenAt: fetchTime,
        });
      }
      return feedId;
    }

    it("create returns absolute counts for the new untagged subscription", async () => {
      const userId = await createTestUser();
      await seedFeedWithUnread("https://example.com/counts-a.xml", 3);
      const caller = createCaller(await createAuthContext(userId));

      const result = await caller.subscriptions.create({ url: "https://example.com/counts-a.xml" });

      expect(result.counts?.all.unread).toBe(3);
      expect(result.counts?.uncategorized?.unread).toBe(3);
      expect(result.counts?.subscriptions).toContainEqual({ id: result.id, unread: 3, tagIds: [] });
      expect(result.counts?.tags).toEqual([]);
    });

    it("delete returns absolute counts reflecting the removal (uncategorized)", async () => {
      const userId = await createTestUser();
      await seedFeedWithUnread("https://example.com/counts-b.xml", 3);
      const caller = createCaller(await createAuthContext(userId));
      const sub = await caller.subscriptions.create({ url: "https://example.com/counts-b.xml" });

      const result = await caller.subscriptions.delete({ id: sub.id });

      expect(result.success).toBe(true);
      expect(result.counts?.all.unread).toBe(0);
      expect(result.counts?.uncategorized?.unread).toBe(0);
    });

    it("delete returns the former tag's post-removal absolute count", async () => {
      const userId = await createTestUser();
      await seedFeedWithUnread("https://example.com/counts-c.xml", 2);
      await seedFeedWithUnread("https://example.com/counts-d.xml", 3);
      const caller = createCaller(await createAuthContext(userId));
      const subC = await caller.subscriptions.create({ url: "https://example.com/counts-c.xml" });
      const subD = await caller.subscriptions.create({ url: "https://example.com/counts-d.xml" });

      // Tag both subscriptions so the tag's unread is 2 + 3 = 5.
      const { tag } = await caller.tags.create({ name: "News" });
      await caller.subscriptions.setTags({ id: subC.id, tagIds: [tag.id] });
      await caller.subscriptions.setTags({ id: subD.id, tagIds: [tag.id] });

      // Deleting subC (2 unread) leaves the tag with subD's 3 unread.
      const result = await caller.subscriptions.delete({ id: subC.id });

      expect(result.counts?.tags).toContainEqual({ id: tag.id, unread: 3 });
      expect(result.counts?.uncategorized).toBeUndefined();
      expect(result.counts?.all.unread).toBe(3);
    });
  });

  describe("list with query filter", () => {
    it("filters subscriptions by title query", async () => {
      const userId = await createTestUser();

      // Create multiple feeds
      const feed1Id = await createTestFeed({
        url: "https://example.com/tech.xml",
        title: "Tech Blog",
      });
      const feed2Id = await createTestFeed({
        url: "https://example.com/science.xml",
        title: "Science Daily",
      });
      const feed3Id = await createTestFeed({
        url: "https://example.com/cooking.xml",
        title: "Cooking Tips",
      });

      // Subscribe to all
      await createTestSubscription(userId, feed1Id);
      await createTestSubscription(userId, feed2Id);
      await createTestSubscription(userId, feed3Id);

      const caller = createCaller(await createAuthContext(userId));

      // Search for "Tech"
      const result = await caller.subscriptions.list({ query: "Tech" });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe("Tech Blog");
    });

    it("filters subscriptions with custom titles", async () => {
      const userId = await createTestUser();

      const feedId = await createTestFeed({
        url: "https://example.com/feed.xml",
        title: "Original Title",
      });
      const subscriptionId = await createTestSubscription(userId, feedId);

      // Update to custom title
      await db
        .update(subscriptions)
        .set({ customTitle: "My Custom Feed Name" })
        .where(eq(subscriptions.id, subscriptionId));

      const caller = createCaller(await createAuthContext(userId));

      // Query should match custom title
      const result = await caller.subscriptions.list({ query: "Custom" });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe("My Custom Feed Name");
    });

    it("returns multiple matching subscriptions ranked by relevance", async () => {
      const userId = await createTestUser();

      const feed1Id = await createTestFeed({
        url: "https://example.com/js1.xml",
        title: "JavaScript Weekly",
      });
      const feed2Id = await createTestFeed({
        url: "https://example.com/js2.xml",
        title: "JavaScript Daily News",
      });
      const feed3Id = await createTestFeed({
        url: "https://example.com/py.xml",
        title: "Python Tutorial",
      });

      await createTestSubscription(userId, feed1Id);
      await createTestSubscription(userId, feed2Id);
      await createTestSubscription(userId, feed3Id);

      const caller = createCaller(await createAuthContext(userId));

      const result = await caller.subscriptions.list({ query: "JavaScript" });

      expect(result.items).toHaveLength(2);
      expect(result.items.map((s) => s.title)).toContain("JavaScript Weekly");
      expect(result.items.map((s) => s.title)).toContain("JavaScript Daily News");
    });

    it("only filters user's own subscriptions", async () => {
      const user1Id = await createTestUser({ emailPrefix: "user1" });
      const user2Id = await createTestUser({ emailPrefix: "user2" });

      const feed1Id = await createTestFeed({
        url: "https://example.com/feed1.xml",
        title: "Shared Topic Feed",
      });
      const feed2Id = await createTestFeed({
        url: "https://example.com/feed2.xml",
        title: "Another Topic Feed",
      });

      // User 1 subscribes to feed 1
      await createTestSubscription(user1Id, feed1Id);
      // User 2 subscribes to feed 2
      await createTestSubscription(user2Id, feed2Id);

      // User 1 searches for "Topic"
      const caller1 = createCaller(await createAuthContext(user1Id));
      const result1 = await caller1.subscriptions.list({ query: "Topic" });

      // Should only see their own subscription
      expect(result1.items).toHaveLength(1);
      expect(result1.items[0].title).toBe("Shared Topic Feed");
    });

    it("filters case-insensitively with partial matches", async () => {
      const userId = await createTestUser();

      const feed1Id = await createTestFeed({
        url: "https://example.com/python.xml",
        title: "Python Tutorial Blog",
      });
      const feed2Id = await createTestFeed({
        url: "https://example.com/ruby.xml",
        title: "Ruby Programming Tips",
      });

      await createTestSubscription(userId, feed1Id);
      await createTestSubscription(userId, feed2Id);

      const caller = createCaller(await createAuthContext(userId));

      // Search for partial substring with different casing
      const result = await caller.subscriptions.list({ query: "PROG" });

      expect(result.items).toHaveLength(1);
      expect(result.items[0].title).toBe("Ruby Programming Tips");
    });

    it.each([
      ["%", "100% Real", "100 Real"],
      ["_", "snake_case", "snakeXcase"],
    ])("matches a %s in the query literally", async (_wildcard, literal, lookalike) => {
      const userId = await createTestUser();
      for (const title of [literal, lookalike]) {
        await createTestSubscription(userId, await createTestFeed({ title }));
      }

      const caller = createCaller(await createAuthContext(userId));
      const result = await caller.subscriptions.list({ query: literal });

      expect(result.items.map((s) => s.title)).toEqual([literal]);
    });
  });
});

describe("listAllSubscriptions", () => {
  it("returns every subscription in one call, past the 100-per-page cap", async () => {
    const userId = await createTestUser();

    // More than listSubscriptions' hard cap of 100 so a single unbounded query is
    // observably different from a capped one. Bulk-insert for speed.
    const N = 101;
    const feedRows = Array.from({ length: N }, (_, i) => ({
      id: generateUuidv7(),
      type: "web" as const,
      url: `https://example.com/all-subs/${i}.xml`,
      title: `Feed ${String(i).padStart(3, "0")}`,
      createdAt: new Date(),
      updatedAt: new Date(),
    }));
    await db.insert(feeds).values(feedRows);
    await db.insert(subscriptions).values(
      feedRows.map((f) => ({
        id: generateUuidv7(),
        userId,
        feedId: f.id,
        type: "web" as const,
        subscribedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      }))
    );

    const all = await subscriptionsService.listAllSubscriptions(db, userId);

    expect(all).toHaveLength(N);
    // Ordered alphabetically by title, matching listSubscriptions.
    const titles = all.map((s) => s.title);
    expect(titles).toEqual([...titles].sort());
  });

  it("matches listSubscriptions' rows and shape for a user's subscriptions", async () => {
    const userId = await createTestUser();
    const feedA = await createTestFeed({ url: "https://example.com/a.xml", title: "Alpha" });
    const feedB = await createTestFeed({ url: "https://example.com/b.xml", title: "Beta" });
    await createTestSubscription(userId, feedA);
    await createTestSubscription(userId, feedB);

    const all = await subscriptionsService.listAllSubscriptions(db, userId);
    const paged = await subscriptionsService.listSubscriptions(db, { userId, limit: 100 });

    // Same rows (ids), no pagination cursor semantics to worry about.
    expect(all.map((s) => s.id).sort()).toEqual(paged.subscriptions.map((s) => s.id).sort());
    // Same object shape as the paginated variant (id/title/unreadCount/tags present).
    const alpha = all.find((s) => s.title === "Alpha");
    expect(alpha).toMatchObject({ title: "Alpha", unreadCount: 0, tags: [] });
  });

  it("returns an empty array for a user with no subscriptions", async () => {
    const userId = await createTestUser();
    const all = await subscriptionsService.listAllSubscriptions(db, userId);
    expect(all).toEqual([]);
  });
});

describe("subscriptions.export", () => {
  afterAll(async () => {
    await db.delete(users);
    await db.delete(feeds);
  });

  it("exports active subscriptions with resolved titles and tag folders (#1516)", async () => {
    const userId = await createTestUser();
    const caller = createCaller(await createAuthContext(userId));

    const feedA = await createTestFeed({
      url: `https://example.com/export-${userId}/a.xml`,
      title: "Feed A",
      siteUrl: "https://example.com/a",
    });
    const feedB = await createTestFeed({ title: "Feed B" });
    const feedGone = await createTestFeed({
      url: `https://example.com/export-${userId}/gone.xml`,
      title: "Gone",
    });
    const subA = await createTestSubscription(userId, feedA);
    const subB = await createTestSubscription(userId, feedB, { customTitle: "My B" });
    await createTestSubscription(userId, feedGone, { unsubscribedAt: new Date() });

    await createTestTag(userId, { name: "Tech", subscriptionIds: [subA, subB] });
    await createTestTag(userId, { name: "News", subscriptionIds: [subA] });

    const result = await caller.subscriptions.export();

    expect(result.feedCount).toBe(2);
    expect(result.opml).toContain('text="Feed A"');
    expect(result.opml).toContain('htmlUrl="https://example.com/a"');
    expect(result.opml).toContain('text="My B"');
    expect(result.opml).toContain('text="Tech"');
    expect(result.opml).toContain('text="News"');
    expect(result.opml).not.toContain("gone.xml");
    // Feed A sits in two tag folders, so it appears once at the top level plus
    // once per folder; a wrong GROUP BY would fan the join out further.
    expect(result.opml.split(`xmlUrl="https://example.com/export-${userId}/a.xml"`)).toHaveLength(
      4
    );
  });

  it("leaves out feed and site URLs that aren't http(s)", async () => {
    const userId = await createTestUser();
    // Stored before subscribing checked schemes (feed URLs), or before a
    // constraint refused them (site URLs).
    const badFeed = await createTestFeed({ url: `javascript:alert("${userId}")`, title: "Bad" });
    const badSite = await createTestFeed({
      url: `https://example.com/export-${userId}/site.xml`,
      title: "Bad site",
    });
    await createTestSubscription(userId, badFeed);
    await createTestSubscription(userId, badSite);

    await withoutLinkConstraints(async (tx) => {
      await tx.update(feeds).set({ siteUrl: "javascript:alert(2)" }).where(eq(feeds.id, badSite));

      const result = await subscriptionsService.exportSubscriptionsOpml(tx, userId);

      expect(result.feedCount).toBe(1);
      expect(result.opml).not.toContain("javascript:");
      expect(result.opml).toContain(`xmlUrl="https://example.com/export-${userId}/site.xml"`);
    });
  });

  it("returns an empty OPML document for a user with no subscriptions", async () => {
    const userId = await createTestUser();
    const caller = createCaller(await createAuthContext(userId));

    const result = await caller.subscriptions.export();

    expect(result.feedCount).toBe(0);
    expect(result.opml).not.toContain("<outline");
  });
});
