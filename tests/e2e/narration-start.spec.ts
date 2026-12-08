/**
 * Where Listen starts: with no paragraph marked, the first one on screen.
 */

import { test, expect, type Page } from "@playwright/test";
import { sql } from "drizzle-orm";
import crypto from "node:crypto";
import {
  getDb,
  closeTestConnections,
  createConfirmedUser,
  createSubscribedFeed,
  giveEntry,
  loginAs,
} from "./helpers";
import { fakeSpeech, spoken } from "./fake-speech";
import * as schema from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";

const PARAGRAPHS = 80;
/** Taller than the screen. */
const LONG_PARAGRAPH = 60;
const CONTENT = Array.from({ length: PARAGRAPHS }, (_, i) =>
  i === LONG_PARAGRAPH
    ? `<p>Paragraph ${i} goes on. ${"And on. ".repeat(600)}</p>`
    : `<p>Paragraph ${i} says something.</p>`
).join("");

test.afterAll(async () => {
  await closeTestConnections();
});

async function openLongArticle(page: Page, baseURL: string) {
  const db = getDb();
  const user = await createConfirmedUser(db);
  const feed = await createSubscribedFeed(db, user.id);
  const entryId = generateUuidv7();
  const now = new Date();
  await db.insert(schema.entries).values({
    id: entryId,
    ownerFeedId: feed.feedId,
    type: "web",
    guid: `e2e-${entryId}`,
    url: `https://example.com/e2e/posts/${entryId}`,
    title: "A long article",
    contentOriginal: CONTENT,
    publishedAt: now,
    fetchedAt: now,
    lastSeenAt: now,
    contentHash: crypto.createHash("sha256").update(CONTENT).digest("hex"),
  });
  await giveEntry(db, user.id, entryId, sql`${feed.subscriptionId}::uuid`);

  await fakeSpeech(page, false);
  await loginAs(page.context(), user, baseURL);
  await page.goto(`/all?entry=${entryId}`);
  await expect(page.getByText("Paragraph 0 says something.")).toBeVisible();
}

/**
 * Where `text`'s paragraph starts relative to the top of the reader, after
 * scrolling it there by `scrollTo` when given.
 */
async function paragraphTop(page: Page, text: string, scrollTo?: number): Promise<number> {
  return page.getByText(text).evaluate((el, scrollTo) => {
    let scroller = el.parentElement!;
    while (getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement!;
    const top = () => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (scrollTo !== undefined) scroller.scrollBy(0, top() - scrollTo);
    return top();
  }, scrollTo);
}

/** Scrolls the reader so `paragraph` starts just below its top edge. */
async function scrollToParagraph(page: Page, paragraph: number) {
  await paragraphTop(page, `Paragraph ${paragraph} says something.`, 5);
}

/**
 * Clicks an action bar button where it is. Not `click()`, which scrolls the
 * sticky bar "into view", moving the article under it.
 */
async function press(page: Page, name: string) {
  const button = page.getByRole("button", { name });
  await expect(button).toBeEnabled();
  const box = await button.boundingBox();
  if (!box) throw new Error(`No ${name} button on screen`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

test("Listen starts from the first paragraph on screen, and stays there", async ({
  page,
  baseURL,
}) => {
  await openLongArticle(page, baseURL!);
  await scrollToParagraph(page, 40);

  await press(page, "Listen");

  await expect.poll(() => spoken(page)).toEqual(["Paragraph 40 says something."]);
  await expect(page.getByText("Paragraph 40 says something.")).toBeInViewport();

  // Resuming goes on from where it paused, wherever the reader has scrolled to.
  await press(page, "Pause");
  await scrollToParagraph(page, 0);
  await press(page, "Resume");
  await expect(page.getByRole("button", { name: "Pause" })).toBeVisible();
  expect(await spoken(page)).not.toContain("Paragraph 0 says something.");
});

test("Listen in a paragraph taller than the screen starts it, scrolled to its top", async ({
  page,
  baseURL,
}) => {
  await openLongArticle(page, baseURL!);
  const long = `Paragraph ${LONG_PARAGRAPH} goes on.`;
  await paragraphTop(page, long, -300);

  await press(page, "Listen");

  await expect.poll(() => spoken(page)).toEqual([expect.stringMatching(new RegExp(`^${long}`))]);
  await expect.poll(() => paragraphTop(page, long)).toBeCloseTo(0, 0);
});
