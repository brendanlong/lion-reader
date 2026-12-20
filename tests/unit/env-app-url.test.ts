import { afterEach, describe, expect, it, vi } from "vitest";
import { readAppUrl } from "@/server/config/env";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("readAppUrl", () => {
  it("uses NEXT_PUBLIC_APP_URL when set", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://reader.example.com");
    expect(readAppUrl()).toBe("https://reader.example.com");
  });

  // A self-hosted instance must never default to lionreader.com's URL.
  it.each(["production", "development"])("falls back to the dev server (%s)", (nodeEnv) => {
    vi.stubEnv("NODE_ENV", nodeEnv);
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    expect(readAppUrl()).toBe("http://localhost:3000");
  });
});
