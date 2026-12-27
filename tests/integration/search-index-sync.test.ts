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
import { syncSearchIndex } from "../../src/server/services/search-index-sync";
import { deleteSavedArticle } from "../../src/server/services/saved";
import {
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
}

async function startFakeService(): Promise<FakeService> {
  const docs = new Map<string, SearchIndexEntry>();
  const upserted: string[] = [];
  let payload: string | null = null;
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
        payload?: string;
      };
      if (req.url === "/upsert") {
        for (const entry of request.entries ?? []) {
          docs.set(entry.id, entry);
          upserted.push(entry.id);
        }
      } else if (req.url === "/delete") {
        for (const id of request.ids ?? []) docs.delete(id);
      }
      payload = request.payload ?? payload;
      json({ written: 0, micros: 0 });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    docs,
    upserted,
    server,
    client: new SearchServiceClient(`http://127.0.0.1:${port}`, TOKEN),
  };
}

/** Runs the sync to completion, every change counted as settled. */
async function syncAll(service: FakeService, batchRows = 1000): Promise<void> {
  for (;;) {
    const result = await syncSearchIndex(db, service.client, {
      batchRows,
      maxBatches: 1,
      settleMs: 0,
    });
    if (result.caughtUp) return;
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

  it("waits for changes to settle before sending them", async () => {
    const feedId = await createTestFeed();
    const entryId = await createTestEntry(feedId);

    await syncSearchIndex(db, service.client, { batchRows: 1000, maxBatches: 1000 });

    expect(service.docs.has(entryId)).toBe(false);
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
