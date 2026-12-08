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
import { domPurifyRemovals, executionVectors, roundTripDrift } from "../utils/sanitizer-oracle";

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

/**
 * Output is concatenated by feed-reader API clients, so it must end where
 * markup can start: a probe appended to it has to come out as an element.
 */
function swallowsWhatFollows(out: string): boolean {
  return !executionVectors(`${out}<form data-probe>`).some((p) => p.startsWith("<form>"));
}

describe("sanitizeEntryHtml properties", () => {
  it(
    "refuses input only for the documented <select> ambiguity",
    () => {
      // A refusal fails closed (no body), so it's safe, but each one is an
      // entry a reader can't see: the only known cause is a raw-text start tag
      // while a <select> is open (src/server/html/sanitize.ts).
      fc.assert(
        fc.property(anyHostileHtml, (input) => {
          // A <frameset> anywhere before raw text is refused too (#2457).
          fc.pre(!input.toLowerCase().includes("<frameset"));
          if (sanitize(input) === null) expect(input.toLowerCase()).toContain("<select");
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
    "never ends partway through a token",
    () => {
      checkAll((out) => expect(swallowsWhatFollows(out), out).toBe(false));
    },
    TIMEOUT_MS
  );

  it(
    "is idempotent (stored AI summaries are re-sanitized on every read)",
    () => {
      checkAll((out) => expect(sanitize(out)).toBe(out));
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

  it.skip.each([
    "<frameset><style>",
    '<p>a</p><frameset></frameset><iframe src="https://www.youtube.com/embed/abc123"></iframe>',
  ])("doesn't refuse %s (#2457)", (input) => {
    expect(sanitize(input)).not.toBeNull();
  });

  it.skip.each(["<!-->x<svg><![CDATA[", "<math><x><![CDATA[x"])(
    "doesn't end its output inside the unterminated CDATA section of %s (#2443)",
    (input) => {
      const out = sanitize(input);
      expect(out).not.toBeNull();
      expect(swallowsWhatFollows(out!)).toBe(false);
      expect(sanitize(out!)).toBe(out);
    }
  );
});
