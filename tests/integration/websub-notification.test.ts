/**
 * Integration tests for WebSub content-notification ingest.
 *
 * `ingestWebsubNotification` is the path a hub push takes into the entry
 * pipeline. It never throws — it reports an outcome the callback route turns
 * into a status code — which makes wrong behaviour easy to miss; these tests pin
 * the parts that reach subscribers.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import {
  entries,
  entrySightings,
  feeds,
  jobs,
  subscriptions,
  userEntries,
  users,
  websubHubStats,
} from "../../src/server/db/schema";
import { ingestWebsubNotification } from "../../src/server/feed/websub-notification";
import { createSubscription } from "../../src/server/services/subscribe";
import {
  claimFullContentJob,
  getJobPayload,
  MAX_PENDING_FULL_CONTENT_ENTRIES,
  MAX_RUNNING_FULL_CONTENT_JOBS,
  DEFAULT_JOB_TIMEOUT_MS,
  ensureFeedJob,
} from "../../src/server/jobs/queue";
import { RATE_LIMIT_CONFIGS } from "../../src/server/rate-limit";
import { MIN_FETCH_INTERVAL_SECONDS } from "../../src/server/feed/scheduling";
import {
  handleFetchFullContent,
  MAX_ATTEMPTS,
} from "../../src/server/jobs/handlers/fetch-full-content";
import { MAX_FULL_CONTENT_ENTRIES_PER_BATCH } from "../../src/server/services/full-content";
import {
  createTestEntry,
  createTestFeed,
  createTestMembership,
  createTestSubscription,
  createTestUser,
} from "./helpers";

const HUB_URL = "https://hub.example.com/";

/** A one-item RSS document, the shape a hub pushes for a single post. */
function pushBody(
  guid: string,
  title: string,
  pubDate: Date,
  link = `https://example.com/${guid}`
): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Test Feed</title>
    <link>https://example.com</link>
    <item>
      <title>${title}</title>
      <link>${link}</link>
      <guid isPermaLink="false">${guid}</guid>
      <pubDate>${pubDate.toUTCString()}</pubDate>
      <description>Body of ${title}</description>
    </item>
  </channel>
</rss>`;
}

/** A push carrying `count` new posts, each linking to the loopback origin. */
function multiPushBody(prefix: string, count: number, pubDate: Date): string {
  const items = Array.from(
    { length: count },
    (_, i) => `    <item>
      <title>Post ${i}</title>
      <link>${articleBaseUrl}/post/${prefix}-${i}</link>
      <guid isPermaLink="false">${prefix}-${i}</guid>
      <pubDate>${pubDate.toUTCString()}</pubDate>
      <description>Summary ${i}</description>
    </item>`
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Test Feed</title>
    <link>https://example.com</link>
${items}
  </channel>
</rss>`;
}

async function queuedFullContentJobs() {
  return db.select().from(jobs).where(eq(jobs.type, "fetch_full_content"));
}

async function seedPushFeed(
  emailPrefix: string,
  lastPoll: Date,
  subscriptionOverrides: Partial<typeof subscriptions.$inferInsert> = {}
) {
  const feedId = await createTestFeed({
    url: `https://example.com/${emailPrefix}.xml`,
    hubUrl: HUB_URL,
    websubActive: true,
    lastFetchedAt: lastPoll,
    lastEntriesUpdatedAt: lastPoll,
  });
  const userId = await createTestUser({ emailPrefix });
  const subscriptionId = await createTestSubscription(userId, feedId, subscriptionOverrides);
  const [feed] = await db.select().from(feeds).where(eq(feeds.id, feedId));
  return { feed, userId, subscriptionId };
}

async function getUserEntry(userId: string) {
  const [row] = await db
    .select({ read: userEntries.read, guid: entries.guid })
    .from(userEntries)
    .innerJoin(entries, eq(entries.id, userEntries.entryId))
    .where(eq(userEntries.userId, userId));
  return row;
}

