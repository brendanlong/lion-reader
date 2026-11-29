/**
 * Unit tests for Google Reader wire-format helpers.
 */

import { describe, it, expect } from "vitest";
import {
  formatEntryAsItem,
  formatSubscription,
  formatUnreadCounts,
} from "../../src/server/google-reader/format";
import { stateStreamId } from "../../src/server/google-reader/streams";
import type { EntryFull } from "../../src/server/services/entry-reads";

// Feed stream serials, as Postgres hands them back (int8 → decimal string).
const SUB_A = "42";
const SAVED_FEED = "1007";

// Distinct, fixed newest-item times so timestamp assertions are deterministic.
const NEWEST_A = new Date("2026-03-01T12:00:00.000Z");
const NEWEST_SAVED = new Date("2026-04-15T08:30:00.000Z"); // later than NEWEST_A

describe("formatUnreadCounts", () => {
  it("emits a line per subscription with unread items, and the All count as the total", () => {
    // The lines sum to 5, but one article is in both feeds' lines (a feed and
    // a collection holding it), so All — the reading-list total — is 4.
    const result = formatUnreadCounts(
      [
        { streamId: SUB_A, unreadCount: 3 },
        { streamId: SAVED_FEED, unreadCount: 2 },
      ],
      new Map([
        [SUB_A, NEWEST_A],
        [SAVED_FEED, NEWEST_SAVED],
      ]),
      4
    );

    const byId = new Map(result.unreadcounts.map((c) => [c.id, c.count]));
    expect(byId.get(`feed/${SUB_A}`)).toBe(3);
    expect(byId.get(`feed/${SAVED_FEED}`)).toBe(2);
    expect(byId.get(stateStreamId("reading-list"))).toBe(4);
  });

  it("omits subscriptions with zero unread and the total when nothing is unread", () => {
    const result = formatUnreadCounts([{ streamId: SUB_A, unreadCount: 0 }], new Map(), 0);
    expect(result.unreadcounts).toEqual([]);
  });

  it("reports the total with a current timestamp when no feed line has unread items", () => {
    // Starred articles of unsubscribed feeds count toward All but no feed line.
    const before = Date.now();
    const result = formatUnreadCounts([], new Map(), 2);
    const [total] = result.unreadcounts;
    expect(total.id).toBe(stateStreamId("reading-list"));
    expect(total.count).toBe(2);
    expect(Number(total.newestItemTimestampUsec)).toBeGreaterThanOrEqual(before * 1000);
  });

  it("reports each feed's newest visible item time, and the max across feeds for the total", () => {
    const result = formatUnreadCounts(
      [
        { streamId: SUB_A, unreadCount: 3 },
        { streamId: SAVED_FEED, unreadCount: 2 },
      ],
      new Map([
        [SUB_A, NEWEST_A],
        [SAVED_FEED, NEWEST_SAVED],
      ]),
      5
    );

    const usecById = new Map(result.unreadcounts.map((c) => [c.id, c.newestItemTimestampUsec]));
    // microseconds = ms * 1000, exact (not "now"). Regression: the synthetic
    // saved feed once derived this from an epoch `subscribedAt`, emitting a
    // literal "0" that made clients treat it as never-updated.
    expect(usecById.get(`feed/${SUB_A}`)).toBe((NEWEST_A.getTime() * 1000).toString());
    expect(usecById.get(`feed/${SAVED_FEED}`)).toBe((NEWEST_SAVED.getTime() * 1000).toString());
    // reading-list total carries the newest across all feeds.
    expect(usecById.get(stateStreamId("reading-list"))).toBe(
      (NEWEST_SAVED.getTime() * 1000).toString()
    );
  });

  it("falls back to a current, non-zero timestamp when a feed is missing from the map", () => {
    // Should-not-happen (a feed with unread items always has a visible entry), but
    // the fallback must never reintroduce the "0" bug.
    const before = Date.now();
    const result = formatUnreadCounts([{ streamId: SUB_A, unreadCount: 1 }], new Map(), 1);
    const after = Date.now();

    const line = result.unreadcounts.find((c) => c.id === `feed/${SUB_A}`);
    expect(line).toBeDefined();
    const ms = Number(line!.newestItemTimestampUsec) / 1000;
    expect(ms).toBeGreaterThanOrEqual(before);
    expect(ms).toBeLessThanOrEqual(after);
  });
});

