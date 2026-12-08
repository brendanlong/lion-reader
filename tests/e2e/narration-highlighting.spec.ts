/**
 * Narration highlighting, end to end.
 *
 * The demo's recordings are narration the server derives (`demo-narration.ts`),
 * which only lines up with the `data-para-id`s the browser writes if the
 * server's parse (`parse-html.ts`) numbers the same elements the real browser
 * does. The unit tests hold that invariant against linkedom and jsdom; this
 * holds it against a real browser, on the markup shapes narration used to drop
 * entirely (issue #1451).
 */

import { test, expect } from "@playwright/test";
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
import * as schema from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { sanitizeEntryHtml } from "../../src/server/html/sanitize";
import { parseBodyAsBrowser } from "../../src/lib/narration/parse-html";
import { directNarration } from "../../src/lib/narration/runs";
import { splitNarrationParagraphs } from "../../src/lib/narration/paragraph-map";

/**
 * The shapes at issue: a bare wrapper, a definition list, a wrapped image, and
 * a `<div>` the browser foster-parents out of a table (issue #1453) — the one
 * shape where the numbering depends on the two sides building the same tree,
 * which only a real browser can hold the server to. Then what Substack emails
 * are full of: a whitespace-only link, and a linked `alt=""` image in a layout
 * table — numbered but silent, so the paragraph after it must still highlight
 * its own element.
 */
const CONTENT = [
  "<h2>Narration shapes</h2>",
  "<div>An editor emitted this paragraph as a div.</div>",
  "<dl><dt>Term</dt><dd>Its definition.</dd></dl>",
  "<details><summary>A summary</summary><p>Disclosure body.</p></details>",
  '<figure><div class="wp-block-image"><img src="/icon.png" alt="A cat"></div>',
  "<figcaption>My cat</figcaption></figure>",
  "<div>Loose text<p>and a paragraph beside it.</p></div>",
  "<table><div>Hoisted out of the table.</div><tr><td>A cell.</td><td>B cell.</td></tr></table>",
  '<p><a href="https://example.com/a">Newt</a><a href="https://example.com/b"> </a>Scamander</p>',
  '<table><tr><td></td><td><a href="https://example.com/i"><img src="/icon.png" alt=""></a></td>',
  "<td></td></tr></table>",
  "<p>After the image.</p>",
].join("");

test.afterAll(async () => {
  await closeTestConnections();
});

test("narrates and highlights the shapes that used to be skipped", async ({ page, baseURL }) => {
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
    title: "Narration shapes",
    contentOriginal: CONTENT,
    publishedAt: now,
    fetchedAt: now,
    lastSeenAt: now,
    contentHash: crypto.createHash("sha256").update(CONTENT).digest("hex"),
  });
  await giveEntry(db, user.id, entryId, sql`${feed.subscriptionId}::uuid`);

  await loginAs(page.context(), user, baseURL!);
  await page.addInitScript(() => {
    localStorage.setItem("lion-reader-narration-settings", JSON.stringify({ provider: "browser" }));
  });
  await page.goto("/all");
  await page.locator(`[data-entry-id="${entryId}"]`).click();

  // Every shape's text reaches the page, whatever narration does with it.
  await expect(page.getByText("An editor emitted this paragraph as a div.")).toBeVisible();
  await expect(page.getByText("Its definition.")).toBeVisible();
  await expect(page.getByText("and a paragraph beside it.")).toBeVisible();

  // Starting narration is what makes the client mark up highlight targets.
  await page.getByRole("button", { name: "Listen" }).click();
  await expect(page.locator("[data-para-id]").first()).toBeAttached();

  // What the server's walk says to narrate, and which element each paragraph
  // points at, each of which must exist in the rendered page.
  const { narrationText, paragraphMap } = directNarration(
    parseBodyAsBrowser(sanitizeEntryHtml(CONTENT) ?? "")
  );
  const paragraphs = splitNarrationParagraphs(narrationText);
  expect(paragraphMap).toHaveLength(paragraphs.length);
  const highlighted = await Promise.all(
    paragraphMap.map(async (entry) => {
      const target = page.locator(`[data-para-id="para-${entry.o}"]`);
      await expect(target).toHaveCount(1);
      return (await target.evaluate((el) => el.tagName.toLowerCase())) as string;
    })
  );

  // The shapes this fixes: the div speaks for itself, the definition list's
  // terms speak, the figure speaks its wrapped image with its caption, the
  // wrapper's loose text speaks without swallowing the paragraph beside it, and
  // the div the browser hoisted out of the table is numbered where it landed —
  // before the table, not after it.
  expect(paragraphs).toEqual([
    "Narration shapes",
    "An editor emitted this paragraph as a div.",
    "Term",
    "Its definition.",
    "A summary",
    "Disclosure body.",
    "Image: A cat. My cat",
    "Loose text",
    "and a paragraph beside it.",
    "Hoisted out of the table.",
    "A cell., B cell.",
    "Newt Scamander",
    "After the image.",
  ]);
  expect(highlighted).toEqual([
    "h2",
    "div",
    "dt",
    "dd",
    "summary",
    "p",
    "figure",
    "div",
    "p",
    "div",
    "table",
    "p",
    "p",
  ]);
});
