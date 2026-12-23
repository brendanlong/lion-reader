/**
 * The Android app's version, from its User-Agent, and the oldest one the
 * server still serves.
 *
 * The app sends `LionReader-Android/<versionName> (<versionCode>)`; releases
 * up to 0.6.0 send it without ` (<versionCode>)`. Release versionNames are
 * X.Y.Z and versionCodes X*1000000 + Y*1000 + Z
 * (`.github/workflows/android-release.yml`); debug builds' versionCode is 1.
 */

import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import { APP_UPDATE_REQUIRED } from "@/lib/app-error-codes";
import { errors } from "@/server/errors";

/**
 * Requests made with the app's token by a release older than this versionCode
 * are refused with `APP_UPDATE_REQUIRED`, which the app shows as an "Update
 * Lion Reader" screen, keeping its unsent changes. Raise it to retire old
 * releases (e.g. to drop API fields only they read).
 *
 * Releases before 0.34.0 don't know that error: they show "Sync failed" and
 * **drop their unsent changes** (to them it's a request that can never
 * succeed). So before raising it past a release older than 0.34.0, wait until
 * `android_app_requests_total` shows that release is no longer used.
 */
const MIN_ANDROID_VERSION_CODE = 0;

const ANDROID_USER_AGENT =
  /^LionReader-Android\/(\d{1,4})\.(\d{1,3})\.(\d{1,3})(?: \((\d{1,10})\))?$/;

/** The versionCode debug builds report (`kmp/androidApp/build.gradle.kts`). */
const DEBUG_VERSION_CODE = 1;

export type AndroidAppVersion =
  | { kind: "release"; versionName: string; versionCode: number }
  | { kind: "debug" }
  /** Not the app's User-Agent, or a versionCode that doesn't match its versionName. */
  | { kind: "unknown" };

export function parseAndroidAppVersion(userAgent: string | null): AndroidAppVersion {
  const match = userAgent?.match(ANDROID_USER_AGENT);
  if (!match) return { kind: "unknown" };
  const [, major, minor, patch, code] = match;
  const versionCode = Number(major) * 1_000_000 + Number(minor) * 1_000 + Number(patch);
  if (code !== undefined) {
    if (Number(code) === DEBUG_VERSION_CODE) return { kind: "debug" };
    if (Number(code) !== versionCode) return { kind: "unknown" };
  }
  return {
    kind: "release",
    versionName: `${Number(major)}.${Number(minor)}.${Number(patch)}`,
    versionCode,
  };
}

/**
 * Whether a request made with the app's token comes from a release older than
 * `minVersionCode`. Debug builds and User-Agents that aren't the app's never
 * are: there's no release to compare.
 */
export function isAndroidAppOlderThan(userAgent: string | null, minVersionCode: number): boolean {
  const version = parseAndroidAppVersion(userAgent);
  return version.kind === "release" && version.versionCode < minVersionCode;
}

/** Whether a request made with the app's token comes from a release the server no longer serves. */
export function isAndroidAppUpdateRequired(userAgent: string | null): boolean {
  return isAndroidAppOlderThan(userAgent, MIN_ANDROID_VERSION_CODE);
}

/**
 * The answer, outside tRPC, to a request `isAndroidAppUpdateRequired` refuses:
 * `errors.appUpdateRequired` in the REST API's error format, which the app reads.
 */
export function appUpdateRequiredResponse(): Response {
  const error = errors.appUpdateRequired();
  return Response.json(
    { code: error.code, message: error.message, data: { appErrorCode: APP_UPDATE_REQUIRED } },
    { status: getHTTPStatusCodeFromError(error) }
  );
}
