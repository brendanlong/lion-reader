/** Wall-clock budgets for the content cleaner on hostile markup. */

import { describe, it, expect } from "vitest";
import { cleanContent, extractBaseHref } from "@/server/feed/content-cleaner";

describe("cleanContent", () => {
  // Untrusted input, and the parse itself is quadratic in nesting depth: the
  // first two took ~42 s and ~8 s at 512 KB before the depth check moved
  // ahead of it (native/readability/src/depth.rs).
  it.each([
    ["unclosed divs", "<div>".repeat(200_000) + "x"],
    ["closed divs", "<div>".repeat(100_000) + "x" + "</div>".repeat(100_000)],
    ["formatting reopened by stray </p>", "<b><i><u>".repeat(40_000) + "x" + "</p>".repeat(40_000)],
    ["nested tables", "<table><tr><td>".repeat(60_000) + "x"],
  ])("rejects deep nesting (%s) quickly", (_, bomb) => {
    const start = performance.now();
    expect(cleanContent(bomb)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("cleanContent stays linear on long & and U+0080–U+00BF runs and many attributes", () => {
  // Each is quadratic in html5ever 0.40.1 (tens of seconds at this size): its
  // escaping rescans the rest of a text node after every `&` or 0xC2 byte, and
  // its tokenizer checks each attribute against every earlier one on the tag.
  it.each([
    ["ampersands", "<p>" + "a&amp;".repeat(200_000) + "</p>"],
    ["middle dots", "<p>" + "a\u00b7".repeat(300_000) + "</p>"],
    [
      "attributes on one tag",
      "<p " + Array.from({ length: 100_000 }, (_, i) => `a${i}=1`).join(" ") + ">x</p>",
    ],
  ])("%s", (_, html) => {
    const start = performance.now();
    cleanContent(html);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("extractBaseHref", () => {
  it("stays linear on repeated unclosed <base fragments", () => {
    // `[^>]*` here took ~1.5s on this 120 KB input (quadratic).
    const hostile = "<base ".repeat(20000) + '><base href="/real/">';
    const started = performance.now();
    expect(extractBaseHref(hostile, "https://example.com")).toBe("https://example.com/real/");
    expect(performance.now() - started).toBeLessThan(200);
  });
});
