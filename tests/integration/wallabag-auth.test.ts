/**
 * Integration tests for Wallabag API authentication + scope enforcement.
 *
 * The Wallabag surface exposes the full reader API (list/read/mutate/delete
 * entries + tags), so it mints and requires the `reader:full-access` OAuth
 * scope. A token that authenticates but lacks that scope (e.g. a `saved:write`
 * save-only credential, or an `mcp` token) must be rejected with 403 — this is
 * what stops a narrow scope from being replayed for full library access.
 *
 * See issue #1022.
 */

import { describe, it, expect, afterAll, vi } from "vitest";
import * as argon2 from "argon2";
import { inArray } from "drizzle-orm";
import { db } from "../../src/server/db";
import { oauthClients, users } from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { revokeUserClientTokens } from "../../src/server/oauth/grants";
import { rotateRefreshToken, validateAccessToken } from "../../src/server/oauth/service";
import { requireAuth, passwordGrant } from "../../src/server/wallabag/auth";
import { WALLABAG_CLIENT_ID } from "../../src/server/wallabag/client";
import { OAUTH_SCOPES } from "../../src/server/oauth/utils";
import { APP_CLIENT_ID, getAppResourceIdentifier } from "../../src/server/oauth/app-client";
import { getResourceIdentifier } from "../../src/server/oauth/config";
import { POST as tokenEndpoint } from "../../src/app/api/wallabag/oauth/v2/token/route";
import { createCaller } from "../../src/server/trpc/root";
import {
  createAuthContext,
  createTestOAuthClient,
  createTestUser,
  createTestOAuthTokens,
} from "./helpers";

const createdUserIds: string[] = [];
const createdClientIds: string[] = [];

/**
 * A confirmed user. Pass `password` when the test signs in through the password
 * grant, which needs a hash it can actually verify.
 */
async function createUser(password?: string): Promise<{ id: string; email: string }> {
  const id = generateUuidv7();
  const email = `wallabag-${id}@test.com`;
  await createTestUser({
    id,
    email,
    passwordHash: password ? await argon2.hash(password) : "test-hash",
  });
  createdUserIds.push(id);
  return { id, email };
}

async function mintToken(userId: string, scopes: string[]): Promise<string> {
  const tokens = await createTestOAuthTokens({ clientId: "wallabag", userId, scopes });
  return tokens.accessToken;
}

function bearerRequest(token: string | null): Request {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  return new Request("https://example.com/api/wallabag/api/user", { headers });
}

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  if (createdClientIds.length > 0) {
    await db.delete(oauthClients).where(inArray(oauthClients.clientId, createdClientIds));
  }
});

describe("Wallabag requireAuth scope enforcement", () => {
  it("accepts a reader:full-access token", async () => {
    const user = await createUser();
    const token = await mintToken(user.id, [OAUTH_SCOPES.READER_FULL_ACCESS]);

    const result = await requireAuth(bearerRequest(token));

    expect(result).not.toBeInstanceOf(Response);
    if (result instanceof Response) throw new Error("unreachable");
    expect(result.id).toBe(user.id);
    expect(result.email).toBe(user.email);
  });

  it("rejects a saved:write-only token with 403 insufficient_scope", async () => {
    const user = await createUser();
    const token = await mintToken(user.id, [OAUTH_SCOPES.SAVED_WRITE]);

    const result = await requireAuth(bearerRequest(token));

    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error("unreachable");
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ error: "insufficient_scope" });
  });

  it("rejects an mcp-scoped token with 403 (audience/scope confinement)", async () => {
    const user = await createUser();
    const token = await mintToken(user.id, [OAUTH_SCOPES.MCP]);

    const result = await requireAuth(bearerRequest(token));

    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error("unreachable");
    expect(result.status).toBe(403);
  });

  // Scopes don't say which API a token is for: any registered client may ask
  // for reader:full-access, so only the Wallabag client's tokens are accepted.
  it.each([
    {
      issuer: "an MCP client",
      clientId: async () => {
        const clientId = await createTestOAuthClient({ scopes: [OAUTH_SCOPES.READER_FULL_ACCESS] });
        createdClientIds.push(clientId);
        return clientId;
      },
      resource: getResourceIdentifier,
    },
    {
      issuer: "the native app",
      clientId: async () => APP_CLIENT_ID,
      resource: getAppResourceIdentifier,
    },
  ])(
    "rejects a reader:full-access token issued to $issuer with 401",
    async ({ clientId, resource }) => {
      const user = await createUser();
      const { accessToken } = await createTestOAuthTokens({
        clientId: await clientId(),
        userId: user.id,
        scopes: [OAUTH_SCOPES.READER_FULL_ACCESS],
        resource: resource(),
      });

      const result = await requireAuth(bearerRequest(accessToken));

      expect(result).toBeInstanceOf(Response);
      if (!(result instanceof Response)) throw new Error("unreachable");
      expect(result.status).toBe(401);
    }
  );

  it("rejects a reader:full-access token for an unconfirmed user with 403", async () => {
    const id = generateUuidv7();
    const email = `wallabag-unconfirmed-${id}@test.com`;
    await db.insert(users).values({
      id,
      email,
      passwordHash: "test-hash",
      // No tos/privacy/EU agreement — signup not confirmed.
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    createdUserIds.push(id);

    const token = await mintToken(id, [OAUTH_SCOPES.READER_FULL_ACCESS]);
    const result = await requireAuth(bearerRequest(token));

    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error("unreachable");
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ error: "access_denied" });
  });

  it("returns 401 for a missing token", async () => {
    const result = await requireAuth(bearerRequest(null));
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error("unreachable");
    expect(result.status).toBe(401);
  });

  it("returns 401 for an invalid token", async () => {
    const result = await requireAuth(bearerRequest("not-a-real-token"));
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error("unreachable");
    expect(result.status).toBe(401);
  });
});

