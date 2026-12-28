import { afterEach, describe, expect, it, vi } from "vitest";

async function userAgentWithContact(email: string): Promise<string> {
  vi.stubEnv("NEXT_PUBLIC_CONTACT_EMAIL", email);
  vi.resetModules();
  const { buildUserAgent } = await import("@/server/http/user-agent");
  return buildUserAgent();
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("buildUserAgent contact email", () => {
  it("names the configured contact email so site operators can reach us", async () => {
    expect(await userAgentWithContact("ops@reader.example.com")).toContain(
      "; ops@reader.example.com)"
    );
  });

  it("leaves the email out when none is configured", async () => {
    expect(await userAgentWithContact("")).not.toContain("@");
  });
});
