/**
 * Extension Connect Page
 *
 * Where the browser extension gets its API token: the signed-in user clicks
 * Connect, which mints a `saved:write` token, and we hand it to the extension
 * on /extension/callback. The extension then saves over the API with it.
 *
 * Loading this page changes nothing, because anyone can link a signed-in user
 * here (the session cookie is SameSite=Lax, so it rides along on a cross-site
 * navigation). The token is minted only by the Connect button's tRPC mutation,
 * a same-origin POST a cross-site page can't make with the session cookie.
 *
 * URL format: /extension/connect?state=...
 * `state` is the extension's one-time nonce for this sign-in, echoed to the
 * callback so the extension only accepts a token from a flow it started.
 */

import { redirect } from "next/navigation";
import { getRequestSession } from "@/server/auth/request-session";
import { isSignupConfirmed } from "@/server/auth/confirmation";
import { ExtensionConnectClient } from "./client";

interface PageProps {
  searchParams: Promise<{ state?: string }>;
}

export default async function ExtensionConnectPage({ searchParams }: PageProps) {
  const { state } = await searchParams;

  const returnUrl = `/extension/connect${state ? `?state=${encodeURIComponent(state)}` : ""}`;
  const current = await getRequestSession();
  if (!current) {
    redirect(`/login?redirect=${encodeURIComponent(returnUrl)}`);
  }
  // Like every surface, send an unconfirmed user to finish signup first: the
  // token would be refused for saving anyway.
  if (!isSignupConfirmed(current.session.user)) {
    redirect(`/complete-signup?redirect=${encodeURIComponent(returnUrl)}`);
  }

  return <ExtensionConnectClient state={state ?? null} email={current.session.user.email} />;
}
