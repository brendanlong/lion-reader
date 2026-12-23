/**
 * The minimum Android app version (#2509): which requests made with the app's
 * token are told to update.
 */
import { describe, expect, it } from "vitest";
import {
  appUpdateRequiredResponse,
  isAndroidAppOlderThan,
} from "@/server/auth/android-app-version";
import { APP_UPDATE_REQUIRED } from "@/lib/app-error-codes";

describe("isAndroidAppOlderThan", () => {
  const min = 34_000; // 0.34.0

  it.each([
    ["LionReader-Android/0.33.999 (33999)", true],
    ["LionReader-Android/0.34.0 (34000)", false],
    ["LionReader-Android/1.0.0 (1000000)", false],
    // Releases up to 0.6.0 send no versionCode: it's derived from the versionName.
    ["LionReader-Android/0.6.0", true],
  ])("%s → %s", (userAgent, older) => {
    expect(isAndroidAppOlderThan(userAgent, min)).toBe(older);
  });

  it.each([
    ["a debug build", "LionReader-Android/0.1.0 (1)"],
    ["not the app", "okhttp/4.12.0"],
    ["no User-Agent", null],
    ["a versionCode that isn't the versionName's", "LionReader-Android/0.1.0 (7000)"],
  ])("never refuses %s", (_, userAgent) => {
    expect(isAndroidAppOlderThan(userAgent, Number.MAX_SAFE_INTEGER)).toBe(false);
  });
});

describe("appUpdateRequiredResponse", () => {
  it("answers in the REST API's error format, with the code the app acts on", async () => {
    const response = appUpdateRequiredResponse();
    expect(response.status).toBe(403);
    const body = (await response.json()) as { message: string; data: { appErrorCode: string } };
    expect(body.data.appErrorCode).toBe(APP_UPDATE_REQUIRED);
    expect(body.message).toEqual(expect.any(String));
  });
});
