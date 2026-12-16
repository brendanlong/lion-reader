/**
 * Integration tests for Apple OAuth flow.
 *
 * These tests use real Redis state storage and real id_token verification.
 * The Apple API responses are mocked since we don't control that external
 * service.
 *
 * Apple-specific considerations tested:
 * - The email comes only from the verified id_token, never the posted `user` value
 * - JWT id_token verification for user info
 */

import { describe, it, expect, beforeEach, afterAll, vi, beforeAll, afterEach } from "vitest";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { db } from "../../src/server/db";
import { sessions, oauthAccounts } from "../../src/server/db/schema";
import { getRedisClient } from "../../src/server/redis";
import { NextRequest } from "next/server";
import {
  OAUTH_STATE_COOKIE_NAME,
  OAUTH_STATE_TTL_SECONDS,
} from "../../src/server/auth/oauth/state-cookie";
import { createTestUser, deleteUsers } from "./helpers";

const redis = getRedisClient()!;

// Default mock Apple user info (embedded in JWT)
const mockAppleUserSub = "apple-user-123.abc.def";
const mockAppleEmail = "test@example.com";
const APPLE_ISSUER = "https://appleid.apple.com";
const APPLE_AUD = "test-apple-client-id";
const APPLE_KID = "test-key";

// The signed id_token Apple's stubbed token endpoint returns. Set (with a real signature
// over a test key) in beforeEach; individual tests overwrite it to exercise the real
// verification path (bad signature / issuer / audience / expiry).
const appleMock = { idToken: "" };

// A real RSA key that "Apple" signs id_tokens with; its public half is served from
// a stubbed JWKS endpoint so jose's signature verification runs for real.
let testPrivateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
// A second key NOT in the JWKS — used to forge a bad-signature token.
let wrongPrivateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let realFetch: typeof globalThis.fetch;

/** Runs both halves of a callback: consume the state, then exchange the code. */
async function validateAppleCallback(code: string, state: string) {
  const { beginAppleCallback } = await import("../../src/server/auth/oauth/apple");
  const pending = await beginAppleCallback(state);
  return { flow: pending.flow, identity: await pending.complete(code) };
}

/** Starts a sign-in flow and returns its state. */
async function startSignIn(): Promise<string> {
  const { createAppleAuthUrl } = await import("../../src/server/auth/oauth/apple");
  return (await createAppleAuthUrl()).state;
}

interface SignOverrides {
  iss?: string;
  aud?: string;
  exp?: number;
  sub?: string;
  email?: string;
  emailVerified?: string;
}

async function signAppleIdToken(
  overrides: SignOverrides = {},
  key: () => typeof testPrivateKey = () => testPrivateKey
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    email: overrides.email ?? mockAppleEmail,
    email_verified: overrides.emailVerified ?? "true",
    is_private_email: "false",
    auth_time: now,
    nonce_supported: true,
  })
    .setProtectedHeader({ alg: "RS256", kid: APPLE_KID })
    .setIssuer(overrides.iss ?? APPLE_ISSUER)
    .setAudience(overrides.aud ?? APPLE_AUD)
    .setSubject(overrides.sub ?? mockAppleUserSub)
    .setIssuedAt(now)
    .setExpirationTime(overrides.exp ?? now + 3600)
    .sign(key());
}

