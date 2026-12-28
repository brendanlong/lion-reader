/**
 * Integration tests for the URL → feed resolution every surface shares
 * (`src/server/services/feed-resolution.ts`, #2513), against loopback servers
 * (`.env.test` sets ALLOW_PRIVATE_NETWORK_FETCH).
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { users } from "../../src/server/db/schema";
import { getAppErrorCode } from "../../src/server/errors";
import { createCaller } from "../../src/server/trpc/root";
import { subscribeToUrl } from "../../src/server/services/subscribe";
import { createAuthContext, createTestUser } from "./helpers";

const RSS = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Probed Feed</title><link>https://example.com/</link>
<item><title>Post</title><link>https://example.com/post</link><guid>post-1</guid></item>
</channel></rss>`;

const HTML_WITHOUT_LINKS = `<!doctype html><html><head><title>A Blog</title></head><body></body></html>`;

const HTML_WITH_LINK = `<!doctype html><html><head><title>A Blog</title>
<link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body></body></html>`;

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let handler: Handler;
let requestedPaths: string[] = [];

const createdUserIds: string[] = [];

async function createCallerForNewUser() {
  const userId = await createTestUser({ emailPrefix: "feed-resolution" });
  createdUserIds.push(userId);
  return { userId, caller: createCaller(await createAuthContext(userId)) };
}

function serve(routes: Record<string, { status?: number; type?: string; body?: string }>): void {
  handler = (req, res) => {
    const route = routes[req.url ?? "/"];
    if (!route) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(route.status ?? 200, { "Content-Type": route.type ?? "text/html" });
    res.end(route.body ?? "");
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    requestedPaths.push(req.url ?? "/");
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  requestedPaths = [];
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const id of createdUserIds) {
    await db.delete(users).where(eq(users.id, id));
  }
});

describe("feed resolution", () => {
  it("finds a feed only at a common path from discover, preview and subscribe alike", async () => {
    serve({
      "/": { body: HTML_WITHOUT_LINKS },
      "/feed": { type: "application/rss+xml", body: RSS },
    });
    const { userId, caller } = await createCallerForNewUser();

    const { feeds } = await caller.feeds.discover({ url: `${baseUrl}/` });
    expect(feeds.map((f) => f.url)).toEqual([`${baseUrl}/feed`]);

    const { feed } = await caller.feeds.preview({ url: `${baseUrl}/` });
    expect(feed.url).toBe(`${baseUrl}/feed`);

    // What Google Reader quickadd and REST POST /subscriptions call.
    const { subscription } = await subscribeToUrl(db, userId, `${baseUrl}/`);
    expect(subscription.url).toBe(`${baseUrl}/feed`);
  });

  it("stops at a 429 on the URL itself instead of probing the site", async () => {
    serve({ "/": { status: 429 }, "/feed": { type: "application/rss+xml", body: RSS } });
    const { caller } = await createCallerForNewUser();

    const error = await caller.feeds.discover({ url: `${baseUrl}/` }).catch((e: unknown) => e);

    expect(getAppErrorCode(error)).toBe("UPSTREAM_RATE_LIMITED");
    expect(requestedPaths).toEqual(["/"]);
  });

  it("stops probing common paths once the site answers 429", async () => {
    serve({
      "/": { body: HTML_WITHOUT_LINKS },
      "/feed": { status: 429 },
      "/blog/feed": { type: "application/rss+xml", body: RSS },
    });
    const { caller } = await createCallerForNewUser();

    const error = await caller.feeds.preview({ url: `${baseUrl}/` }).catch((e: unknown) => e);

    expect(getAppErrorCode(error)).toBe("UPSTREAM_RATE_LIMITED");
    expect(requestedPaths).not.toContain("/blog/feed");
  });

  it("fetches an HTML page once when discovering the feeds it links", async () => {
    serve({
      "/": { body: HTML_WITH_LINK },
      "/feed.xml": { type: "application/rss+xml", body: RSS },
    });
    const { caller } = await createCallerForNewUser();

    const { feeds } = await caller.feeds.discover({ url: `${baseUrl}/` });

    expect(feeds.map((f) => f.url)).toEqual([`${baseUrl}/feed.xml`]);
    expect(requestedPaths).toEqual(["/"]);
  });

  it("previews a feed found by probing without fetching it again", async () => {
    serve({
      "/": { body: HTML_WITHOUT_LINKS },
      "/feed": { type: "application/rss+xml", body: RSS },
    });
    const { caller } = await createCallerForNewUser();

    await caller.feeds.preview({ url: `${baseUrl}/` });

    expect(requestedPaths.filter((path) => path === "/feed")).toHaveLength(1);
  });

  it("takes a feed served as text/html as the feed, not a page to probe from", async () => {
    serve({
      "/category/news.xml": { type: "text/html", body: RSS },
      "/feed": { type: "application/rss+xml", body: RSS },
    });
    const { caller } = await createCallerForNewUser();

    const { feed } = await caller.feeds.preview({ url: `${baseUrl}/category/news.xml` });

    expect(feed.url).toBe(`${baseUrl}/category/news.xml`);
    expect(requestedPaths).toEqual(["/category/news.xml"]);
  });
});
