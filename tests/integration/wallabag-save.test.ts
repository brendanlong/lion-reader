/**
 * The Wallabag POST /entries response: the saved entry as GET returns it, so
 * its body is the read path's sanitized one (#2209) and it reflects the
 * request's own archive flag.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { users } from "../../src/server/db/schema";
import { OAUTH_SCOPES } from "../../src/server/oauth/utils";
import { POST as saveEntry } from "../../src/app/api/wallabag/api/entries/route";
import { createTestOAuthTokens, createTestUser } from "./helpers";

const ARTICLE =
  "<!DOCTYPE html><html><head><title>Wallabag Save</title></head><body><article>" +
  "<h1>Wallabag Save</h1><p>This article has enough words for Readability to treat it " +
  "as real content, so the save pipeline produces a cleaned body for the response.</p>" +
  '<p><img src="/pic.png" onerror="alert(1)"> A captioned picture.</p>' +
  "</article></body></html>";

let server: Server;
let baseUrl: string;
const createdUserIds: string[] = [];

beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(ARTICLE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const id of createdUserIds) {
    await db.delete(users).where(eq(users.id, id));
  }
});

async function token(): Promise<string> {
  const userId = await createTestUser({ emailPrefix: "wallabag-save" });
  createdUserIds.push(userId);
  const { accessToken } = await createTestOAuthTokens({
    clientId: "wallabag",
    userId,
    scopes: [OAUTH_SCOPES.READER_FULL_ACCESS],
  });
  return accessToken;
}

describe("POST /api/entries", () => {
  it("answers with the sanitized body and the state the request set", async () => {
    const res = await saveEntry(
      new Request("https://example.com/api/wallabag/api/entries", {
        method: "POST",
        headers: {
          authorization: `Bearer ${await token()}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ url: `${baseUrl}/article`, archive: "1" }).toString(),
      })
    );

    expect(res.status).toBe(200);
    const saved = (await res.json()) as { content: string; is_archived: number };
    expect(saved.content).toContain("enough words for Readability");
    expect(saved.content).toContain("<img");
    expect(saved.content).not.toContain("onerror");
    expect(saved.is_archived).toBe(1);
  });
});
