/**
 * Saved reading positions (#2490): reopening an article goes back to where the
 * reader stopped, found by its text when the content has changed.
 */

import { test, expect, type Page } from "@playwright/test";
import { and, eq, sql } from "drizzle-orm";
import crypto from "node:crypto";
import {
  getDb,
  closeTestConnections,
  createConfirmedUser,
  createSubscribedFeed,
  giveEntry,
  loginAs,
} from "./helpers";
import * as schema from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";

const paragraphs = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `<p>Paragraph ${from + i} says something.</p>`).join(
    ""
  );
const CONTENT = paragraphs(0, 80);

test.afterAll(async () => {
  await closeTestConnections();
});

async function seedLongArticle(
  page: Page,
  baseURL: string,
  content: Partial<typeof schema.entries.$inferInsert> = {}
) {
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
    ...content,
  });
  await giveEntry(db, user.id, entryId, sql`${feed.subscriptionId}::uuid`);
  await loginAs(page.context(), user, baseURL);
  return { userId: user.id, entryId };
}

async function open(page: Page, entryId: string) {
  await page.goto(`/all?entry=${entryId}`);
  await expect(page.getByText("Paragraph 0 says something.")).toBeAttached();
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

/** The reader moves (a key that does nothing else) to where `paragraph` starts at the top. */
async function readTo(page: Page, paragraph: number) {
  await page.keyboard.press("Shift");
  await paragraphTop(page, `Paragraph ${paragraph} says something.`, 2);
  // The scroll's event fires with the next frame.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
}

/**
 * Clicks a button where it is. Not `click()`, which scrolls the sticky action
 * bar "into view", moving the article under it.
 */
async function press(page: Page, name: string | RegExp) {
  const box = await page.getByRole("button", { name }).boundingBox();
  if (!box) throw new Error(`No ${name} button on screen`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function storedElement(userId: string, entryId: string): Promise<number | null> {
  return (await storedRow(userId, entryId))?.element ?? null;
}

async function storedRow(userId: string, entryId: string) {
  const [row] = await getDb()
    .select()
    .from(schema.entryReadingPositions)
    .where(
      and(
        eq(schema.entryReadingPositions.userId, userId),
        eq(schema.entryReadingPositions.entryId, entryId)
      )
    );
  return row;
}

test("reopening an article goes back to where the reader stopped", async ({ page, baseURL }) => {
  const { userId, entryId } = await seedLongArticle(page, baseURL!);
  await open(page, entryId);
  await readTo(page, 40);
  // Saved once the reader stays there.
  await expect.poll(() => storedElement(userId, entryId), { timeout: 10_000 }).toBe(40);

  await open(page, entryId);

  await expect.poll(() => paragraphTop(page, "Paragraph 40 says something.")).toBeCloseTo(0, -1);
});

test("reopening an article from the list goes back to where the reader stopped", async ({
  page,
  baseURL,
}) => {
  const { userId, entryId } = await seedLongArticle(page, baseURL!);
  await open(page, entryId);
  await readTo(page, 40);
  await page.keyboard.press("Escape");
  await expect.poll(() => storedElement(userId, entryId)).toBe(40);

  await page.getByText("A long article").click();

  await expect(page.getByText("Paragraph 40 says something.")).toBeInViewport();
  await expect.poll(() => paragraphTop(page, "Paragraph 40 says something.")).toBeCloseTo(0, -1);
});

test("switching the article's version keeps the reader's place", async ({ page, baseURL }) => {
  const original = `<p>The original opening.</p><p>And more of it.</p>${CONTENT}`;
  const { entryId } = await seedLongArticle(page, baseURL!, {
    contentCleaned: CONTENT,
    contentOriginal: original,
  });
  await open(page, entryId);
  await readTo(page, 40);

  await press(page, /^Article version/);
  await page.getByRole("button", { name: "Original" }).click();

  await expect(page.getByText("The original opening.")).toBeAttached();
  await expect.poll(() => paragraphTop(page, "Paragraph 40 says something.")).toBeCloseTo(0, -1);
});

test("leaving right away still saves the position", async ({ page, baseURL }) => {
  const { userId, entryId } = await seedLongArticle(page, baseURL!);
  await open(page, entryId);
  await readTo(page, 25);

  await page.goto("about:blank");

  await expect.poll(() => storedElement(userId, entryId)).toBe(25);
});

test("being taken back to a position doesn't save it again", async ({ page, baseURL }) => {
  const { userId, entryId } = await seedLongArticle(page, baseURL!);
  await open(page, entryId);
  await readTo(page, 40);
  await page.goto("about:blank");
  await expect.poll(() => storedElement(userId, entryId)).toBe(40);
  const before = await storedRow(userId, entryId);

  // Paragraphs added above shift what's on screen, which isn't the reader moving.
  const updated = `<p>A new opening.</p><p>And another.</p>${CONTENT}`;
  await getDb()
    .update(schema.entries)
    .set({ contentOriginal: updated })
    .where(eq(schema.entries.id, entryId));
  await open(page, entryId);
  await expect.poll(() => paragraphTop(page, "Paragraph 40 says something.")).toBeCloseTo(0, -1);
  await page.goto("about:blank");
  // Give a save that shouldn't happen time to land.
  await page.waitForTimeout(1000);

  expect(await storedRow(userId, entryId)).toEqual(before);
});

test("the position is found by its text after the content changes", async ({ page, baseURL }) => {
  const { userId, entryId } = await seedLongArticle(page, baseURL!);
  await open(page, entryId);
  await readTo(page, 40);
  await page.goto("about:blank");
  await expect.poll(() => storedElement(userId, entryId)).toBe(40);

  const updated = `<p>A new opening.</p><p>And another.</p>${CONTENT}`;
  await getDb()
    .update(schema.entries)
    .set({
      contentOriginal: updated,
      contentHash: crypto.createHash("sha256").update(updated).digest("hex"),
    })
    .where(eq(schema.entries.id, entryId));

  await open(page, entryId);

  await expect.poll(() => paragraphTop(page, "Paragraph 40 says something.")).toBeCloseTo(0, -1);
});

test("the position stays on screen as an image above it loads", async ({ page, baseURL }) => {
  const { userId, entryId } = await seedLongArticle(page, baseURL!);
  await open(page, entryId);
  await readTo(page, 40);
  await page.goto("about:blank");
  await expect.poll(() => storedElement(userId, entryId)).toBe(40);

  // A tall image, with no size given, that arrives after the article shows.
  const withImage = `${paragraphs(0, 20)}<img src="https://example.com/e2e/late.svg">${paragraphs(20, 80)}`;
  await getDb()
    .update(schema.entries)
    .set({ contentOriginal: withImage })
    .where(eq(schema.entries.id, entryId));
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/late.svg*", async (route) => {
    await released;
    await route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="2000"></svg>',
    });
  });

  await open(page, entryId);
  await expect.poll(() => paragraphTop(page, "Paragraph 40 says something.")).toBeCloseTo(0, -1);
  release();
  await expect
    .poll(() =>
      page
        .locator("img")
        .first()
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalHeight)
    )
    .toBeGreaterThan(0);

  await expect.poll(() => paragraphTop(page, "Paragraph 40 says something.")).toBeCloseTo(0, -1);
});
