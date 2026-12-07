/**
 * E2E tests for the public demo (issue #1524).
 *
 * The demo renders the app's own reader tree over an in-memory store, served
 * as statically-prerendered pages. These tests pin what that has to deliver:
 *
 * - the prerendered HTML already carries the article / list content (SEO and
 *   first paint — no skeleton swap), with crawlable entry links;
 * - hydration is clean: no console errors (hydration mismatches, React
 *   warnings) on the landing URL, on a tag-route article (prerendered as /all
 *   and re-derived from the real URL after hydration), and on a list page;
 * - the tree is live after hydration: opening, starring, marking read and
 *   searching all work through the real cache layer, with no `/api/trpc`
 *   traffic at all (every procedure resolves in-process);
 * - the URL plumbing: the old /demo/highlights URL redirects, and the internal
 *   rewrite target normalizes to the public `?entry=` form without closing
 *   and reopening the article.
 */

import { test, expect, type Page } from "@playwright/test";
import { DEMO_ENTRIES, getDemoEntry, getDemoSubscription } from "../../src/lib/demo/data";

// Counts and copy come from the demo data so editing articles doesn't break
// these tests.
const TOTAL_ENTRIES = DEMO_ENTRIES.length;
const welcome = getDemoEntry("welcome")!;
const welcomeTitle = welcome.title!;
const feedsTitle = getDemoEntry("rss-atom")!.title!;

/**
 * Collects every console error and page error (hydration mismatches, React
 * warnings such as duplicate keys, thrown errors). The dev server has no
 * service worker, so its registration 404 is the one expected noise.
 */
function collectRenderErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (/sw\.js|ServiceWorker|bad HTTP response code \(404\)/.test(text)) return;
    errors.push(text);
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

/** Records every /api/trpc request the page makes. */
function recordApiRequests(page: Page): string[] {
  const urls: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/api/trpc")) urls.push(request.url());
  });
  return urls;
}

test("the prerendered article page carries the article and the list", async ({ request }) => {
  const response = await request.get("/demo/all?entry=welcome");
  expect(response.status()).toBe(200);
  const html = await response.text();

  // The article body is in the HTML (no client-side fetch needed to see it).
  expect(html).toContain(welcome.contentHtml.match(/<p>(.*?)<\/p>/)![1]);
  expect(html).toContain("Get started for free");
  // The (hidden) list under the article is prerendered too, with crawlable
  // links — including the open (now read) entry itself, like the app's list.
  expect(html).toContain('href="/demo/all?entry=welcome"');
  expect(html).toContain('href="/demo/all?entry=rss-atom"');
  // The open article was seeded read: no post-hydration flip of the toggle.
  expect(html).toContain("Mark as unread");
});

test("the prerendered list page carries the entries", async ({ request }) => {
  const html = await (await request.get("/demo/tag/features")).text();
  expect(html).toContain('href="/demo/tag/features?entry=rss-atom"');
  expect(html).toContain("Features");
  // A list page prerenders the list, not a reader.
  expect(html).not.toContain("Back to list");
});

for (const url of [
  "/demo/all?entry=welcome",
  "/demo/tag/features?entry=rss-atom",
  "/demo/starred",
]) {
  test(`${url} hydrates cleanly and runs entirely in-process`, async ({ page }) => {
    const renderErrors = collectRenderErrors(page);
    const apiRequests = recordApiRequests(page);

    await page.goto(url);
    await expect(page.getByRole("main")).toBeVisible();
    // Give hydration and the post-hydration effects time to settle.
    await page.waitForTimeout(1500);

    expect(renderErrors).toEqual([]);
    expect(apiRequests).toEqual([]);
  });
}