describe("Wallabag passwordGrant", () => {
  it("mints a reader:full-access token that requireAuth accepts", async () => {
    const password = "correct-horse-battery-staple";
    const user = await createUser(password);

    const grant = await passwordGrant(user.email, password);
    expect(grant).not.toBeNull();
    if (!grant) throw new Error("unreachable");

    // The minted access token carries reader:full-access...
    const tokenData = await validateAccessToken(grant.access_token);
    expect(tokenData?.scopes).toContain(OAUTH_SCOPES.READER_FULL_ACCESS);

    // ...and is accepted by requireAuth.
    const result = await requireAuth(bearerRequest(grant.access_token));
    expect(result).not.toBeInstanceOf(Response);
  });

  it("returns null for a wrong password", async () => {
    const user = await createUser("the-right-password");
    const grant = await passwordGrant(user.email, "the-wrong-password");
    expect(grant).toBeNull();
  });
});

/**
 * A form POST to the token endpoint from a fresh client IP, so the strict
 * per-IP bucket never throttles one test on behalf of another.
 */
function tokenRequest(params: Record<string, string>): Request {
  const ip = `10.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}.${Math.floor(Math.random() * 256)}`;
  return new Request("https://example.com/api/wallabag/oauth/v2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "fly-client-ip": ip,
    },
    body: new URLSearchParams(params).toString(),
  });
}

describe("Wallabag token endpoint client_id pinning", () => {
  const password = "correct-horse-battery-staple";

  it("accepts client_id=wallabag and mints tokens under the wallabag client", async () => {
    const user = await createUser(password);

    const response = await tokenEndpoint(
      tokenRequest({
        grant_type: "password",
        client_id: "wallabag",
        client_secret: "wallabag",
        username: user.email,
        password,
      })
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { access_token: string; refresh_token: string };
    expect((await validateAccessToken(body.access_token))?.clientId).toBe(WALLABAG_CLIENT_ID);
  });

  it("accepts a request with no client_id", async () => {
    const user = await createUser(password);

    const response = await tokenEndpoint(
      tokenRequest({ grant_type: "password", username: user.email, password })
    );

    expect(response.status).toBe(200);
  });

  it("rejects a password grant under another client_id with invalid_client", async () => {
    const user = await createUser(password);

    const response = await tokenEndpoint(
      tokenRequest({
        grant_type: "password",
        client_id: "some-mcp-client",
        username: user.email,
        password,
      })
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "invalid_client" });
  });

  it("refuses to rotate another client's refresh token", async () => {
    // The attack: a stolen MCP refresh token presented here with its own
    // client_id would otherwise be rotated with no client secret and no consent
    // re-check.
    const user = await createUser();
    const victimClientId = "confidential-mcp-client";
    const victim = await createTestOAuthTokens({
      clientId: victimClientId,
      userId: user.id,
      scopes: [OAUTH_SCOPES.MCP],
    });

    const response = await tokenEndpoint(
      tokenRequest({
        grant_type: "refresh_token",
        client_id: victimClientId,
        refresh_token: victim.refreshToken,
      })
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "invalid_client" });

    // Omitting client_id pins to the wallabag client, which doesn't own it.
    const pinned = await tokenEndpoint(
      tokenRequest({ grant_type: "refresh_token", refresh_token: victim.refreshToken })
    );
    expect(pinned.status).toBe(401);

    // The victim's chain is untouched.
    expect(await validateAccessToken(victim.accessToken)).not.toBeNull();
    expect(await rotateRefreshToken(victim.refreshToken, victimClientId)).not.toBeNull();
  });

  it("rotates a wallabag refresh token", async () => {
    const user = await createUser();
    const tokens = await createTestOAuthTokens({
      clientId: WALLABAG_CLIENT_ID,
      userId: user.id,
      scopes: [OAUTH_SCOPES.READER_FULL_ACCESS],
    });

    const response = await tokenEndpoint(
      tokenRequest({
        grant_type: "refresh_token",
        client_id: "wallabag",
        client_secret: "wallabag",
        refresh_token: tokens.refreshToken,
      })
    );

    expect(response.status).toBe(200);
  });
});

