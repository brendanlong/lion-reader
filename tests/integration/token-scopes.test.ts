/**
 * Integration tests for API token scope enforcement in tRPC.
 *
 * Verifies that scoped API tokens are restricted to the endpoints their scope
 * grants (the MCP tool surface for `mcp`, saving for `saved:write`), while
 * account-management / non-MCP endpoints are session-only. Browser sessions
 * retain full access.
 *
 * See issue #870: scoped tokens previously got a full-access synthetic session.
 */

import { describe, it, expect, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { users } from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { createCaller } from "../../src/server/trpc/root";
import type { Context } from "../../src/server/trpc/context";
import type { ApiTokenScope } from "../../src/server/auth/api-token";
import { TRPCError } from "@trpc/server";
import { createAuthContext, createTestUser, createUnauthContext } from "./helpers";

const createdUserIds: string[] = [];

async function createUser(): Promise<string> {
  const userId = await createTestUser({ emailPrefix: "scope" });
  createdUserIds.push(userId);
  return userId;
}

/**
 * An API-token context carries the same synthetic session a browser gets (that's
 * what `createContext` builds for tokens); only `authType` and `scopes` differ,
 * which is exactly what the scope gate is supposed to key off.
 */
async function createTokenContext(userId: string, scopes: ApiTokenScope[]): Promise<Context> {
  return { ...(await createAuthContext(userId)), authType: "api_token", scopes };
}

async function expectForbidden(promise: Promise<unknown>): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code: "FORBIDDEN" });
  // Sanity-check it's actually a TRPCError, not some other rejection.
  await promise.catch((err) => {
    expect(err).toBeInstanceOf(TRPCError);
  });
}

/**
 * Asserts the promise rejects with a non-FORBIDDEN TRPCError code, which proves
 * the scope gate let the request through (it failed later, e.g. on input
 * validation or a missing record, not on authorization).
 */
async function expectPassedScopeGate(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
  expect(code).not.toBe("FORBIDDEN");
}

afterAll(async () => {
  for (const userId of createdUserIds) {
    await db.delete(users).where(eq(users.id, userId));
  }
});