function makeFullEntry(overrides: Partial<EntryFull> = {}): EntryFull {
  return {
    id: "01912345-0000-7000-8000-000000000001",
    subscriptionId: "01912345-0000-7000-8000-000000000003",
    subscriptionIds: [],
    tagLists: { tagIds: [], uncategorized: false },
    type: "web",
    url: "https://example.com/article",
    title: "An Article",
    author: null,
    contentOriginal: "<p>original teaser</p>",
    contentCleaned: "<p>cleaned teaser</p>",
    fullContent: null,
    summary: "summary",
    publishedAt: null,
    fetchedAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z"),
    entryUpdatedAt: new Date("2026-01-02T00:00:00Z"),
    read: false,
    starred: false,
    readChangedAt: null,
    starredChangedAt: new Date(0),
    score: null,
    positions: {},
    feedTitle: null,
    feedUrl: null,
    siteName: null,
    unsubscribeUrl: null,
    ...overrides,
  };
}

// Issue #1787: clients got the feed teaser when the full article was fetched.
describe("formatEntryAsItem content", () => {
  it.each([
    ["the fetched full article", { fullContent: "<p>full</p>" }, "<p>full</p>"],
    ["the cleaned feed content", {}, "<p>cleaned teaser</p>"],
    ["the original feed content", { contentCleaned: null }, "<p>original teaser</p>"],
    // The summary is plain text, so text that looks like markup must stay text.
    [
      "the summary, escaped",
      { contentCleaned: null, contentOriginal: null, summary: "<img src=x onerror=alert(1)> & co" },
      "&lt;img src=x onerror=alert(1)&gt; &amp; co",
    ],
  ])("serves %s when it is the best available", (_label, overrides, expected) => {
    expect(
      formatEntryAsItem(makeFullEntry(overrides), { itemId: BigInt(42), originStreamId: BigInt(7) })
        .summary.content
    ).toBe(expected);
  });
});

// Feeds choose these URLs, and clients render them as links outside our CSP.
describe("links are only http(s)", () => {
  const ids = { itemId: BigInt(42), originStreamId: BigInt(7) };

  it("drops a javascript: entry link and keeps an https one", () => {
    const bad = formatEntryAsItem(makeFullEntry({ url: "javascript:alert(1)" }), ids);
    expect(bad.canonical).toEqual([]);
    expect(bad.alternate).toEqual([]);
    expect(bad.origin.htmlUrl).toBe("");

    const fallback = formatEntryAsItem(makeFullEntry({ feedUrl: "javascript:alert(1)" }), ids);
    expect(fallback.origin.htmlUrl).toBe("https://example.com/article");

    const good = formatEntryAsItem(makeFullEntry(), ids);
    expect(good.canonical).toEqual([{ href: "https://example.com/article" }]);
    expect(good.origin.htmlUrl).toBe("https://example.com/article");
  });

  it("falls back from a javascript: site URL to the feed URL", () => {
    const sub = {
      id: "01912345-0000-7000-8000-000000000003",
      greaderStreamId: BigInt(7),
      type: "web" as const,
      url: "https://example.com/feed.xml",
      title: "Feed",
      originalTitle: "Feed",
      description: null,
      siteUrl: "javascript:alert(1)",
      subscribedAt: new Date(0),
      unreadCount: 0,
      unreadCountAsOf: "1970-01-01T00:00:00.000000Z",
      tags: [],
      fetchFullContent: false,
    };
    const formatted = formatSubscription(sub);
    expect(formatted.htmlUrl).toBe("https://example.com/feed.xml");
    // Stored before createSubscription checked schemes (OPML import).
    expect(formatSubscription({ ...sub, url: "javascript:alert(1)" }).url).toBe("");
  });
});
