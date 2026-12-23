/**
 * Unit tests for URL utilities. normalizeUrl is covered in frontend/url.test.ts.
 */

import { describe, it, expect } from "vitest";
import { safeDecodeURIComponent } from "../../src/lib/url";
import { feedUrlSchema } from "../../src/server/trpc/validation";

describe("safeDecodeURIComponent", () => {
  it("decodes a well-formed component", () => {
    expect(safeDecodeURIComponent("urn%3Ali%3Aactivity%3A123")).toBe("urn:li:activity:123");
  });

  it("returns the input unchanged for a malformed escape instead of throwing", () => {
    // `new URL()` and `z.string().url()` both accept these, so anything that
    // decodes a path segment out of a user-supplied URL must survive them.
    for (const malformed of ["%", "%E0%A4%A", "%ZZ", "100%"]) {
      expect(safeDecodeURIComponent(malformed)).toBe(malformed);
    }
  });
});

describe("feedUrlSchema", () => {
  it("treats a URL without a scheme as https (#2505)", () => {
    expect(feedUrlSchema.parse(" simonwillison.net ")).toBe("https://simonwillison.net");
    expect(feedUrlSchema.parse("www.example.com/blog")).toBe("https://www.example.com/blog");
    expect(feedUrlSchema.parse("localhost:8080/feed")).toBe("https://localhost:8080/feed");
    expect(feedUrlSchema.parse("//example.com/feed")).toBe("https://example.com/feed");
  });

  it("keeps an explicit http or https scheme", () => {
    expect(feedUrlSchema.parse("http://example.com/feed")).toBe("http://example.com/feed");
    expect(feedUrlSchema.parse("HTTPS://example.com/feed")).toBe("HTTPS://example.com/feed");
  });

  it("rejects other schemes and empty input rather than prefixing them", () => {
    for (const input of [
      "javascript:alert(1)",
      "mailto:a@example.com",
      "ftp://example.com",
      "  ",
    ]) {
      expect(feedUrlSchema.safeParse(input).success).toBe(false);
    }
  });
});
