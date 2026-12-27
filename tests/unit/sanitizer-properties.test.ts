/**
 * @vitest-environment jsdom
 */

/**
 * Property tests for the entry-HTML sanitizer, run through the native pipeline
 * production calls. The crate's own property tests check output against its
 * allow-lists with html5ever; these check what holds whatever the allow-lists
 * say: nothing runs script in any parse context, output is a fixed point and
 * well-formed, the tree survives a serialize round trip. DOMPurify is an
 * independent second opinion.
 *
 * Fixed seed and run count so CI is deterministic. For a longer hunt:
 *   FUZZ_RUNS=50000 FUZZ_SEED=$RANDOM pnpm exec vitest run tests/unit/sanitizer-properties.test.ts
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { sanitizeEntryHtml } from "@lion-reader/sanitizer";

import { anyHostileHtml } from "../utils/html-fuzz";
import { CONTEXTS, elementsOf, parseIn, reserializesToItself } from "../utils/sanitizer-contexts";
import {
  domPurifyRemovals,
  elementProblems,
  executionVectors,
  roundTripDrift,
  appendedMarkupGoesWrong,
  renderedDifference,
} from "../utils/sanitizer-oracle";

const RUNS = Number(process.env.FUZZ_RUNS ?? 400);
const SEED = Number(process.env.FUZZ_SEED ?? 20261208);
const TIMEOUT_MS = Math.max(30_000, RUNS * 100);

/** Throws if the sanitizer refuses, which only oversized input may make it do. */
function sanitize(html: string): string {
  return sanitizeEntryHtml(html).html;
}

function checkAll(property: (out: string) => void): void {
  fc.assert(
    fc.property(anyHostileHtml, (input) => {
      property(sanitize(input));
    }),
    { numRuns: RUNS, seed: SEED }
  );
}

describe("sanitizeEntryHtml properties", () => {
  it(
    "never refuses input",
    () => {
      fc.assert(
        fc.property(anyHostileHtml, (input) => {
          expect(() => sanitize(input)).not.toThrow();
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
      checkAll((out) => expect(renderedDifference(out, sanitize(out))).toBeNull());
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
    "is safe whichever namespace or insertion mode the output is parsed in",
    () => {
      // Safety mustn't rest on the pass agreeing with a browser about where
      // the output lands (sanitize.rs module doc).
      checkAll((out) => {
        for (const context of Object.keys(CONTEXTS)) {
          const problems = [...elementsOf(parseIn(context, out))].flatMap(elementProblems);
          expect(problems, `${context}: ${out}`).toEqual([]);
        }
      });
    },
    TIMEOUT_MS
  );

  it(
    "is well-formed: the browser's tree serializes back to the output",
    () => {
      checkAll((out) => expect(reserializesToItself(out), out).toBe(true));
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
  // A pre-scanner that ended comments only at `-->` stripped SVG after
  // `<!-->`, `<!--->` or `--!>`, which the tokenizer also ends them at.
  it.each(["<!-->", "<!--->", "<!-- a --!>"])(
    "keeps inline SVG after the comment %s (#2442)",
    (comment) => {
      const svg = '<svg viewBox="0 0 1 1"><circle r="1"></circle></svg>';
      expect(sanitize(`${comment}${svg}`)).toBe(svg);
    }
  );

  // The same pre-scanner ended a stray end tag at the first `>`, even inside
  // a quoted attribute value, and read what followed as an SVG to the end.
  it("keeps the content after an end tag with a quoted > (#2442)", () => {
    expect(sanitize('</x a=">" <svg>><p>visible text</p>')).toContain("visible text");
  });
});
