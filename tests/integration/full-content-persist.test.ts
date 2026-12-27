/**
 * Integration tests for persistFullContentResult: which full-content writes
 * bump entries.updated_at, which sync reports as entry_updated (#1850).
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import { Temporal } from "temporal-polyfill";
import { db } from "../../src/server/db";
import { entries, feeds } from "../../src/server/db/schema";
import {
  persistFullContentResult,
  type FetchFullContentResult,
} from "../../src/server/services/full-content";
import { parseTimestamptz } from "../../src/server/db/temporal";
import { createTestEntry, createTestFeed } from "./helpers";

const created = new Date("2026-01-01T00:00:00Z");
const success = { success: true, contentCleaned: "<p>Article</p>" };
const failure = { success: false, error: "HTTP 500: Internal Server Error" };

async function cleanup(): Promise<void> {
  await db.delete(entries);
  await db.delete(feeds);
}

async function updatedAt(entryId: string): Promise<Temporal.Instant> {
  const [row] = await db
    .select({ updatedAt: sql`${entries.updatedAt}`.mapWith(parseTimestamptz) })
    .from(entries)
    .where(eq(entries.id, entryId));
  return row.updatedAt;
}

/** Whether `write` moved the entry's updated_at (the database stamps it). */
async function bumps(entryId: string, write: () => Promise<unknown>): Promise<boolean> {
  const before = await updatedAt(entryId);
  await write();
  const after = await updatedAt(entryId);
  const order = Temporal.Instant.compare(after, before);
  expect(order).toBeGreaterThanOrEqual(0);
  return order > 0;
}

describe("persistFullContentResult updated_at (#1850)", () => {
  let entryId: string;
  const persist = (result: FetchFullContentResult, at = new Date()) =>
    persistFullContentResult(db, entryId, result, at);

  beforeEach(async () => {
    await cleanup();
    entryId = await createTestEntry(await createTestFeed(), { fetchedAt: created });
  });

  afterAll(cleanup);

  it("bumps on the first successful fetch", async () => {
    expect(await bumps(entryId, () => persist(success))).toBe(true);
  });

  it("doesn't bump when a refetch returns the same content", async () => {
    await persist(success);
    expect(await bumps(entryId, () => persist(success))).toBe(false);
  });

  it("bumps when a refetch returns different content", async () => {
    await persist(success);
    expect(
      await bumps(entryId, () => persist({ success: true, contentCleaned: "<p>Revised</p>" }))
    ).toBe(true);
  });

  it("doesn't bump when a never-fetched entry's fetch fails, and records the error", async () => {
    const at = new Date("2026-01-02T00:00:00Z");
    expect(await bumps(entryId, () => persist(failure, at))).toBe(false);
    const [row] = await db.select().from(entries).where(eq(entries.id, entryId));
    expect(row.fullContentError).toBe(failure.error);
    expect(row.fullContentFetchedAt).toEqual(at);
  });

  it("doesn't bump when a failed entry fails again", async () => {
    await persist(success);
    await persist(failure);
    expect(
      await bumps(entryId, () => persist({ success: false, error: "Request timed out" }))
    ).toBe(false);
  });

  it("bumps when a failure replaces shown content, and when a success clears the error", async () => {
    await persist(success);
    expect(await bumps(entryId, () => persist(failure))).toBe(true);
    expect(await bumps(entryId, () => persist(success))).toBe(true);
  });
});
