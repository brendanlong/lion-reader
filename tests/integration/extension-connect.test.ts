/**
 * The browser extension's token is minted only by /extension/connect's Connect
 * button, a tRPC POST (#2210). Any site can send a signed-in user's browser a
 * top-level GET with the SameSite=Lax session cookie, or a cross-site POST
 * without it; neither may mint a token. The pages themselves are covered by
 * `tests/e2e/extension-connect.spec.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { apiTokens, users } from "../../src/server/db/schema";
import { createSession } from "../../src/server/auth/session";
import { API_TOKEN_SCOPES, createApiToken } from "../../src/server/auth/api-token";
import { GET as trpcGet, POST as trpcPost } from "../../src/app/api/trpc/[trpc]/route";
import { createTestUser } from "./helpers";

const CREATE_URL = "http://localhost/api/trpc/apiTokens.create";
const INPUT = { name: "Browser Extension", scopes: [API_TOKEN_SCOPES.SAVED_WRITE] };

let userId: string;
let cookie: string;

beforeAll(async () => {
  userId = await createTestUser({ emailPrefix: "extension-connect" });
  cookie = `session=${(await createSession(db, { userId })).token}`;
});

afterAll(async () => {
  await db.delete(users).where(eq(users.id, userId));
});

function post(headers: Record<string, string>): NextRequest {
  return new NextRequest(CREATE_URL, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ json: INPUT }),
  });
}

async function tokenCount(): Promise<number> {
  return (await db.select().from(apiTokens).where(eq(apiTokens.userId, userId))).length;
}

describe("minting the extension's token (#2210)", () => {
  it("refuses a GET even with the session cookie, as a cross-site link sends it", async () => {
    const before = await tokenCount();
    const input = encodeURIComponent(JSON.stringify({ json: INPUT }));

    const response = await trpcGet(
      new NextRequest(`${CREATE_URL}?input=${input}`, { headers: { cookie } })
    );

    expect(response.status).toBe(405);
    expect(await tokenCount()).toBe(before);
  });

  it("refuses a POST without the session cookie, as a cross-site form sends it", async () => {
    const before = await tokenCount();

    const response = await trpcPost(post({}));

    expect(response.status).toBe(401);
    expect(await tokenCount()).toBe(before);
  });

  it("refuses the extension's own token, so a leaked one can't mint more", async () => {
    const { token } = await createApiToken(userId, [API_TOKEN_SCOPES.SAVED_WRITE]);
    const before = await tokenCount();

    const response = await trpcPost(post({ authorization: `Bearer ${token}` }));

    expect(response.status).toBe(403);
    expect(await tokenCount()).toBe(before);
  });

  it("mints a save-only token on a same-origin POST with the session", async () => {
    const before = await tokenCount();

    const response = await trpcPost(post({ cookie }));

    expect(response.status).toBe(200);
    const rows = await db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.userId, userId))
      .orderBy(apiTokens.id);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)!.scopes).toEqual([API_TOKEN_SCOPES.SAVED_WRITE]);
  });
});