async function getHubStats() {
  const [row] = await db.select().from(websubHubStats).where(eq(websubHubStats.hubUrl, HUB_URL));
  return row;
}

/** The article page a pushed entry links to, served by the loopback origin. */
const ARTICLE_HTML = `<!DOCTYPE html>
<html><head><title>The Whole Story</title></head>
<body>
  <nav>Home | About</nav>
  <article>
    <h1>The Whole Story</h1>
    ${Array.from(
      { length: 6 },
      (_, i) =>
        `<p>Paragraph ${i + 1} of the complete article, which the feed only summarized. It carries enough prose that extraction treats it as the real content of the page.</p>`
    ).join("\n    ")}
  </article>
  <footer>Copyright</footer>
</body></html>`;

let articleServer: Server;
let articleBaseUrl: string;
/** Paths the loopback origin was asked for, in order. */
let articleRequests: string[];

beforeAll(async () => {
  articleServer = createServer((req, res) => {
    articleRequests.push(req.url ?? "/");
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(ARTICLE_HTML);
  });
  await new Promise<void>((resolve) => articleServer.listen(0, "127.0.0.1", resolve));
  articleBaseUrl = `http://127.0.0.1:${(articleServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => articleServer.close(() => resolve()));
});

describe("ingestWebsubNotification", () => {
  async function cleanup(): Promise<void> {
    await db.delete(jobs);
    await db.delete(userEntries);
    await db.delete(entries);
    await db.delete(subscriptions);
    await db.delete(websubHubStats);
    await db.delete(feeds);
    await db.delete(users);
  }

  beforeEach(async () => {
    await cleanup();
    articleRequests = [];
  });
  afterAll(cleanup);

  it("delivers a genuinely new pushed article unread and credits the hub", async () => {
    const now = Date.now();
    const { feed, userId, subscriptionId } = await seedPushFeed(
      "pushfresh",
      new Date(now - 60 * 60 * 1000)
    );

    const outcome = await ingestWebsubNotification(
      feed,
      pushBody("fresh-1", "Today&apos;s post", new Date(now - 60 * 1000))
    );
    expect(outcome).toBe("processed");

    const row = await getUserEntry(userId);
    expect(row.guid).toBe("fresh-1");
    expect(row.read).toBe(false);

    const [subscription] = await db
      .select({ unreadCount: subscriptions.unreadCount })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId));
    expect(subscription.unreadCount).toBe(1);

    expect((await getHubStats()).articlesAnnouncedByHub).toBe(1);
  });

  it("delivers an archive replay read, and doesn't credit the hub for it (#1500)", async () => {
    // The #1500 vector: a bulk edit of the publisher's archive fires the hub once
    // per touched post, each carrying an article we've never seen, dated years
    // ago. A push doesn't advance last_fetched_at, so it stays the last real
    // poll — which is exactly the "were we watching?" reference the guard needs.
    // The subscriber subscribed for real, so the populate's grant of the
    // listing is what puts them past their first grant (#2036).
    const lastPoll = new Date(Date.now() - 60 * 60 * 1000);
    const feedUrl = "https://example.com/pusharchive.xml";
    const feedId = await createTestFeed({
      url: feedUrl,
      hubUrl: HUB_URL,
      websubActive: true,
      lastFetchedAt: lastPoll,
      lastEntriesUpdatedAt: lastPoll,
    });
    await createTestEntry(feedId, { guid: "listed-1", fetchedAt: lastPoll });
    const userId = await createTestUser({ emailPrefix: "pusharchive" });
    const {
      subscription: { id: subscriptionId },
    } = await createSubscription(db, userId, { url: feedUrl });
    const [feed] = await db.select().from(feeds).where(eq(feeds.id, feedId));

    const outcome = await ingestWebsubNotification(
      feed,
      pushBody("archive-1", "Ukraine Post #5", new Date("2022-03-01T00:00:00Z"))
    );
    expect(outcome).toBe("processed");

    const rows = await db
      .select({ guid: entries.guid, read: userEntries.read })
      .from(userEntries)
      .innerJoin(entries, eq(entries.id, userEntries.entryId))
      .where(eq(userEntries.userId, userId));
    expect(Object.fromEntries(rows.map((r) => [r.guid, r.read]))).toEqual({
      "listed-1": false,
      "archive-1": true,
    });

    const [subscription] = await db
      .select({ unreadCount: subscriptions.unreadCount })
      .from(subscriptions)
      .where(eq(subscriptions.id, subscriptionId));
    expect(subscription.unreadCount).toBe(1);

    // The tally is about how new articles first reach us; an archive replay
    // isn't one, so the hub gets no credit for it.
    expect(await getHubStats()).toBeUndefined();
  });

  it("leaves the poll state alone, and stamps the entry pushed rather than seen", async () => {
    // pushed_at keeps it current for new subscribers until the next poll, which
    // alone stamps last_seen_at; current subscribers get it now.
    const lastPoll = new Date(Date.now() - 60 * 60 * 1000);
    const { feed, userId } = await seedPushFeed("pushmeta", lastPoll);
    await db.update(feeds).set({ bodyHash: "hash-of-the-last-poll" }).where(eq(feeds.id, feed.id));

    await ingestWebsubNotification(feed, pushBody("fresh-1", "New", new Date()));

    const [after] = await db.select().from(feeds).where(eq(feeds.id, feed.id));
    expect(after.lastFetchedAt?.toISOString()).toBe(lastPoll.toISOString());
    expect(after.lastEntriesUpdatedAt?.toISOString()).toBe(lastPoll.toISOString());
    expect(after.bodyHash).toBe("hash-of-the-last-poll");

    const [sighting] = await db
      .select()
      .from(entrySightings)
      .where(eq(entrySightings.feedId, feed.id));
    expect(sighting.lastSeenAt).toBeNull();
    expect(sighting.pushedAt!.getTime()).toBeGreaterThan(lastPoll.getTime());
    expect(await getUserEntry(userId)).toBeDefined();
  });

  it("fetches full content for a pushed entry on a full-content subscription, off the request", async () => {
    // A poll fetches full content only for entries that are new to *it*, and a
    // pushed entry isn't by the time the backup poll comes round, so the push has
    // to arrange it — without making the hub's callback wait on the article.
    const now = Date.now();
    const { feed, userId } = await seedPushFeed("pushfull", new Date(now - 60 * 60 * 1000), {
      fetchFullContent: true,
    });

    const outcome = await ingestWebsubNotification(
      feed,
      pushBody("full-1", "Summary only", new Date(now - 60 * 1000), `${articleBaseUrl}/post/full-1`)
    );
    expect(outcome).toBe("processed");

    // The push itself never touched the article: it queued a job for it.
    expect(articleRequests).toEqual([]);
    const [pushed] = await db.select().from(entries).where(eq(entries.ownerFeedId, feed.id));
    expect(pushed.fullContentFetchedAt).toBeNull();

    // Run the queued job the way the worker does.
    const job = await claimFullContentJob();
    expect(job).not.toBeNull();
    const payload = getJobPayload(job!, "fetch_full_content");
    expect(payload).toEqual({ feedId: feed.id, entryIds: [pushed.id] });
    const result = await handleFetchFullContent(payload, job!.consecutiveFailures);
    expect(result.success).toBe(true);
    expect(result.metadata).toMatchObject({ fullContentFetched: 1, fullContentFailed: 0 });

    expect(articleRequests).toEqual(["/post/full-1"]);
    const [entry] = await db.select().from(entries).where(eq(entries.id, pushed.id));
    expect(entry.fullContentError).toBeNull();
    expect(entry.fullContentFetchedAt).not.toBeNull();
    expect(entry.fullContentCleaned).toContain("Paragraph 6 of the complete article");
    expect(entry.fullContentCleaned).not.toContain("Copyright");
    // The entry reached the subscriber as usual.
    expect((await getUserEntry(userId)).guid).toBe("full-1");
  });

  it("coalesces pushes into the feed's one pending job until it's claimed", async () => {
    const now = Date.now();
    const { feed } = await seedPushFeed("pushcoalesce", new Date(now - 60 * 60 * 1000), {
      fetchFullContent: true,
    });
    const push = (guid: string) =>
      ingestWebsubNotification(
        feed,
        pushBody(guid, guid, new Date(now - 60 * 1000), `${articleBaseUrl}/post/${guid}`)
      );

    await push("co-1");
    await push("co-2");
    const [pending] = await queuedFullContentJobs();
    expect(await queuedFullContentJobs()).toHaveLength(1);
    expect(getJobPayload(pending, "fetch_full_content").entryIds).toHaveLength(2);

    // Once claimed, the job no longer takes new entries: the next push starts a
    // new pending job instead of changing work that's already running.
    const claimed = await claimFullContentJob();
    expect(getJobPayload(claimed!, "fetch_full_content").pending).toBeUndefined();
    await push("co-3");
    const all = await queuedFullContentJobs();
    expect(all).toHaveLength(2);
    const next = all.find((j) => j.id !== claimed!.id)!;
    expect(getJobPayload(next, "fetch_full_content")).toMatchObject({ pending: true });
    expect(getJobPayload(next, "fetch_full_content").entryIds).toHaveLength(1);
  });

  it("bounds how many entries a feed's pending job holds", async () => {
    const now = Date.now();
    const { feed } = await seedPushFeed("pushflood", new Date(now - 60 * 60 * 1000), {
      fetchFullContent: true,
    });

    await ingestWebsubNotification(
      feed,
      multiPushBody("flood", MAX_PENDING_FULL_CONTENT_ENTRIES + 5, new Date(now - 60 * 1000))
    );

    const [pending] = await queuedFullContentJobs();
    expect(getJobPayload(pending, "fetch_full_content").entryIds).toHaveLength(
      MAX_PENDING_FULL_CONTENT_ENTRIES
    );
  });

  it("runs a batch, re-queues the rest behind other feeds, and a rerun skips finished entries", async () => {
    const now = Date.now();
    const busy = await seedPushFeed("pushbusy", new Date(now - 60 * 60 * 1000), {
      fetchFullContent: true,
    });
    const quiet = await seedPushFeed("pushquiet", new Date(now - 60 * 60 * 1000), {
      fetchFullContent: true,
    });

    await ingestWebsubNotification(
      busy.feed,
      multiPushBody("busy", MAX_FULL_CONTENT_ENTRIES_PER_BATCH + 2, new Date(now - 60 * 1000))
    );
    await ingestWebsubNotification(
      quiet.feed,
      pushBody("quiet-1", "Quiet", new Date(now - 60 * 1000), `${articleBaseUrl}/post/quiet-1`)
    );

    const first = await claimFullContentJob();
    const firstPayload = getJobPayload(first!, "fetch_full_content");
    expect(firstPayload.feedId).toBe(busy.feed.id);
    const result = await handleFetchFullContent(firstPayload, 0);
    expect(result.metadata).toMatchObject({
      fullContentFetched: MAX_FULL_CONTENT_ENTRIES_PER_BATCH,
      requeuedEntries: 2,
    });
    expect(articleRequests).toHaveLength(MAX_FULL_CONTENT_ENTRIES_PER_BATCH);

    // The busy feed's remainder waits behind the quiet feed's job.
    const second = await claimFullContentJob();
    expect(getJobPayload(second!, "fetch_full_content").feedId).toBe(quiet.feed.id);

    // A rerun of the first job (say it threw after its fetches) fetches nothing
    // again, and its re-queue merges into the pending remainder.
    expect((await handleFetchFullContent(firstPayload, 1)).metadata).toMatchObject({
      fullContentFetched: 0,
      fullContentFailed: 0,
    });
    expect(articleRequests).toHaveLength(MAX_FULL_CONTENT_ENTRIES_PER_BATCH);
    const remainder = (await queuedFullContentJobs()).filter(
      (j) => getJobPayload(j, "fetch_full_content").pending
    );
    expect(remainder).toHaveLength(1);
    expect(getJobPayload(remainder[0], "fetch_full_content").entryIds).toHaveLength(2);
  });

  it("stops absorbing pushes once any release's worker claims the job", async () => {
    // A previous-release worker claims with the generic claim, which neither
    // clears `pending` nor knows about it, and finishJob leaves the payload
    // alone. The job must still leave the pending index, or later pushes would
    // append to a job that never runs again.
    const now = Date.now();
    const { feed } = await seedPushFeed("pusholdclaim", new Date(now - 60 * 60 * 1000), {
      fetchFullContent: true,
    });
    const push = (guid: string) =>
      ingestWebsubNotification(
        feed,
        pushBody(guid, guid, new Date(now - 60 * 1000), `${articleBaseUrl}/post/${guid}`)
      );
    const idsOf = (job: typeof jobs.$inferSelect) =>
      getJobPayload(job, "fetch_full_content").entryIds;

    await push("old-1");
    const [first] = await queuedFullContentJobs();

    // Old-style claim: running, marker still set.
    await db.update(jobs).set({ runningSince: new Date() }).where(eq(jobs.id, first.id));
    await push("old-2");
    let all = await queuedFullContentJobs();
    expect(all).toHaveLength(2);
    const second = all.find((j) => j.id !== first.id)!;
    expect(idsOf(second)).toHaveLength(1);

    // Old-style finish: parked with the marker still set.
    await db
      .update(jobs)
      .set({
        runningSince: null,
        lastRunAt: new Date(),
        nextRunAt: new Date(now + 365 * 24 * 60 * 60 * 1000),
      })
      .where(eq(jobs.id, first.id));
    expect(getJobPayload(first, "fetch_full_content").pending).toBe(true);
    await push("old-3");
    all = await queuedFullContentJobs();
    expect(all).toHaveLength(2);
    expect(idsOf(all.find((j) => j.id === first.id)!)).toHaveLength(1);
    expect(idsOf(all.find((j) => j.id === second.id)!)).toHaveLength(2);
  });

  it("re-queues a job's remainder ahead of entries pushed since", async () => {
    // The remainder is older, so it's what should survive the pending bound.
    const now = Date.now();
    const { feed } = await seedPushFeed("pushorder", new Date(now - 60 * 60 * 1000), {
      fetchFullContent: true,
    });
    await ingestWebsubNotification(
      feed,
      multiPushBody("order", MAX_FULL_CONTENT_ENTRIES_PER_BATCH + 2, new Date(now - 60 * 1000))
    );
    const claimed = await claimFullContentJob();
    const claimedIds = getJobPayload(claimed!, "fetch_full_content").entryIds;

    await ingestWebsubNotification(
      feed,
      pushBody("order-late", "Late", new Date(now - 30 * 1000), `${articleBaseUrl}/post/order-late`)
    );
    await handleFetchFullContent(getJobPayload(claimed!, "fetch_full_content"), 0);

    const pending = (await queuedFullContentJobs()).find(
      (j) => getJobPayload(j, "fetch_full_content").pending
    )!;
    const pendingIds = getJobPayload(pending, "fetch_full_content").entryIds;
    expect(pendingIds).toHaveLength(3);
    expect(pendingIds.slice(0, 2)).toEqual(claimedIds.slice(MAX_FULL_CONTENT_ENTRIES_PER_BATCH));
  });

  describe("attempt cap", () => {
    // An invalid feed id makes the first query throw, standing in for the
    // infrastructure failures that are the only way this job throws.
    const broken = { feedId: "not-a-uuid", entryIds: ["also-not-a-uuid"] };

    it("still runs on the last attempt", async () => {
      const now = Date.now();
      const { feed } = await seedPushFeed("pushthird", new Date(now - 60 * 60 * 1000), {
        fetchFullContent: true,
      });
      await ingestWebsubNotification(
        feed,
        pushBody("third-1", "Post", new Date(now - 60 * 1000), `${articleBaseUrl}/post/third-1`)
      );
      const [queued] = await queuedFullContentJobs();

      const result = await handleFetchFullContent(
        getJobPayload(queued, "fetch_full_content"),
        MAX_ATTEMPTS - 1
      );
      expect(result.success).toBe(true);
      expect(articleRequests).toEqual(["/post/third-1"]);
    });

    it("rethrows for the worker to retry before the last attempt", async () => {
      await expect(handleFetchFullContent(broken, MAX_ATTEMPTS - 2)).rejects.toThrow();
    });

    it("gives up without throwing when the last attempt fails", async () => {
      const result = await handleFetchFullContent(broken, MAX_ATTEMPTS - 1);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/^Giving up/);
    });
  });

  it("caps how many full-content jobs run at once, not counting timed-out ones", async () => {
    const now = Date.now();
    for (let i = 0; i <= MAX_RUNNING_FULL_CONTENT_JOBS; i++) {
      const { feed } = await seedPushFeed(`pushcap${i}`, new Date(now - 60 * 60 * 1000), {
        fetchFullContent: true,
      });
      await ingestWebsubNotification(
        feed,
        pushBody(
          `cap-${i}`,
          `Post ${i}`,
          new Date(now - 60 * 1000),
          `${articleBaseUrl}/post/cap-${i}`
        )
      );
    }
    expect(await queuedFullContentJobs()).toHaveLength(MAX_RUNNING_FULL_CONTENT_JOBS + 1);

    const running: string[] = [];
    for (let i = 0; i < MAX_RUNNING_FULL_CONTENT_JOBS; i++) {
      const job = await claimFullContentJob();
      expect(job).not.toBeNull();
      running.push(job!.id);
    }
    // One is still due, but the running ones hold every allowed slot.
    expect(await claimFullContentJob()).toBeNull();

    // A job past the timeout has freed its worker slot, so it no longer counts.
    await db
      .update(jobs)
      .set({ runningSince: new Date(now - DEFAULT_JOB_TIMEOUT_MS - 1000) })
      .where(eq(jobs.id, running[0]));
    expect(await claimFullContentJob()).not.toBeNull();
  });

  it("queues no full-content work when no subscriber wants it", async () => {
    const now = Date.now();
    const { feed } = await seedPushFeed("pushnofull", new Date(now - 60 * 60 * 1000));

    await ingestWebsubNotification(
      feed,
      pushBody(
        "plain-1",
        "Summary only",
        new Date(now - 60 * 1000),
        `${articleBaseUrl}/post/plain-1`
      )
    );

    expect(await queuedFullContentJobs()).toEqual([]);
    expect(articleRequests).toEqual([]);
  });

  it("queues no full-content work for an archive replay", async () => {
    // Same rule as the poll path: re-announced history isn't news to a
    // subscriber who already has the feed, and mustn't spend the full-content
    // budget.
    const { feed, userId, subscriptionId } = await seedPushFeed(
      "pushfullarchive",
      new Date(Date.now() - 60 * 60 * 1000),
      { fetchFullContent: true }
    );
    const heldId = await createTestEntry(feed.id, { guid: "held-1", lastSeenAt: null });
    await createTestMembership(subscriptionId, userId, heldId, { read: true });

    await ingestWebsubNotification(
      feed,
      pushBody(
        "archive-full-1",
        "Old post",
        new Date("2022-03-01T00:00:00Z"),
        `${articleBaseUrl}/post/archive-full-1`
      )
    );

    expect(await queuedFullContentJobs()).toEqual([]);
  });

  it("queues full content for an archive entry in a subscription's first grant (#2062)", async () => {
    // It reaches that subscriber unread, as news.
    const { feed } = await seedPushFeed("pushfullfirst", new Date(Date.now() - 60 * 60 * 1000), {
      fetchFullContent: true,
    });

    await ingestWebsubNotification(
      feed,
      pushBody(
        "archive-first-1",
        "Old post",
        new Date("2022-03-01T00:00:00Z"),
        `${articleBaseUrl}/post/archive-first-1`
      )
    );

    const [archive] = await db.select().from(entries).where(eq(entries.ownerFeedId, feed.id));
    const queued = await queuedFullContentJobs();
    expect(queued.map((job) => getJobPayload(job, "fetch_full_content").entryIds)).toEqual([
      [archive.id],
    ]);
  });

  it("reports an unparseable push body instead of throwing", async () => {
    const { feed, userId } = await seedPushFeed("pushgarbage", new Date(Date.now() - 60 * 1000));

    // Final, not retryable: redelivering the same bytes would fail identically,
    // so the route acks the hub rather than asking for a retry.
    await expect(ingestWebsubNotification(feed, "not a feed at all")).resolves.toBe("unparseable");

    expect(await db.select().from(entries).where(eq(entries.ownerFeedId, feed.id))).toHaveLength(0);
    expect(await getUserEntry(userId)).toBeUndefined();
  });

  describe("push budget (#2254)", () => {
    beforeAll(() => {
      if (!process.env.REDIS_URL) {
        throw new Error("REDIS_URL must be set: without Redis the limiter fails open");
      }
    });

    /** Seeds a feed and spends its whole push budget on new entries. */
    async function exhaustBudget(emailPrefix: string, lastPoll: Date) {
      const { feed } = await seedPushFeed(emailPrefix, lastPoll);
      await ensureFeedJob(db, feed.id, new Date(Date.now() + 24 * 60 * 60 * 1000));
      const { capacity } = RATE_LIMIT_CONFIGS.websubPush;
      const flood = multiPushBody("flood", capacity, new Date());
      await expect(ingestWebsubNotification(feed, flood)).resolves.toBe("processed");
      return { feed, flood };
    }

    async function feedJob(feedId: string) {
      const [job] = await db.select().from(jobs).where(eq(jobs.type, "fetch_feed"));
      expect(getJobPayload(job, "fetch_feed").feedId).toBe(feedId);
      return job;
    }

    it("drops a push that would write past the budget and polls once the minimum interval allows", async () => {
      const lastPoll = new Date(Date.now() - 60 * 1000);
      const { feed, flood } = await exhaustBudget("pushflood", lastPoll);

      // Entries we already have unchanged cost nothing, so a hub re-pushing its
      // whole feed isn't limited.
      await expect(ingestWebsubNotification(feed, flood)).resolves.toBe("processed");

      // A changed entry is a write like a new one, so it's charged too; dropped,
      // but acknowledged, since a redelivery would be dropped as well.
      await expect(
        ingestWebsubNotification(feed, pushBody("flood-0", "Rewritten", new Date()))
      ).resolves.toBe("rate_limited");
      const [entry] = await db.select().from(entries).where(eq(entries.guid, "flood-0"));
      expect(entry.title).toBe("Post 0");
      expect((await getHubStats()).articlesRateLimited).toBe(1);

      // The poll that picks it up waits out the minimum interval since the last
      // one, rather than running now or waiting for the backup poll.
      expect((await feedJob(feed.id)).nextRunAt?.getTime()).toBe(
        lastPoll.getTime() + MIN_FETCH_INTERVAL_SECONDS * 1000
      );
    });

    it("leaves a failing feed's backoff alone", async () => {
      const { feed } = await exhaustBudget("pushfailing", new Date(Date.now() - 60 * 1000));
      const backoff = new Date(Date.now() + 6 * 60 * 60 * 1000);
      await db.update(jobs).set({ nextRunAt: backoff }).where(eq(jobs.type, "fetch_feed"));
      const [failing] = await db
        .update(feeds)
        .set({ consecutiveFailures: 1 })
        .where(eq(feeds.id, feed.id))
        .returning();

      await expect(
        ingestWebsubNotification(failing, pushBody("late", "Late", new Date()))
      ).resolves.toBe("rate_limited");

      expect((await feedJob(feed.id)).nextRunAt?.getTime()).toBe(backoff.getTime());
    });
  });
});
