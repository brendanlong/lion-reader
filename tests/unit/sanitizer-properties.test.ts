/**
 * @vitest-environment jsdom
 */

/**
 * Property tests for the entry-HTML sanitizer, run through the native pipeline
 * production calls. The crate's own property tests check output against its
 * allow-lists with html5ever; these check what holds whatever the allow-lists
 * say — nothing runs script, output is a fixed point, the tree survives a
 * serialize round trip — and use DOMPurify as an independent second opinion.
 *
 * Fixed seed and run count so CI is deterministic. For a longer hunt:
 *   FUZZ_RUNS=50000 FUZZ_SEED=$RANDOM pnpm exec vitest run tests/unit/sanitizer-properties.test.ts
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { sanitizeEntryHtml } from "@lion-reader/sanitizer";

import { anyHostileHtml } from "../utils/html-fuzz";
import {
  domPurifyRemovals,
  executionVectors,
  roundTripDrift,
  appendedMarkupGoesWrong,
  renderedDifference,
} from "../utils/sanitizer-oracle";

const RUNS = Number(process.env.FUZZ_RUNS ?? 400);
const SEED = Number(process.env.FUZZ_SEED ?? 20261208);
const TIMEOUT_MS = Math.max(30_000, RUNS * 100);

/** Sanitized output, or null when the sanitizer refuses (it fails closed). */
function sanitize(html: string): string | null {
  try {
    return sanitizeEntryHtml(html).html;
  } catch {
    return null;
  }
}

function checkAll(property: (out: string) => void): void {
  fc.assert(
    fc.property(anyHostileHtml, (input) => {
      const out = sanitize(input);
      if (out !== null) property(out);
    }),
    { numRuns: RUNS, seed: SEED }
  );
}

describe("sanitizeEntryHtml properties", () => {
  it(
    "refuses input only for the documented <select>/<frameset> ambiguity",
    () => {
      // A refusal fails closed (no body), so it's safe, but each one is an
      // entry a reader can't see: the known causes are a raw-text start tag
      // inside a <select> or after a <frameset> (src/server/html/sanitize.ts).
      fc.assert(
        fc.property(anyHostileHtml, (input) => {
          if (sanitize(input) === null) expect(input.toLowerCase()).toMatch(/<(select|frameset)/);
        }),
        { numRuns: RUNS, seed: SEED }
      );
    },
    TIMEOUT_MS
  );

  it(
    "leaves nothing that runs script, loads an active document or leaks window.opener",
    () => {
      checkAll((out) => expect(executionVectors(out)).toEqual([]));
    },
    TIMEOUT_MS
  );

  it(
    "never lets appended markup become part of a tag, attribute or raw text",
    () => {
      checkAll((out) => expect(appendedMarkupGoesWrong(out), out).toBeNull());
    },
    TIMEOUT_MS
  );

  it(
    "looks the same sanitized twice (stored AI summaries are re-sanitized on every read)",
    () => {
      checkAll((out) => expect(renderedDifference(out, sanitize(out) ?? "")).toBeNull());
    },
    TIMEOUT_MS
  );

  it(
    "builds a tree that survives its own serialize/parse round trip (mXSS)",
    () => {
      checkAll((out) => expect(roundTripDrift(out)).toBeNull());
    },
    TIMEOUT_MS
  );

  it(
    "keeps no URL or script attribute DOMPurify would strip",
    () => {
      checkAll((out) => expect(domPurifyRemovals(out)).toEqual([]));
    },
    TIMEOUT_MS
  );
});

describe("sanitizeEntryHtml regressions found by these properties", () => {
  // The pre-scanner ends comments only at `-->`; the tokenizer also ends them
  // at `<!-->`, `<!--->` and `--!>`, so SVG/MathJax after one is stripped.
  it.skip.each(["<!-->", "<!--->", "<!-- a --!>"])(
    "keeps inline SVG after the comment %s (#2442)",
    (comment) => {
      const svg = '<svg viewBox="0 0 1 1"><circle r="1"/></svg>';
      expect(sanitize(`${comment}${svg}`)).toBe(svg);
    }
  );

  // The same pre-scanner ends a stray end tag at the first `>`, even inside a
  // quoted attribute value, and reads what follows as an SVG to the end.
  it.skip("keeps the content after an end tag with a quoted > (#2442)", () => {
    expect(sanitize('</x a=">" <svg>><p>visible text</p>')).toContain("visible text");
  });
});
