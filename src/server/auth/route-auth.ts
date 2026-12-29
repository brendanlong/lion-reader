/**
 * Authentication for route handlers outside tRPC that stream: the same credentials the tRPC context takes from
 * a browser or the first-party app — a session (cookie or Bearer) or the app's
 * OAuth access token.
 */

import { isSignupConfirmed } from "@/server/auth/confirmation";
import { authenticateCredential, getBearerOrSessionCookie } from "@/server/auth/credential";
import { isSessionActive } from "@/server/auth/session";
import { isAccessTokenActive } from "@/server/oauth/service";
import { trackAndroidAppRequest } from "@/server/metrics/metrics";
import { isAndroidAppUpdateRequired } from "@/server/auth/android-app-version";

export interface RouteAuth {
  userId: string;
  credential: "session" | "app-token";
  /** Whether the user has completed signup confirmation (ToS, privacy, EU). */
  confirmed: boolean;
  /** Whether the credential is still valid, for streams that outlive the request. */
  isCredentialActive: () => Promise<boolean>;
}

/**
 * Why a request is refused: no valid credential, or the app's, from a release
 * the server no longer serves (answer it with `appUpdateRequiredResponse`).
 */
export type RouteAuthRefusal = "unauthenticated" | "app_update_required";

/** The request's user, or why it's refused. */
export async function authenticateRouteRequest(
  headers: Headers
): Promise<RouteAuth | RouteAuthRefusal> {
  const auth = await authenticateCredential(getBearerOrSessionCookie(headers), {
    accept: ["session", "app_token"],
  });
  if (!auth.ok) return "unauthenticated";

  const { credential } = auth;
  const base = { userId: credential.user.id, confirmed: isSignupConfirmed(credential.user) };
  if (credential.kind === "session") {
    const sessionId = credential.session.session.id;
    return { ...base, credential: "session", isCredentialActive: () => isSessionActive(sessionId) };
  }
  const userAgent = headers.get("user-agent");
  trackAndroidAppRequest(userAgent);
  if (isAndroidAppUpdateRequired(userAgent)) return "app_update_required";
  const tokenId = credential.oauthToken.tokenId;
  return {
    ...base,
    credential: "app-token",
    isCredentialActive: () => isAccessTokenActive(tokenId),
  };
}
