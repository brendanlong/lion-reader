/**
 * Integration tests for MCP tool argument validation and result shapes.
 *
 * Tool handlers validate client-supplied arguments with Zod before calling
 * the services layer (issue #956): unknown keys (internal service params,
 * userId) are stripped, malformed values are rejected with InvalidParams,
 * and the advertised inputSchema is generated from the same Zod schema.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { McpError, ErrorCode } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db } from "../../src/server/db";
import { eq } from "drizzle-orm";
import { users, feeds, entries, subscriptions, userEntries } from "../../src/server/db/schema";
import {
  createTestEmailSubscription,
  createTestEntry,
  createTestFeed,
  createTestSubscription,
  createTestUser,
  userRow,
} from "./helpers";
import { callMcpTool } from "../utils/mcp";
import { getTools } from "../../src/server/mcp/tools";
import { createMcpServer, toolCallError } from "../../src/server/mcp/server";
import { createApiToken } from "../../src/server/auth/api-token";
import { GET as restHandler } from "../../src/app/api/v1/[...path]/route";

let userId: string;
let otherUserId: string;
let entryId: string;
let pageServer: Server;
let pageUrl: string;
/** The Markdown served at `pageUrl`; tests change it to simulate a revised page. */
let pageBody = "";

function tool(name: string) {
  const found = getTools().find((t) => t.name === name);
  if (!found) throw new Error(`Tool not registered: ${name}`);
  return found;
}

beforeAll(async () => {
  const now = new Date();

  userId = await createTestUser({ emailPrefix: "mcp-tools" });
  otherUserId = await createTestUser({ emailPrefix: "mcp-tools" });
  const feedId = await createTestFeed({
    title: "MCP Tools Test Feed",
    lastFetchedAt: now,
    lastEntriesUpdatedAt: now,
  });
  await createTestSubscription(userId, feedId);
  entryId = await createTestEntry(feedId, { title: "MCP visible entry", userIds: [userId] });

  // Loopback page for save_article (`.env.test` sets ALLOW_PRIVATE_NETWORK_FETCH).
  pageServer = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/markdown; charset=utf-8" });
    res.end(pageBody);
  });
  await new Promise<void>((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
  pageUrl = `http://127.0.0.1:${(pageServer.address() as AddressInfo).port}/report.md`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => pageServer.close(() => resolve()));
  await db.delete(userEntries);
  await db.delete(entries);
  await db.delete(subscriptions);
  await db.delete(feeds);
  await db.delete(users);
});

