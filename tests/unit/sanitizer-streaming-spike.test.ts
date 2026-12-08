/**
 * @vitest-environment jsdom
 */

/**
 * SPIKE: the properties of `sanitizer-properties.test.ts`, run against the
 * streaming pass (not wired to any read path), plus two it adds: safety in
 * every parse context, and output that a browser's tree serializes back to.
 *   FUZZ_RUNS=50000 FUZZ_SEED=$RANDOM pnpm exec vitest run tests/unit/sanitizer-streaming-spike.test.ts
 *
 * `SPIKE_COMPARE=1` instead prints how many of the generated inputs fail each
 * property for the current pass and both streaming modes.
 */

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { sanitizeEntryHtml, sanitizeEntryHtmlStreaming } from "@lion-reader/sanitizer";

import { anyHostileHtml } from "../utils/html-fuzz";
import { CONTEXTS, elementsOf, parseIn, reserializesToItself } from "../utils/sanitizer-contexts";
import {
  domPurifyRemovals,
  elementProblems,
  executionVectors,
  roundTripDrift,
  swallowsWhatFollows,
} from "../utils/sanitizer-oracle";

const RUNS = Number(process.env.FUZZ_RUNS ?? 400);
const SEED = Number(process.env.FUZZ_SEED ?? 20261208);
const TIMEOUT_MS = Math.max(30_000, RUNS * 100);

const sanitize = (html: string): string => sanitizeEntryHtmlStreaming(html).html;

function checkAll(property: (out: string) => void): void {
  fc.assert(
    fc.property(anyHostileHtml, (input) => {
      property(sanitize(input));
    }),
    { numRuns: RUNS, seed: SEED }
  );
}

describe("streaming sanitizer spike properties", () => {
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
    () => checkAll((out) => expect(executionVectors(out)).toEqual([])),
    TIMEOUT_MS
  );

  it(
    "is safe whichever namespace or insertion mode the output is parsed in",
    () =>
      checkAll((out) => {
        for (const context of Object.keys(CONTEXTS)) {
          const problems = [...elementsOf(parseIn(context, out))].flatMap(elementProblems);
          expect(problems, `${context}: ${out}`).toEqual([]);
        }
      }),
    TIMEOUT_MS
  );

  it(
    "never ends partway through a token",
    () => checkAll((out) => expect(swallowsWhatFollows(out), out).toBe(false)),
    TIMEOUT_MS
  );

  it("is idempotent", () => checkAll((out) => expect(sanitize(out)).toBe(out)), TIMEOUT_MS);

  it(
    "builds a tree that survives its own serialize/parse round trip (mXSS)",
    () => checkAll((out) => expect(roundTripDrift(out)).toBeNull()),
    TIMEOUT_MS
  );

  it(
    "keeps no URL or script attribute DOMPurify would strip",
    () => checkAll((out) => expect(domPurifyRemovals(out)).toEqual([])),
    TIMEOUT_MS
  );

  it(
    "is well-formed: the browser's tree serializes back to the output",
    () => checkAll((out) => expect(reserializesToItself(out), out).toBe(true)),
    TIMEOUT_MS
  );
});

describe.runIf(process.env.SPIKE_COMPARE)("property failures by implementation", () => {
  it("prints the table", () => {
    type Impl = (html: string) => string;
    const impls: Record<string, Impl> = {
      current: (h) => sanitizeEntryHtml(h).html,
      streaming: (h) => sanitizeEntryHtmlStreaming(h).html,
      "streaming-minimal": (h) => sanitizeEntryHtmlStreaming(h, false).html,
    };

    const properties: Record<string, (out: string, impl: Impl) => boolean> = {
      "no execution vectors (div + document)": (out) => executionVectors(out).length === 0,
      "no execution vectors in any context": (out) =>
        Object.keys(CONTEXTS).every((c) =>
          [...elementsOf(parseIn(c, out))].every((el) => elementProblems(el).length === 0)
        ),
      "never ends mid-token": (out) => !swallowsWhatFollows(out),
      idempotent: (out, impl) => impl(out) === out,
      "mXSS round trip stable": (out) => roundTripDrift(out) === null,
      "DOMPurify keeps every URL/script attr": (out) => domPurifyRemovals(out).length === 0,
      "parse5 tree re-serializes to output": (out) => reserializesToItself(out),
    };

    const inputs = fc.sample(anyHostileHtml, { numRuns: RUNS, seed: SEED });
    const examples: Record<string, string> = {};
    console.log(`${RUNS} inputs, seed ${SEED}\n`);
    console.log(["property", ...Object.keys(impls)].join(" | "));
    const refusals: Record<string, number> = {};
    const outputs: Record<string, (string | null)[]> = {};
    for (const [name, impl] of Object.entries(impls)) {
      outputs[name] = inputs.map((input) => {
        try {
          return impl(input);
        } catch {
          return null;
        }
      });
      refusals[name] = outputs[name].filter((o) => o === null).length;
    }
    console.log(["refusals", ...Object.keys(impls).map((n) => refusals[n])].join(" | "));
    for (const [prop, check] of Object.entries(properties)) {
      const row = [prop];
      for (const [name, impl] of Object.entries(impls)) {
        let failures = 0;
        outputs[name].forEach((out, i) => {
          if (out === null) return;
          let ok = false;
          try {
            ok = check(out, impl);
          } catch {
            ok = false;
          }
          if (!ok) {
            failures++;
            const key = `${prop} / ${name}`;
            if (!examples[key] || inputs[i].length < examples[key].length)
              examples[key] = inputs[i];
          }
        });
        row.push(String(failures));
      }
      console.log(row.join(" | "));
    }
    console.log("\nShortest failing input per cell:");
    for (const [key, input] of Object.entries(examples))
      console.log(`${key}: ${JSON.stringify(input)}`);
  }, 3_600_000);
});
