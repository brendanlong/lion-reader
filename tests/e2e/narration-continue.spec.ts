/**
 * Narration going on to the next article in the list when one ends, with the
 * browser's speech faked (`fakeSpeech`).
 */

import { test, expect, type Page } from "@playwright/test";
import {
  getDb,
  closeTestConnections,
  createConfirmedUser,
  createSubscribedFeed,
  createUnreadEntry,
  loginAs,
} from "./helpers";
import { fakeSpeech, spoken } from "./fake-speech";
import { eq } from "drizzle-orm";
import * as schema from "../../src/server/db/schema";
import {
  END_OF_ARTICLE,
  NEXT_ARTICLE,
  NO_MORE_ARTICLES,
} from "../../src/lib/narration/paragraph-map";

test.afterAll(async () => {
  await closeTestConnections();
});

/**
 * Opens the first of `titles` listed (newest first), each an article saying
 * "Content for <title>" unless `silent` says it has nothing to say.
 */
async function openFirst(
  page: Page,
  baseURL: string,
  titles: string[],
  silent: string[] = [],
  speechFinishes = true
) {
  const db = getDb();
  const user = await createConfirmedUser(db);
  const feed = await createSubscribedFeed(db, user.id);
  for (const title of [...titles].reverse()) {
    const entry = await createUnreadEntry(db, { feedId: feed.feedId, userId: user.id, title });
    if (silent.includes(title)) {
      await db
        .update(schema.entries)
        .set({ contentOriginal: "<p>↩</p>" })
        .where(eq(schema.entries.id, entry.id));
    }
  }

  await fakeSpeech(page, speechFinishes);
  await loginAs(page.context(), user, baseURL);
  await page.goto("/all");
  const rows = page.locator("[data-entry-id]");
  await expect(rows).toHaveCount(titles.length);
  await expect(rows.first()).toContainText(titles[0]);
  const ids = await rows.evaluateAll((elements) =>
    elements.map((el) => el.getAttribute("data-entry-id"))
  );
  await rows.first().click();
  return ids;
}

test("narration goes on to the next article, and says when the list has ended", async ({
  page,
  baseURL,
}) => {
  const [, second] = await openFirst(page, baseURL!, ["Alpha", "Beta"]);
  await page.getByRole("button", { name: "Listen" }).click();

  await expect(page).toHaveURL(new RegExp(`entry=${second}$`));
  await expect.poll(() => spoken(page)).toContain(NO_MORE_ARTICLES);
  expect(await spoken(page)).toEqual([
    "Content for Alpha",
    END_OF_ARTICLE,
    NEXT_ARTICLE,
    "Content for Beta",
    END_OF_ARTICLE,
    NO_MORE_ARTICLES,
  ]);
});

test("narration passes over an article with nothing to say", async ({ page, baseURL }) => {
  const [, , third] = await openFirst(page, baseURL!, ["Alpha", "Beta", "Gamma"], ["Beta"]);
  await page.getByRole("button", { name: "Listen" }).click();

  await expect(page).toHaveURL(new RegExp(`entry=${third}$`));
  await expect.poll(() => spoken(page)).toContain(NO_MORE_ARTICLES);
  expect(await spoken(page)).toEqual([
    "Content for Alpha",
    END_OF_ARTICLE,
    NEXT_ARTICLE,
    "Content for Gamma",
    END_OF_ARTICLE,
    NO_MORE_ARTICLES,
  ]);
});

test("narration stops at the end of the article with the setting off", async ({
  page,
  baseURL,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "lion-reader-narration-settings",
      JSON.stringify({ provider: "browser", continueToNextArticle: false })
    );
  });
  const [first] = await openFirst(page, baseURL!, ["Alpha", "Beta"]);
  await page.getByRole("button", { name: "Listen" }).click();

  await expect.poll(() => spoken(page)).toContain(END_OF_ARTICLE);
  // Long enough for a move to the next article to have shown.
  await page.waitForTimeout(500);
  expect(await spoken(page)).toEqual(["Content for Alpha", END_OF_ARTICLE]);
  await expect(page).toHaveURL(new RegExp(`entry=${first}$`));
});

test("Listen stays in the action bar to turn narration off again", async ({ page, baseURL }) => {
  await openFirst(page, baseURL!, ["Alpha"], [], false);
  const listen = page.getByRole("button", { name: "Listen" });
  const pause = page.getByRole("button", { name: "Pause" });
  await expect(listen).toHaveAttribute("aria-pressed", "false");

  await listen.click();
  await expect(listen).toHaveAttribute("aria-pressed", "true");
  await expect(pause).toBeVisible();

  await listen.click();
  await expect(listen).toHaveAttribute("aria-pressed", "false");
  await expect(pause).toBeHidden();

  // Off, not paused: it starts over.
  await listen.click();
  await expect.poll(() => spoken(page)).toEqual(["Content for Alpha", "Content for Alpha"]);
});
