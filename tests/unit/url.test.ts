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
  it.each([
    [" simonwillison.net ", "https://simonwillison.net"],
    ["www.example.com/blog", "https://www.example.com/blog"],
    ["localhost:8080/feed", "https://localhost:8080/feed"],
    ["//example.com/feed", "https://example.com/feed"],
  ])("treats %j, which has no scheme, as https (#2505)", (input, expected) => {
    expect(feedUrlSchema.parse(input)).toBe(expected);
  });

  it.each(["http://example.com/feed", "HTTPS://example.com/feed"])(
    "keeps the explicit scheme of %j",
    (input) => {
      expect(feedUrlSchema.parse(input)).toBe(input);
    }
  );

  it.each(["javascript:alert(1)", "mailto:a@example.com", "ftp://example.com", "/feed.xml", "  "])(
    "rejects %j rather than prefixing it",
    (input) => {
      expect(feedUrlSchema.safeParse(input).success).toBe(false);
    }
  );
});
