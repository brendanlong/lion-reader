import { describe, it, expect } from "vitest";
import { describeSessionClient } from "../../src/components/settings/session-client";

const FIREFOX_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
const FIREFOX_ANDROID = "Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0";
const OPERA_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 OPR/115.0.0.0";

describe("describeSessionClient", () => {
  it("names a recognized browser and platform without repeating the user agent", () => {
    expect(describeSessionClient({ userAgent: FIREFOX_LINUX, isGoogleReaderApp: false })).toEqual({
      label: "Firefox on Linux",
      detail: null,
      isMobile: false,
    });
    expect(describeSessionClient({ userAgent: FIREFOX_ANDROID, isGoogleReaderApp: false })).toEqual(
      { label: "Firefox on Android", detail: null, isMobile: true }
    );
  });

  it("recognizes Opera, whose user agent also claims Chrome", () => {
    expect(
      describeSessionClient({ userAgent: OPERA_WINDOWS, isGoogleReaderApp: false }).label
    ).toBe("Opera on Windows");
  });

  it("labels a Google Reader app and shows its user agent", () => {
    expect(
      describeSessionClient({ userAgent: "ReadYou/0.16.2(47)", isGoogleReaderApp: true })
    ).toEqual({ label: "Google Reader app", detail: "ReadYou/0.16.2(47)", isMobile: false });
  });

  it("shows the raw user agent when it can't name the client", () => {
    const client = describeSessionClient({ userAgent: "curl/8.11.0", isGoogleReaderApp: false });
    expect(client.detail).toBe("curl/8.11.0");
    expect(client.label).toContain("Unknown browser");
  });

  it("shows the raw user agent when only the platform is recognized", () => {
    const userAgent = "okhttp/4.12.0 (Linux; Android 14)";
    expect(describeSessionClient({ userAgent, isGoogleReaderApp: false })).toEqual({
      label: "Unknown browser on Android",
      detail: userAgent,
      isMobile: true,
    });
  });

  it("handles a session with no user agent", () => {
    expect(describeSessionClient({ userAgent: null, isGoogleReaderApp: false })).toEqual({
      label: "Unknown browser on unknown device",
      detail: null,
      isMobile: false,
    });
  });
});
