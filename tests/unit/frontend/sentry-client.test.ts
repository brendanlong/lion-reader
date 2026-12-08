/**
 * @vitest-environment jsdom
 */

/**
 * Unit tests for keeping secrets in page URLs out of what the browser SDK
 * sends. Runs our real client options through the SDK's browser build, since
 * the scrubbing happens inside the SDK wherever it collects a URL.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import * as Sentry from "@sentry/nextjs";
import { clientSentryOptions } from "@/lib/sentry/client-sdk";

// jsdom resolves the package's server build; load the one browsers get.
vi.mock("@sentry/nextjs", () => {
  const clientBuild = "../../../node_modules/@sentry/nextjs/build/esm/index.client.js";
  return import(/* @vite-ignore */ clientBuild) as Promise<typeof import("@sentry/nextjs")>;
});

const DSN = "https://publicKey@o0.ingest.sentry.io/0";

function initForTest(): unknown[] {
  const sentItems: unknown[] = [];
  Sentry.init({
    ...clientSentryOptions(DSN),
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

describe("browser URL secret scrubbing", () => {
  it("filters secrets from pageloads, navigations, breadcrumbs and error events", async () => {
    vi.stubGlobal("fetch", async () => new Response(null));
    history.replaceState(null, "", "/reset-password?token=reset-secret&step=2");
    const sent = initForTest();

    await fetch("/api/trpc/entries.list?code=fetch-secret&batch=1");
    const input = encodeURIComponent(JSON.stringify({ 0: { inviteToken: "trpc-secret" } }));
    await fetch(`/api/trpc/auth.googleAuthUrl?batch=1&input=${input}`);
    const loginUrl = `/login?redirect=${encodeURIComponent("/verify-email?token=verify-secret")}`;
    Sentry.captureRouterTransitionStart(loginUrl, "push");
    history.pushState(null, "", loginUrl);
    history.pushState(null, "", "/register?invite=invite-secret");
    history.pushState(
      null,
      "",
      `/save?url=${encodeURIComponent("https://feeds.test/rss?key=k&user=feed-secret")}`
    );
    history.pushState(null, "", "/oauth/app-callback?code=app-code-secret&state=s1");
    Sentry.captureException(new Error("boom"));
    Sentry.getActiveSpan()?.end();
    await Sentry.flush();

    const payload = JSON.stringify(sent);
    expect(payload).toContain('"category":"navigation"');
    expect(payload).toContain('"category":"fetch"');
    expect(payload).toMatch(/"sentry\.op":\{[^}]*"pageload"/);
    expect(payload).toMatch(/"sentry\.op":\{[^}]*"navigation"/);
    for (const kept of [
      "/reset-password?token=",
      "step=2",
      "batch=1",
      "/save?url=",
      "/login?redirect=",
      "/oauth/app-callback?code=",
      "state=s1",
    ]) {
      expect(payload).toContain(kept);
    }
    for (const secret of [
      "reset-secret",
      "fetch-secret",
      "verify-secret",
      "invite-secret",
      "trpc-secret",
      "feed-secret",
      "app-code-secret",
    ]) {
      expect(payload).not.toContain(secret);
    }
  });
});
