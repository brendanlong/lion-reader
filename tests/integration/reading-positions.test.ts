/**
 * Saved reading positions (#2490): last writer wins by when the reader was
 * there, and only for the user's own entries.
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { db } from "../../src/server/db";
import { users, feeds, entries, subscriptions, userEntries } from "../../src/server/db/schema";
import { createCaller } from "../../src/server/trpc/root";
import {
  createAuthContext,
  createTestEntry,
  createTestFeed,
  createTestSubscription,
  createTestUser,
} from "./helpers";

async function cleanup(): Promise<void> {
  await db.delete(userEntries);
  await db.delete(entries);
  await db.delete(subscriptions);
  await db.delete(feeds);
  await db.delete(users);
}

async function userWithEntry(): Promise<{ userId: string; entryId: string }> {
  const userId = await createTestUser();
  const feedId = await createTestFeed();
  await createTestSubscription(userId, feedId);
  const entryId = await createTestEntry(feedId, { userIds: [userId] });
  return { userId, entryId };
}

describe("reading positions", () => {
  beforeEach(cleanup);
  afterAll(cleanup);

  it("stores a position and returns it", async () => {
    const { userId, entryId } = await userWithEntry();
    const caller = createCaller(await createAuthContext(userId));

    expect((await caller.entries.getReadingPosition({ id: entryId })).readingPosition).toBeNull();
    await caller.entries.setReadingPosition({ id: entryId, element: 7, fingerprint: "Hello" });
    await caller.entries.setReadingPosition({ id: entryId, element: 9, fingerprint: "Later" });

    expect((await caller.entries.getReadingPosition({ id: entryId })).readingPosition).toEqual(
      expect.objectContaining({ element: 9, fingerprint: "Later" })
    );
  });

  it("keeps a later position over an older write replayed after it", async () => {
    const { userId, entryId } = await userWithEntry();
    const caller = createCaller(await createAuthContext(userId));
    const now = Date.now();

    await caller.entries.setReadingPosition({
      id: entryId,
      element: 9,
      fingerprint: "Newer",
      changedAt: new Date(now - 1000),
    });
    const { readingPosition } = await caller.entries.setReadingPosition({
      id: entryId,
      element: 3,
      fingerprint: "Older",
      changedAt: new Date(now - 60_000),
    });

    expect(readingPosition).toEqual(expect.objectContaining({ element: 9, fingerprint: "Newer" }));
  });

  it("refuses another user's entry and doesn't show positions across users", async () => {
    const { userId, entryId } = await userWithEntry();
    const otherId = await createTestUser({ emailPrefix: "other" });
    const owner = createCaller(await createAuthContext(userId));
    const other = createCaller(await createAuthContext(otherId));
    await owner.entries.setReadingPosition({ id: entryId, element: 2, fingerprint: "Mine" });

    await expect(
      other.entries.setReadingPosition({ id: entryId, element: 1, fingerprint: "Theirs" })
    ).rejects.toThrow("Entry not found");
    expect((await other.entries.getReadingPosition({ id: entryId })).readingPosition).toBeNull();
  });
});
