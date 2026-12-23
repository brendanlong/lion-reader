/**
 * Unit tests for keeping caller IPs, credentials and request data out of what
 * the server SDK sends. Both run our real init options through the SDK, because the
 * failure mode is the SDK changing around us: v11 made `dataCollection`
 * permissive when unset and stopped calling `beforeSendTransaction`, either of
 * which would have silently started sending IPs with no change here.
 */

import { describe, it, expect, afterEach } from "vitest";
import * as Sentry from "@sentry/nextjs";
import { serverSentryOptions } from "../../src/server/sentry";

const DSN = "https://publicKey@o0.ingest.sentry.io/0";

function initForTest(): unknown[] {
  const sentItems: unknown[] = [];
  Sentry.init({
    ...serverSentryOptions(DSN),
    enabled: true,
    tracesSampleRate: 1,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
  });
  Sentry.getClient()?.on("beforeEnvelope", (envelope) => {
    for (const [, payload] of envelope[1]) sentItems.push(payload);
  });
  return sentItems;
}

afterEach(async () => {
  await Sentry.close();
  Sentry.getGlobalScope().setClient(undefined);
});

describe("server span IP stripping", () => {
  it("removes the caller IP from root and child spans, keeping our own address", async () => {
    const sent = initForTest();
    const ipAttributes = {
      "client.address": "203.0.113.7",
      "network.peer.address": "198.51.100.2",
    };

    Sentry.startSpan(
      { name: "root", attributes: { ...ipAttributes, "network.local.address": "10.0.0.1" } },
      () => {
        Sentry.startSpan({ name: "child", attributes: ipAttributes }, () => {});
      }
    );
    await Sentry.flush();

    const payload = JSON.stringify(sent);
    expect(payload).toContain('"root"');
    expect(payload).toContain('"child"');
    expect(payload).toContain("10.0.0.1");
    expect(payload).not.toContain("203.0.113.7");
    expect(payload).not.toContain("198.51.100.2");
  });
});

describe("server request URL redaction", () => {
  // Some Google Reader clients put credentials in the URL even on a POST
  // (FeedMe sends `Email` and `Passwd` on the ClientLogin URL).
  async function sentRequestFor(
    url: string,
    headers: Record<string, string> = {}
  ): Promise<string> {
    const sent = initForTest();
    const query = url.split("?")[1];
    Sentry.getIsolationScope().setSDKProcessingMetadata({
      normalizedRequest: { method: "POST", url, query_string: query, headers },
    });
    Sentry.captureException(new Error("boom"));
    await Sentry.flush();
    // Only the request: the stack trace's context lines quote this file.
    return JSON.stringify(sent.map((item) => (item as { request?: unknown }).request));
  }

  it("filters credentials from the request URL and query string", async () => {
    const payload = await sentRequestFor(
      "https://x.test/api/greader.php/accounts/ClientLogin?Email=me%40x.test&Passwd=hunter2&client_secret=s3cr3t&T=gr-token&s=reading-list"
    );

    expect(payload).toContain("/accounts/ClientLogin?");
    expect(payload).toContain("s=reading-list");
    for (const secret of ["me%40x.test", "hunter2", "s3cr3t", "gr-token"]) {
      expect(payload).not.toContain(secret);
    }
  });

  it("filters secrets carried in a tRPC query input, the Referer and the bearer token", async () => {
    const input = encodeURIComponent(JSON.stringify({ 0: { inviteToken: "invite-secret" } }));
    const payload = await sentRequestFor(
      `https://x.test/api/trpc/auth.googleAuthUrl?batch=1&input=${input}`,
      {
        referer: "https://x.test/reset-password?token=reset-secret",
        // The MCP endpoint, the REST API and the compat APIs authenticate this way.
        authorization: "Bearer bearer-secret",
        "user-agent": "kept-agent",
      }
    );

    expect(payload).toContain("/api/trpc/auth.googleAuthUrl?batch=1&input=");
    expect(payload).toContain("kept-agent");
    expect(payload).not.toContain("invite-secret");
    expect(payload).not.toContain("reset-secret");
    expect(payload).not.toContain("bearer-secret");
  });

  it("keeps the lowercase Google Reader t and params merely ending in T", async () => {
    // `t` is a tag name or feed title; `nt`/`ot` are timestamps.
    const payload = await sentRequestFor(
      "https://x.test/api/greader.php/reader/api/0/disable-tag?t=my-tag&nt=2&ot=1"
    );

    expect(payload).toContain("t=my-tag&nt=2&ot=1");
  });
});

describe("resolved data-collection posture", () => {
  it("collects no user info, cookies, bodies, query data, or gen-AI content", () => {
    initForTest();

    expect(Sentry.getClient()?.getDataCollectionOptions()).toMatchObject({
      userInfo: false,
      cookies: false,
      httpBodies: [],
      databaseQueryData: false,
      queues: false,
      genAI: { inputs: false, outputs: false },
      httpHeaders: {
        request: { deny: expect.arrayContaining(["-ip", "forwarded"]) },
        response: { deny: expect.arrayContaining(["-ip", "forwarded"]) },
      },
    });
  });
});
