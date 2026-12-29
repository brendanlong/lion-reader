/**
 * Migration 0204's triggers copy the stamps the previous release still writes
 * to `entries.last_seen_at`/`pushed_at` into `entry_sightings` while it runs
 * during a deploy (#2504). The next release drops them with the columns.
 */

import { describe, it, expect, afterAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../../src/server/db";
import { entrySightings, feeds } from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { createTestFeed } from "./helpers";

const feedIds: string[] = [];

afterAll(async () => {
  for (const id of feedIds) {
    await db.delete(feeds).where(eq(feeds.id, id));
  }
});

async function sightingOf(entryId: string) {
  const [row] = await db.select().from(entrySightings).where(eq(entrySightings.entryId, entryId));
  return row;
}

describe("entry_sightings copy of the previous release's stamps", () => {
  it("copies a stamp written on insert, and on update only the column that changed", async () => {
    const feedId = await createTestFeed();
    feedIds.push(feedId);
    const entryId = generateUuidv7();
    const poll1 = new Date("2026-01-01T00:00:00Z");
    const push = new Date("2026-01-02T00:00:00Z");
    const poll2 = new Date("2026-01-03T00:00:00Z");

    // What the previous release's poll writes.
    await db.execute(sql`
      INSERT INTO entries (id, owner_feed_id, type, guid, content_hash, fetched_at, last_seen_at)
      VALUES (${entryId}::uuid, ${feedId}::uuid, 'web', ${`guid-${entryId}`}, 'h', ${poll1}, ${poll1})
    `);
    expect(await sightingOf(entryId)).toMatchObject({ feedId, lastSeenAt: poll1, pushedAt: null });

    // The new release stamps a push in entry_sightings only; the previous
    // release's next poll must not overwrite it with entries' stale pushed_at.
    await db
      .update(entrySightings)
      .set({ pushedAt: push })
      .where(eq(entrySightings.entryId, entryId));
    await db.execute(sql`UPDATE entries SET last_seen_at = ${poll2} WHERE id = ${entryId}::uuid`);
    expect(await sightingOf(entryId)).toMatchObject({ lastSeenAt: poll2, pushedAt: push });

    // And the reverse: the new release's poll, then the previous release's push.
    const poll3 = new Date("2026-01-04T00:00:00Z");
    const push2 = new Date("2026-01-05T00:00:00Z");
    await db
      .update(entrySightings)
      .set({ lastSeenAt: poll3 })
      .where(eq(entrySightings.entryId, entryId));
    await db.execute(sql`UPDATE entries SET pushed_at = ${push2} WHERE id = ${entryId}::uuid`);
    expect(await sightingOf(entryId)).toMatchObject({ lastSeenAt: poll3, pushedAt: push2 });
  });
});
