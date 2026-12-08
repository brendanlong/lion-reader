/** Wall-clock budgets for the content cleaner on hostile markup. */

import { describe, it, expect } from "vitest";
import { cleanContent, extractBaseHref } from "@/server/feed/content-cleaner";

describe("cleanContent", () => {
  // Untrusted input, and html5ever's tree builder is quadratic on each of
  // these shapes (tens of seconds at this size): see
  // native/readability/src/parse_guard.rs.
  it.each([
    ["unclosed divs", "<div>".repeat(200_000) + "x"],
    ["closed divs", "<div>".repeat(100_000) + "x" + "</div>".repeat(100_000)],
    ["formatting reopened by stray </p>", "<b><i><u>".repeat(40_000) + "x" + "</p>".repeat(40_000)],
    ["nested tables", "<table><tr><td>".repeat(60_000) + "x"],
    ["adoption-agency nesting", "<b><i><div></b>".repeat(60_000) + "x"],
    ["stray end tags under a deep stack", "<span>".repeat(505) + "</x>".repeat(200_000)],
    [
      "a formatting element with many attributes, then many more of its name",
      "<b " +
        Array.from({ length: 10_000 }, (_, i) => `a${i}=1`).join(" ") +
        ">" +
        "<b></b>".repeat(50_000),
    ],
  ])("rejects %s quickly", (_, bomb) => {
    const start = performance.now();
    expect(cleanContent(bomb)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("doesn't multiply attribute-heavy formatting elements across blocks", () => {
    const open = Array.from({ length: 40 }, (_, i) => `<b id=${i} title="${"x".repeat(500)}">`);
    const html = open.join("") + "</div><div>x".repeat(25_000);
    const start = performance.now();
    const result = cleanContent(html);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(result?.content.length ?? 0).toBeLessThan(html.length * 4);
  });

  it("extracts a short page nested just under the depth limit", () => {
    const paragraphs =
      "<p>A sentence long enough to count as article text, with a comma, here.</p>";
    const html = "<div>".repeat(500) + paragraphs.repeat(50) + "</div>".repeat(500);
    expect(cleanContent(html)).not.toBeNull();
  });

  it("still extracts sloppy but ordinary markup of the same size", () => {
    const paragraph = "<p>A sentence long enough to count as article text, with a comma, here.";
    const html = `<html><body><article>${paragraph.repeat(10_000)}</article></body></html>`;
    expect(cleanContent(html)).not.toBeNull();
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
