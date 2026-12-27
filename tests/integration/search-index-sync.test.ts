/**
 * The search index sync against a stand-in for the search service's HTTP API
 * (`native/search`), which keeps documents and the commit payload in memory.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { entries } from "../../src/server/db/schema";
import { SearchServiceClient, type SearchIndexEntry } from "../../src/server/search/client";
import {
  MAX_BATCH_TEXT_BYTES,
  MAX_TEXT_CHARS,
  syncSearchIndex,
} from "../../src/server/services/search-index-sync";
import { deleteSavedArticle } from "../../src/server/services/saved";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import {
  holdTransaction,
  createTestEmailSubscription,
  createTestEntry,
  createTestFeed,
  createTestSubscription,
  createTestUser,
} from "./helpers";

const TOKEN = "t".repeat(32);

interface FakeService {
  docs: Map<string, SearchIndexEntry>;
  /** Every upserted id, in order, repeats included. */
  upserted: string[];
  client: SearchServiceClient;
  server: Server;
  /** Replaces the stored payload, as another writer would. */
  setPayload: (value: string | null) => void;
  /** Called before each write is applied. */
  beforeWrite?: () => void;
}

async function startFakeService(): Promise<FakeService> {
  const docs = new Map<string, SearchIndexEntry>();
  const upserted: string[] = [];
  let payload: string | null = null;
  // eslint-disable-next-line prefer-const -- assigned once the server exists
  let service: FakeService;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const json = (value: unknown) =>
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (req.url === "/status") {
        return json({ num_docs: docs.size, num_segments: 1, payload });
      }
      const request = JSON.parse(body) as {
        entries?: SearchIndexEntry[];
        ids?: string[];
        expected_payload: string | null;
        payload: string;
      };
      service.beforeWrite?.();
      if (request.expected_payload !== payload) {
        res.writeHead(409).end();
        return;
      }
      if (req.url === "/upsert") {
        for (const entry of request.entries ?? []) {
          docs.set(entry.id, entry);
          upserted.push(entry.id);
        }
      } else if (req.url === "/delete") {
        for (const id of request.ids ?? []) docs.delete(id);
      }
      payload = request.payload;
      json({ written: 0, micros: 0 });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  service = {
    docs,
    upserted,
    server,
    client: new SearchServiceClient(`http://127.0.0.1:${port}`, TOKEN),
    setPayload: (value) => (payload = value),
  };
  return service;
}

/** One batch per run, until a run reports it caught up. Returns how many runs it took. */
async function syncAll(service: FakeService, batchRows = 1000): Promise<number> {
  for (let runs = 1; ; runs++) {
    const result = await syncSearchIndex(db, service.client, { batchRows, budgetMs: 0 });
    if (result.caughtUp) return runs;
  }
}

describe("syncSearchIndex", () => {
  let service: FakeService;

  beforeEach(async () => {
    service = await startFakeService();
  });

  afterEach(async () => {
    await new Promise((resolve) => service.server.close(resolve));
  });

  it("sends every kind of entry with its owner and text", async () => {
    const userId = await createTestUser();
    const feedId = await createTestFeed();
    await createTestSubscription(userId, feedId);
    const emailSubscriptionId = await createTestEmailSubscription(userId);
    const web = await createTestEntry(feedId, {
      title: "Web title",
      contentCleaned: "<p>web body</p>",
      contentOriginal: "<p>ignored original</p>",
    });
    const email = await createTestEntry(emailSubscriptionId, {
      type: "email",
      title: "Email title",
      contentOriginal: "<p>email body</p>",
    });
    const saved = await createTestEntry(userId, { type: "saved", title: "Saved title" });

    await syncAll(service);

    expect(service.docs.get(web)).toMatchObject({
      owner_kind: "feed",
      owner_id: feedId,
      text: "Web title <p>web body</p>",
    });
    expect(service.docs.get(email)).toMatchObject({
      owner_kind: "subscription",
      owner_id: emailSubscriptionId,
      text: "Email title <p>email body</p>",
    });
    expect(service.docs.get(saved)).toMatchObject({ owner_kind: "user", owner_id: userId });
  });

  it("doesn't pass an entry whose transaction is still open", async () => {
    const feedId = await createTestFeed();
    await syncAll(service);
    // Stamped first, committed last.
    let early = "";
    const open = await holdTransaction(async (tx) => {
      early = generateUuidv7();
      await tx.insert(entries).values({
        id: early,
        ownerFeedId: feedId,
        type: "web",
        guid: `guid-${early}`,
        contentHash: "hash",
        fetchedAt: new Date(),
        lastSeenAt: new Date(),
      });
    });
    const late = await createTestEntry(feedId);

    await syncAll(service);
    expect(service.docs.has(late)).toBe(false);

    await open.commit();
    await syncAll(service);
    expect(service.docs.has(early)).toBe(true);
    expect(service.docs.has(late)).toBe(true);
  });

  it("stops without moving the cursor when another writer moved it", async () => {
    const feedId = await createTestFeed();
    await createTestEntry(feedId);
    service.beforeWrite = () => {
      service.setPayload("another writer's");
      service.beforeWrite = undefined;
    };

    const result = await syncSearchIndex(db, service.client, { batchRows: 1000, budgetMs: 0 });

    expect(result).toMatchObject({ upserted: 0, caughtUp: false });
    const { payload } = await service.client.status();
    expect(payload).toBe("another writer's");
  });

  it("splits a batch of long entries to stay in its byte budget", async () => {
    await syncAll(service);
    const feedId = await createTestFeed();
    // ASCII, so one byte per character. A query takes the row that crosses
    // its budget, so this is one more than it may read.
    const count = Math.floor(MAX_BATCH_TEXT_BYTES / MAX_TEXT_CHARS) + 2;
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(await createTestEntry(feedId, { contentOriginal: "x".repeat(MAX_TEXT_CHARS) }));
    }

    const runs = await syncAll(service);

    expect(runs).toBeGreaterThan(1);
    expect(ids.every((id) => service.docs.has(id))).toBe(true);
  });

  it("resumes from the stored cursor, re-sending only changed entries", async () => {
    await syncAll(service);
    const feedId = await createTestFeed();
    const first = await createTestEntry(feedId);
    const second = await createTestEntry(feedId);
    const third = await createTestEntry(feedId);

    // One entry per run, so each run must pick up after the last.
    await syncAll(service, 1);
    expect(service.docs.has(first) && service.docs.has(second) && service.docs.has(third)).toBe(
      true
    );
    const sentOnce = service.upserted.filter((id) => [first, second, third].includes(id));
    expect(sentOnce).toEqual([first, second, third]);

    await db
      .update(entries)
      .set({ title: "Retitled", updatedAt: new Date() })
      .where(eq(entries.id, second));
    await syncAll(service);

    expect(service.upserted.filter((id) => [first, second, third].includes(id))).toEqual([
      first,
      second,
      third,
      second,
    ]);
    expect(service.docs.get(second)?.text).toMatch(/^Retitled /);
  });

  it("removes deleted entries", async () => {
    const userId = await createTestUser();
    const kept = await createTestEntry(userId, { type: "saved", userIds: [userId] });
    const deleted = await createTestEntry(userId, { type: "saved", userIds: [userId] });
    await syncAll(service);

    await deleteSavedArticle(db, userId, deleted);
    await syncAll(service);

    expect(service.docs.has(kept)).toBe(true);
    expect(service.docs.has(deleted)).toBe(false);
  });
});