describe("MCP tool argument validation", () => {
  it("advertises an inputSchema generated from the Zod schema", () => {
    for (const t of getTools()) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.inputSchema.properties).toBeDefined();
    }
    const listSchema = tool("list_entries").inputSchema;
    expect(Object.keys(listSchema.properties)).toContain("limit");
    // Internal service params must not be advertised
    expect(Object.keys(listSchema.properties)).not.toContain("maxLimit");
    expect(Object.keys(listSchema.properties)).not.toContain("userId");
    // Optional args must not be advertised as required.
    expect(tool("get_entry").inputSchema.required).toEqual(["entryId"]);
  });

  it("advertises every tool's annotations to clients", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(await userRow(userId)).connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => [t.name, t.annotations])).toEqual(
        getTools().map((t) => [t.name, t.annotations])
      );
    } finally {
      await client.close();
    }
  });

  it("answers a tool's client error over the protocol with its app code", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createMcpServer(await userRow(userId)).connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);
    try {
      await expect(
        client.callTool({ name: "get_entry", arguments: { entryId: crypto.randomUUID() } })
      ).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
        data: { code: "ENTRY_NOT_FOUND" },
      });
    } finally {
      await client.close();
    }
  });

  it("rejects malformed arguments with InvalidParams", async () => {
    await expect(callMcpTool("get_entry", userId, { entryId: "not-a-uuid" })).rejects.toThrow(
      McpError
    );
    await expect(callMcpTool("get_entry", userId, { entryId: "not-a-uuid" })).rejects.toMatchObject(
      { code: ErrorCode.InvalidParams }
    );
    await expect(callMcpTool("get_entry", userId, {})).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
    });
    await expect(
      callMcpTool("mark_entries_read", userId, { entryIds: [], read: true })
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    await expect(callMcpTool("list_entries", userId, { limit: 1000000 })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
    });
    // Tag colors are rendered into inline styles; the MCP surface must
    // enforce the same hex-format invariant as the tRPC tags router.
    await expect(
      callMcpTool("create_tag", userId, {
        name: "Bad color",
        color: "red;background-image:url(https://attacker.example/x)",
      })
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
  });

  // The REST handler turns on coercion in the input schemas it parses, which
  // the tools share with the tRPC procedures.
  it.each([
    [
      "list_entries",
      "/entries",
      ["uncategorized=false", "unreadOnly=false", "starredOnly=false", "limit=5"],
    ],
    ["count_entries", "/entries/count", ["uncategorized=false", "starredOnly=false"]],
    [
      "list_subscriptions",
      "/subscriptions",
      ["uncategorized=false", "unreadOnly=false", "limit=5"],
    ],
  ])("rejects a string arg in %s even after a REST call", async (name, path, params) => {
    const { token } = await createApiToken(userId, ["mcp"]);
    for (const param of params) {
      const res = await restHandler(
        new Request(`http://localhost:3000/api/v1${path}?${param}`, {
          headers: { authorization: `Bearer ${token}` },
        })
      );
      expect(res.status).toBe(200);
      const [key, value] = param.split("=");
      await expect(callMcpTool(name, userId, { [key]: value })).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
      });
    }
  });

  it("strips unknown keys so internal service params can't be injected", async () => {
    // maxLimit is a Google-Reader-internal override of the 100-row cap; a
    // client-supplied value must be dropped rather than forwarded.
    const result = (await callMcpTool("list_entries", userId, {
      maxLimit: 1000000,
    })) as { items: unknown[] };
    expect(Array.isArray(result.items)).toBe(true);
  });

  it("returns JSON-serializable results with no greaderItemId leak", async () => {
    // Both MCP transports serialize tool results with plain JSON.stringify,
    // which throws on bigint, so the Google Reader serials must stay out of
    // the service entry types.
    const list = (await callMcpTool("list_entries", userId, {})) as {
      items: Array<Record<string, unknown>>;
    };
    expect(list.items.length).toBeGreaterThan(0);
    for (const item of list.items) {
      expect(item).not.toHaveProperty("greaderItemId");
    }
    expect(() => JSON.stringify(list)).not.toThrow();

    const entry = (await callMcpTool("get_entry", userId, { entryId })) as Record<string, unknown>;
    expect(entry).not.toHaveProperty("greaderItemId");
    expect(() => JSON.stringify(entry)).not.toThrow();
  });

  it("uses the authenticated userId, ignoring any userId in args", async () => {
    // The entry is visible to `userId` only. Passing userId in args (the old
    // injection channel) must not switch the acting user.
    const spoofed = (await callMcpTool("list_entries", otherUserId, {
      userId,
    })) as { items: Array<{ id: string }> };
    expect(spoofed.items).toHaveLength(0);

    const legit = (await callMcpTool("list_entries", userId, {})) as {
      items: Array<{ id: string }>;
    };
    expect(legit.items.map((e) => e.id)).toContain(entryId);
  });
});

