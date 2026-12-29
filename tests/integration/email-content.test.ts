/**
 * What an email's cleaned content keeps.
 */

import { describe, it, expect, afterEach, afterAll } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db, pool } from "../../src/server/db";
import { entries, users } from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { processInboundEmail } from "../../src/server/email/process-inbound";
import { createTestIngestAddress, createTestUser } from "./helpers";

const createdUsers: string[] = [];

afterEach(async () => {
  if (createdUsers.length > 0) await db.delete(users).where(inArray(users.id, createdUsers));
  createdUsers.length = 0;
});
afterAll(async () => {
  await pool.end();
});

const STORIES = [
  {
    headline: "Hackathon on threat modelling",
    blurb:
      "Teams use language models to map a system's assets, trust boundaries and attack surfaces over one weekend, with prizes for the best write-ups.",
  },
  {
    headline: "Forum on technical governance",
    blurb:
      "Brings together researchers, policymakers and funders for two days of talks, panels, workshops and poster sessions on verification and auditing.",
  },
  {
    headline: "Talk on compute verification",
    blurb:
      "Explains why states and companies want technical ways to verify agreements, and what lessons carry over from arms control. Followed by questions.",
  },
];

/**
 * A newsletter laid out like most: a table per story, whose headline and
 * blurb both link to it, after an intro paragraph.
 */
function newsletter(storyFooter: string): string {
  const stories = STORIES.map(
    ({ headline, blurb }, i) => `<table width="100%"><tr><td>
    <a href="https://example.com/story/${i}"><strong>${headline}</strong></a>
    <div><a href="https://example.com/story/${i}">${blurb}</a></div>
    ${storyFooter}
  </td></tr></table>`
  ).join("\n");
  return `<table width="100%"><tr><td>
  <p>This week's newsletter rounds up the events we found most worth your time, with a short
  summary of each one, where it happens, and how to register before the deadline passes.</p>
  ${stories}
</td></tr></table>`;
}

async function cleanedContentOf(html: string): Promise<string | null> {
  const userId = await createTestUser();
  createdUsers.push(userId);
  const token = `token-${generateUuidv7()}`;
  await createTestIngestAddress(userId, { token });
  const result = await processInboundEmail(db, {
    to: `${token}@ingest.lionreader.com`,
    from: { address: "events@example.com", name: "Events" },
    subject: "This week's events",
    messageId: `<${generateUuidv7()}@example.com>`,
    html,
    headers: {},
  });
  expect(result.success).toBe(true);
  const [entry] = await db
    .select({ contentCleaned: entries.contentCleaned })
    .from(entries)
    .where(eq(entries.id, result.entryId!));
  return entry.contentCleaned;
}

describe("email content", () => {
  it("keeps a newsletter's linked stories in the cleaned content", async () => {
    const cleaned = await cleanedContentOf(newsletter("<div>Online · 14 Nov 2026 · Free</div>"));
    for (const { headline, blurb } of STORIES) {
      expect(cleaned).toContain(headline);
      expect(cleaned).toContain(blurb);
    }
  });

  // Readability's scoring discounts link text, so a story with no text
  // outside its links scores too low to be kept beside the intro (#2474).
  it.skip("keeps stories that are entirely links", async () => {
    const cleaned = await cleanedContentOf(newsletter(""));
    for (const { headline } of STORIES) {
      expect(cleaned).toContain(headline);
    }
  });
});
