import { NextRequest, NextResponse } from "next/server";
import { readSharedUrl, saveUrlForShare, SHARE_TARGET_FIELDS } from "@/lib/share-target";

/**
 * Share Target API Route
 *
 * The fallback for when the service worker doesn't intercept the share target
 * POST request. It redirects a shared URL to /save as the service worker
 * would; a shared file can't follow a redirect, so it gets an error instead.
 *
 * The manifest (src/app/manifest.ts) names this endpoint as the share_target
 * action.
 */

/**
 * Get the public-facing base URL for redirects.
 * In production behind a proxy (e.g., Fly.io), request.url contains the internal
 * URL (localhost:3000), not the external URL (lionreader.com), so we rely on the
 * configured NEXT_PUBLIC_APP_URL there.
 *
 * We deliberately do NOT trust the `x-forwarded-host` header for the redirect
 * base: it is attacker-controllable, so building a `redirect()` target from it
 * would be an open-redirect (redirect to `https://evil.com/save?...`) the moment
 * NEXT_PUBLIC_APP_URL is missing. Production always sets NEXT_PUBLIC_APP_URL; the
 * request.url origin is only a local-dev convenience where there is no proxy.
 */
function getBaseUrl(request: NextRequest): string {
  if (process.env.NEXT_PUBLIC_APP_URL) {
    return process.env.NEXT_PUBLIC_APP_URL;
  }

  // Local dev only (no proxy in front): request.url is the real origin.
  return new URL(request.url).origin;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const baseUrl = getBaseUrl(request);

  try {
    const formData = await request.formData();

    if (formData.get(SHARE_TARGET_FIELDS.file)) {
      // Only the service worker can hand a file to /save (through IndexedDB);
      // reaching here means it didn't, and the file can't follow a redirect.
      return NextResponse.redirect(saveUrlForShare(baseUrl, { error: "file_missing" }), 303);
    }

    return NextResponse.redirect(saveUrlForShare(baseUrl, readSharedUrl(formData)), 303);
  } catch (error) {
    console.error("Share target error:", error);
    return NextResponse.redirect(saveUrlForShare(baseUrl, { error: "share_failed" }), 303);
  }
}
