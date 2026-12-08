/**
 * Extension Connect Page
 *
 * Where the browser extension gets its API token: the signed-in user clicks
 * Connect, which mints a `saved:write` token, and we hand it to the extension
 * on /extension/callback. Extension 1.1.0 then makes the save it was waiting
 * on over the API. An older extension arrives via /extension/save with the
 * page it was saving (`url`, `title`) and never retries it, so for those the
 * Connect click saves the page first.
 *
 * Loading this page changes nothing, because anyone can link a signed-in user
 * here (the session cookie is SameSite=Lax, so it rides along on a cross-site
 * navigation). Saving and minting happen only in the Connect button's tRPC
 * mutations, same-origin POSTs a cross-site page can't make with the cookie.
 *
 * URL format: /extension/connect?state=...[&url=...&title=...]
 * `state` is the extension's one-time nonce for this sign-in, echoed to the
 * callback so the extension only accepts a token from a flow it started.
 */

import { redirect } from "next/navigation";
import { getRequestSession } from "@/server/auth/request-session";
import { isSignupConfirmed } from "@/server/auth/confirmation";
import { ExtensionConnectClient } from "./client";
import { extensionConnectPath, type ExtensionConnectParams } from "./path";

interface PageProps {
  searchParams: Promise<ExtensionConnectParams>;
}

export default async function ExtensionConnectPage({ searchParams }: PageProps) {
  const params = await searchParams;

  const returnUrl = extensionConnectPath(params);
  const current = await getRequestSession();
  if (!current) {
    redirect(`/login?redirect=${encodeURIComponent(returnUrl)}`);
  }
  // Like every surface, send an unconfirmed user to finish signup first: the
  // token would be refused for saving anyway.
  if (!isSignupConfirmed(current.session.user)) {
    redirect(`/complete-signup?redirect=${encodeURIComponent(returnUrl)}`);
  }

  return (
    <ExtensionConnectClient
      state={params.state ?? null}
      email={current.session.user.email}
      pendingSave={params.url ? { url: params.url, title: params.title ?? null } : null}
    />
  );
}