describe("MCP tool results", () => {
  it("get_entry returns only the requested content version (#2342)", async () => {
    const feedId = await createTestFeed();
    await createTestSubscription(userId, feedId, { fetchFullContent: true });
    const id = await createTestEntry(feedId, {
      userIds: [userId],
      contentOriginal: "<p>original body</p>",
      contentCleaned: "<p>cleaned body</p>",
      fullContentCleaned: "<p>full body</p>",
      fullContentFetchedAt: new Date(),
    });
    const get = async (args: Record<string, unknown>) =>
      (await callMcpTool("get_entry", userId, { entryId: id, ...args })) as Record<string, unknown>;

    const shown = await get({});
    expect(shown.content).toContain("full body");
    const serialized = JSON.stringify(shown);
    expect(serialized).not.toContain("cleaned body");
    expect(serialized).not.toContain("original body");

    expect((await get({ contentVersion: "cleaned" })).content).toContain("cleaned body");
    expect((await get({ contentVersion: "original" })).content).toContain("original body");
  });

  it("orders a collection by set_collection_positions' entryIds, and lists by score", async () => {
    const feedId = await createTestFeed();
    await createTestSubscription(userId, feedId);
    const older = await createTestEntry(feedId, {
      userIds: [userId],
      fetchedAt: new Date("2025-01-01T00:00:00Z"),
    });
    const newer = await createTestEntry(feedId, {
      userIds: [userId],
      fetchedAt: new Date("2025-01-02T00:00:00Z"),
    });
    const { id: collectionId } = (await callMcpTool("create_collection", userId, {
      name: "MCP book",
    })) as { id: string };
    await callMcpTool("add_to_collection", userId, {
      collectionId,
      entryIds: [older, newer],
    });
    const listIds = async (args: Record<string, unknown>) =>
      ((await callMcpTool("list_entries", userId, args)) as { items: { id: string }[] }).items.map(
        (item) => item.id
      );

    await callMcpTool("set_collection_positions", userId, {
      collectionId,
      entryIds: [older, newer],
    });
    expect(await listIds({ subscriptionId: collectionId, sortBy: "position" })).toEqual([
      older,
      newer,
    ]);

    await callMcpTool("set_entry_scores", userId, {
      scores: [
        { entryId: older, score: 2 },
        { entryId: newer, score: 1 },
      ],
    });
    expect(await listIds({ subscriptionId: collectionId, sortBy: "score" })).toEqual([
      older,
      newer,
    ]);
    expect(
      await listIds({ subscriptionId: collectionId, sortBy: "score", sortOrder: "lowest" })
    ).toEqual([newer, older]);

    for (const args of [
      { collectionId },
      { collectionId, entryIds: [older], positions: [{ entryId: older, position: 1 }] },
    ]) {
      await expect(callMcpTool("set_collection_positions", userId, args)).rejects.toMatchObject({
        code: ErrorCode.InvalidParams,
      });
    }
  });

  it("sets scores and a collection's order over REST with an mcp token (#2101)", async () => {
    const feedId = await createTestFeed();
    await createTestSubscription(userId, feedId);
    const first = await createTestEntry(feedId, { userIds: [userId] });
    const second = await createTestEntry(feedId, { userIds: [userId] });
    const othersEntryId = await createTestEntry(await createTestFeed(), {
      userIds: [otherUserId],
    });
    const { token } = await createApiToken(userId, ["mcp"]);
    const rest = (method: "GET" | "POST", path: string, body?: unknown) =>
      restHandler(
        new Request(`http://localhost:3000/api/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      );
    const { subscription } = (await (
      await rest("POST", "/collections", { name: "REST book" })
    ).json()) as { subscription: { id: string } };
    expect(
      (
        await rest("POST", `/collections/${subscription.id}/entries`, {
          entryIds: [first, second],
        })
      ).status
    ).toBe(200);

    const positions = await rest("POST", `/collections/${subscription.id}/positions`, {
      positions: [
        { entryId: first, position: 1 },
        { entryId: second, position: 2 },
        { entryId: othersEntryId, position: 3 },
      ],
    });
    expect(await positions.json()).toEqual({
      changedIds: expect.arrayContaining([first, second]),
      notInCollectionIds: [othersEntryId],
    });

    const scores = await rest("POST", "/entries/scores", {
      scores: [
        { entryId: first, score: 2 },
        { entryId: second, score: 1 },
        { entryId: othersEntryId, score: 3 },
      ],
    });
    expect(await scores.json()).toEqual({
      changed: expect.arrayContaining([
        { entryId: first, score: 2 },
        { entryId: second, score: 1 },
      ]),
      notFoundIds: [othersEntryId],
    });
  });

  it("uploads articles into a collection and deletes them with it", async () => {
    const { id: collectionId } = (await callMcpTool("create_collection", userId, {
      name: "Uploaded book",
    })) as { id: string };
    const chapter = (await callMcpTool("upload_article", userId, {
      content: "Chapter one",
      title: "Chapter 1",
      collectionIds: [collectionId],
    })) as { id: string };

    expect(
      await callMcpTool("delete_collection", userId, {
        collectionId,
        deleteSavedArticles: true,
      })
    ).toEqual({ success: true });

    expect(await db.select().from(entries).where(eq(entries.id, chapter.id))).toEqual([]);
  });

  it("deletes a collection and its saved articles over REST with an mcp token", async () => {
    const { id: collectionId } = (await callMcpTool("create_collection", userId, {
      name: "REST deleted",
    })) as { id: string };
    const chapter = (await callMcpTool("upload_article", userId, {
      content: "Chapter one",
      title: "Chapter 1",
      collectionIds: [collectionId],
    })) as { id: string };
    const { token } = await createApiToken(userId, ["mcp"]);

    const response = await restHandler(
      new Request(
        `http://localhost:3000/api/v1/collections/${collectionId}?deleteSavedArticles=true`,
        { method: "DELETE", headers: { authorization: `Bearer ${token}` } }
      )
    );

    expect(response.status).toBe(200);
    expect(await db.select().from(entries).where(eq(entries.id, chapter.id))).toEqual([]);
  });

  it("returns save results without the article body (#1835)", async () => {
    const result = (await callMcpTool("upload_article", userId, {
      title: "MCP upload",
      content: "# Heading\n\nThe body of the uploaded article.",
      summary: "Short summary",
    })) as Record<string, unknown>;
    expect(result).not.toHaveProperty("contentCleaned");
    expect(result).toMatchObject({ title: "MCP upload", excerpt: "Short summary" });
    expect(result.id).toEqual(expect.any(String));
  });

  it("returns the first upload_article result for a retry with the same key (#2070)", async () => {
    const args = { title: "Retried upload", content: "Body.", idempotencyKey: "agent-retry-1" };
    const first = (await callMcpTool("upload_article", userId, args)) as { id: string };
    const retry = (await callMcpTool("upload_article", userId, args)) as { id: string };

    expect(retry.id).toBe(first.id);
  });

  it("refetches an already-saved URL only when asked, honoring force (#1836)", async () => {
    const paragraph = "A paragraph of the report, long enough to count as real article text. ";
    const content = async (id: string) =>
      ((await callMcpTool("get_entry", userId, { entryId: id })) as { content: string }).content;

    pageBody = `# Report\n\nFirst draft. ${paragraph.repeat(20)}`;
    const original = (await callMcpTool("save_article", userId, { url: pageUrl })) as {
      id: string;
    };

    pageBody = "# Report\n\nRevised.";
    await callMcpTool("save_article", userId, { url: pageUrl });
    expect(await content(original.id)).toContain("First draft.");

    // The guard's hint must reach MCP callers, who can't see the error's cause.
    const rejected = await callMcpTool("save_article", userId, {
      url: pageUrl,
      refetch: true,
    }).then(
      () => undefined,
      (error: unknown) => toolCallError(error, "save_article", userId)
    );
    expect(rejected).toBeInstanceOf(McpError);
    expect(rejected).toMatchObject({ data: { code: "REFETCH_CONTENT_WORSE" } });
    expect((rejected as McpError).message).toContain("force=true");

    const forced = (await callMcpTool("save_article", userId, {
      url: pageUrl,
      refetch: true,
      force: true,
    })) as { id: string };
    expect(forced.id).toBe(original.id);
    expect(await content(original.id)).toContain("Revised.");
  });
});

describe("MCP list_entries spam", () => {
  it("follows the user's showSpam preference, like the other surfaces", async () => {
    const spamUserId = await createTestUser({ emailPrefix: "mcp-tools" });
    const subscriptionId = await createTestEmailSubscription(spamUserId);
    await createTestEntry(subscriptionId, {
      type: "email",
      title: "Spam mail",
      isSpam: true,
      userIds: [spamUserId],
    });
    const listTitles = async () =>
      (
        (await callMcpTool("list_entries", spamUserId, {})) as { items: { title: string }[] }
      ).items.map((item) => item.title);

    expect(await listTitles()).not.toContain("Spam mail");
    await db.update(users).set({ showSpam: true }).where(eq(users.id, spamUserId));
    expect(await listTitles()).toContain("Spam mail");
  });
});