describe("oauthGrants.revokeWallabag", () => {
  it("signs out the caller's Wallabag apps only", async () => {
    const user = await createUser();
    const bystander = await createUser();
    const mine = await createTestOAuthTokens({
      clientId: WALLABAG_CLIENT_ID,
      userId: user.id,
      scopes: [OAUTH_SCOPES.READER_FULL_ACCESS],
    });
    const mcp = await createTestOAuthTokens({
      clientId: "some-mcp-client",
      userId: user.id,
      scopes: [OAUTH_SCOPES.MCP],
    });
    const theirs = await createTestOAuthTokens({
      clientId: WALLABAG_CLIENT_ID,
      userId: bystander.id,
      scopes: [OAUTH_SCOPES.READER_FULL_ACCESS],
    });

    const caller = createCaller(await createAuthContext(user.id));
    await expect(caller.oauthGrants.revokeWallabag()).resolves.toEqual({ success: true });

    expect(await validateAccessToken(mine.accessToken)).toBeNull();
    expect(await rotateRefreshToken(mine.refreshToken, WALLABAG_CLIENT_ID)).toBeNull();
    expect(await validateAccessToken(mcp.accessToken)).not.toBeNull();
    expect(await validateAccessToken(theirs.accessToken)).not.toBeNull();
  });
});

describe("oauthGrants.getWallabag", () => {
  it("reports the caller's last Wallabag use until they sign out", async () => {
    const user = await createUser();
    const bystander = await createUser();
    const caller = createCaller(await createAuthContext(user.id));
    const bystanderCaller = createCaller(await createAuthContext(bystander.id));

    // Another user's Wallabag use and the caller's other apps don't count.
    await validateAccessToken(await mintToken(bystander.id, [OAUTH_SCOPES.READER_FULL_ACCESS]));
    const mcp = await createTestOAuthTokens({
      clientId: "some-mcp-client",
      userId: user.id,
      scopes: [OAUTH_SCOPES.MCP],
    });
    await validateAccessToken(mcp.accessToken);
    await expect
      .poll(async () => (await bystanderCaller.oauthGrants.getWallabag()).lastUsedAt)
      .toBeInstanceOf(Date);
    await expect
      .poll(async () => (await caller.oauthGrants.list())[0]?.lastUsedAt)
      .toBeInstanceOf(Date);
    expect(await caller.oauthGrants.getWallabag()).toEqual({ lastUsedAt: null });

    await validateAccessToken(await mintToken(user.id, [OAUTH_SCOPES.READER_FULL_ACCESS]));
    await expect
      .poll(async () => (await caller.oauthGrants.getWallabag()).lastUsedAt)
      .toBeInstanceOf(Date);

    await caller.oauthGrants.revokeWallabag();
    expect(await caller.oauthGrants.getWallabag()).toEqual({ lastUsedAt: null });
  });
});

describe("refresh token revoked without rotation", () => {
  it("is refused without a reuse-detection alarm", async () => {
    const user = await createUser();
    const tokens = await createTestOAuthTokens({
      clientId: WALLABAG_CLIENT_ID,
      userId: user.id,
      scopes: [OAUTH_SCOPES.READER_FULL_ACCESS],
    });
    // Signed out by a password change.
    await revokeUserClientTokens(user.id, WALLABAG_CLIENT_ID);

    const warn = vi.spyOn(console, "warn");
    try {
      expect(await rotateRefreshToken(tokens.refreshToken, WALLABAG_CLIENT_ID)).toBeNull();
      const logged = warn.mock.calls.map((args) => String(args[0]));
      expect(logged.some((line) => line.includes("reuse detected"))).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});