describe("API token scope enforcement", () => {
  describe("mcp-scoped token", () => {
    it("can access MCP-surface endpoints (entries.list, tags.list)", async () => {
      const userId = await createUser();
      const caller = createCaller(await createTokenContext(userId, ["mcp"]));

      await expect(caller.entries.list({})).resolves.toBeDefined();
      await expect(caller.tags.list()).resolves.toBeDefined();
    });

    it("can set subscription tags, like the set_subscription_tags tool (#1843)", async () => {
      const userId = await createUser();
      const caller = createCaller(await createTokenContext(userId, ["mcp"]));

      await expectPassedScopeGate(
        caller.subscriptions.setTags({ id: generateUuidv7(), tagIds: [] }),
        "NOT_FOUND"
      );
    });

    it("cannot access session-only endpoints (sessions, grants)", async () => {
      const userId = await createUser();
      const caller = createCaller(await createTokenContext(userId, ["mcp"]));

      await expectForbidden(caller.users["me.sessions"]());
      // Grant management especially: a token must not be able to enumerate or
      // revoke grants, least of all the one it was issued under (#1520).
      await expectForbidden(caller.oauthGrants.list());
      await expectForbidden(caller.oauthGrants.revoke({ clientId: "any" }));
      await expectForbidden(caller.oauthGrants.getWallabag());
      await expectForbidden(caller.oauthGrants.revokeWallabag());
    });
  });

  describe("saved:write-only token", () => {
    it("cannot access mcp-scoped endpoints", async () => {
      const userId = await createUser();
      const caller = createCaller(await createTokenContext(userId, ["saved:write"]));

      await expectForbidden(caller.entries.list({}));
      await expectForbidden(caller.tags.list());
    });
  });

  describe("token with no scopes", () => {
    it("cannot access mcp-scoped endpoints", async () => {
      const userId = await createUser();
      const caller = createCaller(await createTokenContext(userId, []));

      await expectForbidden(caller.entries.list({}));
    });
  });

  describe("saved-article endpoints (any-of scope behavior)", () => {
    // saved.save accepts saved:write OR mcp. We use an invalid URL so the call
    // fails input validation (BAD_REQUEST) *after* the scope gate, proving the
    // gate allowed the request without performing a real network fetch.
    it("saved.save accepts both saved:write and mcp tokens", async () => {
      const writeUser = await createUser();
      const mcpUser = await createUser();
      const writeCaller = createCaller(await createTokenContext(writeUser, ["saved:write"]));
      const mcpCaller = createCaller(await createTokenContext(mcpUser, ["mcp"]));

      await expectPassedScopeGate(writeCaller.saved.save({ url: "not-a-url" }), "BAD_REQUEST");
      await expectPassedScopeGate(mcpCaller.saved.save({ url: "not-a-url" }), "BAD_REQUEST");
    });

    it("saved.save rejects a token with no scopes", async () => {
      const userId = await createUser();
      const caller = createCaller(await createTokenContext(userId, []));

      await expectForbidden(caller.saved.save({ url: "not-a-url" }));
    });

    // saved.delete requires a reader scope. A non-existent id yields NOT_FOUND for
    // an mcp token (gate passed) but FORBIDDEN for a saved:write-only token.
    it("saved.delete requires a reader scope; saved:write is rejected", async () => {
      const mcpUser = await createUser();
      const writeUser = await createUser();
      const mcpCaller = createCaller(await createTokenContext(mcpUser, ["mcp"]));
      const writeCaller = createCaller(await createTokenContext(writeUser, ["saved:write"]));

      await expectPassedScopeGate(mcpCaller.saved.delete({ id: generateUuidv7() }), "NOT_FOUND");
      await expectForbidden(writeCaller.saved.delete({ id: generateUuidv7() }));
    });
  });

  describe("feeds.preview / feeds.discover / subscriptions.create", () => {
    // These trigger outbound fetches (issue #951), so they're closed to
    // anonymous callers, and to tokens other than the native app's
    // (`reader:full-access`, app-api.test.ts), at the auth gate, before any fetch.
    it("rejects unauthenticated callers", async () => {
      const caller = createCaller(createUnauthContext());

      await expect(
        caller.feeds.preview({ url: "https://example.com/feed.xml" })
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      await expect(caller.feeds.discover({ url: "https://example.com/" })).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
    });

    it("rejects API tokens, whatever their scope", async () => {
      for (const scopes of [["mcp"], ["saved:write"]] satisfies ApiTokenScope[][]) {
        const userId = await createUser();
        const caller = createCaller(await createTokenContext(userId, scopes));

        await expectForbidden(caller.feeds.preview({ url: "https://example.com/feed.xml" }));
        await expectForbidden(caller.subscriptions.create({ url: "https://example.com/feed.xml" }));
        await expectForbidden(caller.feeds.discover({ url: "https://example.com/" }));
      }
    });

    it("lets a browser session through", async () => {
      const userId = await createUser();
      const caller = createCaller(await createAuthContext(userId));

      // An invalid URL fails validation after the gate, so nothing is fetched.
      await expectPassedScopeGate(caller.feeds.preview({ url: "not-a-url" }), "BAD_REQUEST");
      await expectPassedScopeGate(caller.subscriptions.create({ url: "not-a-url" }), "BAD_REQUEST");
      await expectPassedScopeGate(caller.feeds.discover({ url: "not-a-url" }), "BAD_REQUEST");
    });
  });

  describe("browser session", () => {
    it("retains full access to both mcp-surface and session-only endpoints", async () => {
      const userId = await createUser();
      const caller = createCaller(await createAuthContext(userId));

      await expect(caller.entries.list({})).resolves.toBeDefined();
      await expect(caller.users["me.sessions"]()).resolves.toBeDefined();
    });
  });
});