describe("Apple OAuth", () => {
  // Setup environment for Apple OAuth
  beforeAll(async () => {
    process.env.APPLE_CLIENT_ID = APPLE_AUD;
    process.env.APPLE_TEAM_ID = "test-team-id";
    process.env.APPLE_KEY_ID = "test-key-id";
    // Mock private key in PEM format
    process.env.APPLE_PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgevZzL1gdAFr88hb2
OF/2NxApJCzGCEDdfSp6VQO30hyhRANCAAQRWz+jn65BtOMvdyHKcvjBeBSDZH2r
1RTwjmYSi9R/zpBnuQ4EiMnCqfMPWiZqB4QdbAd0E7oH50VpuZ1P087G
-----END PRIVATE KEY-----`;
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";

    // Generate a real signing key and serve its public half from a stubbed Apple
    // JWKS endpoint, so jose's signature verification runs against a known key.
    const keyPair = await generateKeyPair("RS256", { extractable: true });
    testPrivateKey = keyPair.privateKey;
    const publicJwk = await exportJWK(keyPair.publicKey);
    publicJwk.kid = APPLE_KID;
    publicJwk.alg = "RS256";
    publicJwk.use = "sig";
    const jwks = { keys: [publicJwk] };

    const wrongPair = await generateKeyPair("RS256", { extractable: true });
    wrongPrivateKey = wrongPair.privateKey;

    realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        input instanceof URL ? input.href : input instanceof Request ? input.url : String(input);
      if (url.includes("appleid.apple.com/auth/keys")) {
        return Promise.resolve(
          new Response(JSON.stringify(jwks), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        );
      }
      // Stub Apple's token endpoint at the HTTP boundary so the real OAuth client (and
      // its own id_token claim checks) stay under test.
      if (url.startsWith("https://appleid.apple.com/auth/token")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: "mock-apple-access-token",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "mock-apple-refresh-token",
              id_token: appleMock.idToken,
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )
        );
      }
      return realFetch(input, init);
    });
  });

  afterAll(() => {
    delete process.env.APPLE_CLIENT_ID;
    delete process.env.APPLE_TEAM_ID;
    delete process.env.APPLE_KEY_ID;
    delete process.env.APPLE_PRIVATE_KEY;
    vi.unstubAllGlobals();
  });

  async function cleanup(): Promise<void> {
    await db.delete(sessions);
    await db.delete(oauthAccounts);
    await deleteUsers();
  }

  beforeEach(async () => {
    // Default to a valid, correctly-signed id_token; negative tests overwrite it.
    appleMock.idToken = await signAppleIdToken();
    await cleanup();
    // Clear Redis Apple OAuth state
    const keys = await redis.keys("oauth:apple:state:*");
    if (keys.length > 0) {
      await redis.del(...keys);
    }
  });

  // Clean up after all tests
  afterAll(cleanup);

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("createAppleAuthUrl", () => {
    it("generates authorization URL and stores state", async () => {
      const { createAppleAuthUrl } = await import("../../src/server/auth/oauth/apple");

      const result = await createAppleAuthUrl();

      const url = new URL(result.url);
      expect(url.origin).toBe("https://appleid.apple.com");
      expect(url.searchParams.get("state")).toBe(result.state);
      // Apple requires form_post when name/email scopes are requested
      expect(url.searchParams.get("response_mode")).toBe("form_post");
      expect(url.searchParams.get("scope")).toBe("name email");
      expect(result.state).not.toBe("");

      // Verify state is stored in Redis (stored as JSON with optional inviteToken)
      const storedState = await redis.get(`oauth:apple:state:${result.state}`);
      expect(storedState).not.toBeNull();
      const stateData = JSON.parse(storedState!);
      expect(stateData).toEqual({});
    });

    it("stores the sign-in's return path alongside the state", async () => {
      const { createAppleAuthUrl } = await import("../../src/server/auth/oauth/apple");

      const result = await createAppleAuthUrl({ returnPath: "/extension/connect" });

      const storedState = await redis.get(`oauth:apple:state:${result.state}`);
      expect(JSON.parse(storedState!)).toEqual({ returnPath: "/extension/connect" });
    });
  });

  describe("validateAppleCallback", () => {
    it("validates callback and returns user info from JWT", async () => {
      const { createAppleAuthUrl } = await import("../../src/server/auth/oauth/apple");

      // First create auth URL to store state
      const { state } = await createAppleAuthUrl();

      // Now validate the callback
      const result = await validateAppleCallback("mock-auth-code", state);

      expect(result.identity).toMatchObject({
        providerAccountId: mockAppleUserSub,
        email: mockAppleEmail,
        emailVerified: true,
        accessToken: "mock-apple-access-token",
        refreshToken: "mock-apple-refresh-token",
      });

      // State should be consumed (deleted)
      const storedState = await redis.get(`oauth:apple:state:${state}`);
      expect(storedState).toBeNull();
    });

    it("takes the email only from the id_token, never the posted user value", async () => {
      const { POST } = await import("../../src/app/api/v1/auth/oauth/apple/callback/route");
      await createTestUser({ email: "victim@example.com" });

      // A first authorization whose id_token has no email: the client-posted `user`
      // form value must not supply one, or it would pick the account to link into.
      appleMock.idToken = await signAppleIdToken({ email: "" });
      const state = await startSignIn();
      const form = new FormData();
      form.set("code", "mock-auth-code");
      form.set("state", state);
      form.set("user", JSON.stringify({ email: "victim@example.com" }));

      const response = await POST(
        new NextRequest("http://localhost:3000/api/v1/auth/oauth/apple/callback", {
          method: "POST",
          body: form,
          headers: { cookie: `${OAUTH_STATE_COOKIE_NAME}=${state}` },
        })
      );

      expect(response.status).toBe(303);
      expect(new URL(response.headers.get("location")!).search).toBe("?error=callback_failed");
      expect(await db.select().from(oauthAccounts)).toHaveLength(0);
    });

    it("fails with invalid state (not found)", async () => {
      await expect(validateAppleCallback("mock-auth-code", "invalid-state")).rejects.toThrow(
        "Invalid or expired OAuth state"
      );
    });
  });

  describe("State storage", () => {
    it("stores state with TTL", async () => {
      const { createAppleAuthUrl } = await import("../../src/server/auth/oauth/apple");

      const { state } = await createAppleAuthUrl();

      // Check TTL is set, so an abandoned flow's state expires
      const ttl = await redis.ttl(`oauth:apple:state:${state}`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(OAUTH_STATE_TTL_SECONDS);
    });

    it("consumes state on use (one-time use)", async () => {
      const { createAppleAuthUrl } = await import("../../src/server/auth/oauth/apple");

      const { state } = await createAppleAuthUrl();

      // First use should succeed
      await validateAppleCallback("mock-auth-code", state);

      // Second use should fail (state consumed)
      await expect(validateAppleCallback("mock-auth-code", state)).rejects.toThrow(
        "Invalid or expired OAuth state"
      );
    });
  });

  describe("JWT id_token decoding", () => {
    /**
     * Runs a callback that is expected to be rejected and returns every message along
     * the error's `cause` chain. The OAuth client wraps a failed claim check in a
     * generic error, so the claim that actually failed is only named on a nested cause.
     */
    async function rejectionReason(state: string): Promise<string> {
      const sentinel = Symbol("resolved");
      let thrown: unknown = await validateAppleCallback("mock-auth-code", state).then(
        () => sentinel,
        (error: unknown) => error
      );
      expect(thrown).not.toBe(sentinel);

      const messages: string[] = [];
      while (thrown instanceof Error) {
        messages.push(thrown.message);
        thrown = thrown.cause;
      }
      return messages.join(" | ");
    }

    it("rejects an id_token with a mismatched audience", async () => {
      appleMock.idToken = await signAppleIdToken({ aud: "some-other-clients-id" });
      const state = await startSignIn();

      expect(await rejectionReason(state)).toMatch(/aud/);
    });

    it("rejects an id_token with an unexpected issuer", async () => {
      appleMock.idToken = await signAppleIdToken({ iss: "https://evil.example.com" });
      const state = await startSignIn();

      expect(await rejectionReason(state)).toMatch(/iss/);
    });

    it("rejects an expired id_token", async () => {
      appleMock.idToken = await signAppleIdToken({ exp: Math.floor(Date.now() / 1000) - 3600 });
      const state = await startSignIn();

      expect(await rejectionReason(state)).toMatch(/exp/);
    });

    it("rejects an id_token signed by a key not in Apple's JWKS", async () => {
      appleMock.idToken = await signAppleIdToken({}, () => wrongPrivateKey);
      const state = await startSignIn();

      await expect(validateAppleCallback("mock-auth-code", state)).rejects.toThrow(/signature/i);
    });
  });
});