test("reading, starring and navigating work through the real reader", async ({ page }) => {
  const apiRequests = recordApiRequests(page);
  await page.goto("/demo/all");

  const allItems = page.getByRole("link", { name: /^All Items/ });
  await expect(allItems).toContainText(`(${TOTAL_ENTRIES})`);

  // Open an article from the list; it auto-marks read and the count drops.
  await page.getByRole("button", { name: `article: ${feedsTitle}` }).click();
  await expect(page).toHaveURL(/\/demo\/all\?entry=rss-atom$/);
  await expect(page.getByRole("heading", { name: feedsTitle, level: 1 })).toBeVisible();
  await expect(allItems).toContainText(`(${TOTAL_ENTRIES - 1})`);

  // Star it from the reader; the sidebar Starred count follows.
  const starred = page.getByRole("link", { name: /^Starred/ });
  const starredBefore = Number((await starred.textContent())!.match(/\((\d+)\)/)![1]);
  await page.getByRole("button", { name: "Add to starred" }).click();
  await expect(starred).toContainText(`(${starredBefore})`);
  // (The starred count is *unread* starred, and this one is now read, so the
  // badge is unchanged; unstar-then-mark-unread would raise it.)
  await page.getByRole("button", { name: "Mark as unread" }).click();
  await expect(starred).toContainText(`(${starredBefore + 1})`);

  // Back to the list: the entry stays visible (lists don't drop rows until a
  // navigation).
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(page).toHaveURL(/\/demo\/all$/);
  await expect(page.getByRole("button", { name: `article: ${feedsTitle}` })).toBeVisible();

  // Sidebar navigation keeps the /demo prefix and swaps the list.
  await page.getByRole("link", { name: /^Starred/ }).click();
  await expect(page).toHaveURL(/\/demo\/starred$/);
  await expect(page.getByRole("heading", { name: "Starred" })).toBeVisible();
  await expect(page.getByRole("button", { name: `article: ${welcomeTitle}` })).toBeVisible();

  // Search runs against the store, over body text: a term only the feeds
  // article contains.
  await page.getByRole("button", { name: "Search entries" }).click();
  await page.getByRole("searchbox").fill("notifications");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/q=notifications/);
  await expect(page.getByRole("button", { name: `article: ${feedsTitle}` })).toBeVisible();
  await expect(page.getByRole("button", { name: `article: ${welcomeTitle}` })).toHaveCount(0);

  expect(apiRequests).toEqual([]);
});

test("mark all read empties the unread view and the sidebar counts", async ({ page }) => {
  await page.goto("/demo/subscription/organization");
  const organization = getDemoSubscription("organization")!;
  await expect(page.getByRole("heading", { name: organization.title })).toBeVisible();

  await page.getByRole("button", { name: /Mark all/i }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Mark all/i })
    .click();

  await expect(page.getByText(/No unread entries in this subscription/)).toBeVisible();
  await expect(page.getByRole("link", { name: /^All Items/ })).toContainText(
    `(${TOTAL_ENTRIES - organization.entryCount})`
  );
});

test("the old highlights URL redirects to the starred list", async ({ request }) => {
  const response = await request.get("/demo/highlights?entry=welcome", { maxRedirects: 0 });
  expect(response.status()).toBe(308);
  expect(response.headers()["location"]).toContain("/demo/starred?entry=welcome");
});

test("folded-in articles redirect to the article that absorbed them", async ({ request }) => {
  const response = await request.get("/demo/tag/features?entry=websub", { maxRedirects: 0 });
  expect(response.status()).toBe(308);
  expect(response.headers()["location"]).toBe("/demo/tag/features?entry=rss-atom");
});

test("a direct visit to the internal entry route normalizes to the public URL", async ({
  page,
}) => {
  const renderErrors = collectRenderErrors(page);
  await page.goto("/demo/entry/welcome");
  await expect(page).toHaveURL(/\/demo\/all\?entry=welcome$/);
  await expect(page.getByRole("heading", { name: welcomeTitle, level: 1 })).toBeVisible();
  await page.waitForTimeout(1000);
  expect(renderErrors).toEqual([]);
  // The article stayed open across the normalization (it was never closed and
  // reopened): its single auto-mark-read drops the count by exactly one.
  await expect(page.getByRole("link", { name: /^All Items/ })).toContainText(
    `(${TOTAL_ENTRIES - 1})`
  );
});

test("the article's action bar stays on screen while reading", async ({ page }) => {
  await page.goto("/demo/all?entry=welcome");
  const star = page.getByRole("button", { name: /starred$/ });
  await expect(star).toBeInViewport();

  // Sticky positioning floats the bar over the reader's own scroll area.
  await star.evaluate((button) => {
    const scroller = button.closest<HTMLElement>(".overflow-y-auto")!;
    scroller.scrollTop = scroller.scrollHeight / 2;
  });
  await expect(page.getByRole("button", { name: "Back to list" })).not.toBeInViewport();
  await expect(star).toBeInViewport();
  await expect(page.getByRole("button", { name: "Listen" })).toBeInViewport();
});
