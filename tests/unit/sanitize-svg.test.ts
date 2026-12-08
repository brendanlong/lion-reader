import { describe, it, expect } from "vitest";

import { sanitizeEntryHtml } from "@/server/html/sanitize";

/** Inline SVG goes through the same allow-list pass as everything else. */
function sanitize(html: string): string {
  return sanitizeEntryHtml(html) ?? "";
}

describe("inline SVG through sanitizeEntryHtml", () => {
  it("keeps the text between and around SVGs", () => {
    expect(sanitize('A<svg><circle r="1"/></svg>B<svg><rect width="1" height="1"/></svg>C')).toBe(
      'A<svg><circle r="1"></circle></svg>B<svg><rect width="1" height="1"></rect></svg>C'
    );
  });

  it("handles nested <svg> as a single top-level subtree", () => {
    const out = sanitize('<svg><svg><circle r="1"/></svg></svg>');
    expect(out).toContain("<circle");
  });

  it("keeps an SVG inside surrounding sanitized HTML", () => {
    const out = sanitize('<div onclick="x"><svg><circle r="1"/></svg></div>');
    expect(out).toBe('<div><svg><circle r="1"></circle></svg></div>');
  });
});
