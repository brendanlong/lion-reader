/** Wall-clock budgets for narrating hostile or very large markup. */

import { describe, it, expect } from "vitest";
import { narrationOf } from "../utils/narration";
import type { NarrationRun } from "../../src/lib/narration/runs";

function narrated(result: NarrationRun[]): string[] {
  return result.map((paragraph) => paragraph.text);
}

describe("figures", () => {
  it("narrates thousands of blocks in a figure in reasonable time", () => {
    // Asking, per block inside a figure, whether the figure says anything of
    // its own walks the figure each time: quadratic, 1.3s here, and 4× the
    // blocks took 16×. Linear, it takes tens of milliseconds, so the bound has
    // plenty of slack.
    const html = `<figure>${"<p>text here</p>".repeat(3000)}</figure>`;
    const started = performance.now();
    const result = narrationOf(html);

    expect(performance.now() - started).toBeLessThan(500);
    expect(result).toHaveLength(3000);
    expect(result[0].text).toBe("text here");
  });
});

describe("markup nested too deep to parse", () => {
  const divsAround = (count: number, html: string) =>
    `${"<div>".repeat(count)}${html}${"</div>".repeat(count)}`;

  // #2039: each took 20 s to a minute to parse. The last two close every
  // element they open, so only the tree's depth (not the markup's) catches them.
  it.each([
    ["nested elements", divsAround(80_000, "<p>deep</p>")],
    ["end tags a browser ignores", "<span><div></span>".repeat(55_000)],
    ["misnested formatting", "<b><div></b>".repeat(80_000)],
  ])("cuts %s off quickly", (_, deep) => {
    const start = performance.now();
    expect(narrated(narrationOf(`<p>before</p>${deep}<p>after</p>`))).toEqual(["before"]);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("parses content foster-parented out of a table in linear time", () => {
    // Each <div> is inserted before the open table, which parse5's own tree
    // adapter finds by scanning from its parent's first child.
    const time = (count: number) => {
      const start = performance.now();
      narrationOf("<table>" + "<div>x</div>".repeat(count));
      return performance.now() - start;
    };
    time(40_000);
    // Linear is 4x; the default adapter's scan made it 8-16x.
    expect(time(160_000)).toBeLessThan(6 * time(40_000));
  });

  it("moves a misnested block's children at once", () => {
    // The adoption agency moves every <br> into a new <b>. Detached one at a
    // time from the front, each move searched for and shifted all the rest:
    // 19-26 s here. Moved at once it takes 0.3-1.2 s on a loaded host and up
    // to 0.6 s on CI.
    const html = `<p>before</p><b><div>${"<br>".repeat(120_000)}</b>after</div>`;
    const start = performance.now();
    expect(narrated(narrationOf(html))).toEqual(["before", "after"]);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe("br handling", () => {
  it("collapses a long whitespace run around breaks in linear time", () => {
    // `/\s*\u0000\s*/` rescanned the run from each of its positions: ~1s here.
    const gap = " ".repeat(40000);
    const html = `<p>Line one${gap}<br>${gap}<br>${gap}Line two${gap}x</p>`;
    const started = performance.now();
    const result = narrationOf(html);

    expect(performance.now() - started).toBeLessThan(200);
    expect(narrated(result)).toEqual(["Line one", "Line two x"]);
    expect(result.map((p) => p.o)).toEqual([0, 0]);
  });
});

describe("inline elements that rewrite their own words", () => {
  // Each one used to copy the whole paragraph built so far, so a paragraph of
  // them was quadratic: 80,000 superscripts took 25 s, and the quickest of
  // these still took 11 s. Linear, each takes about half a second, and GC
  // pauses have stretched one call to 2.5 s, so the bound has plenty of slack.
  it.each([
    ["superscripts", "word<sup>1</sup> "],
    ["links whose text is their URL", '<a href="https://e.com/x">https://e.com/x</a> '],
  ])("narrates a paragraph of %s in linear time", (_, piece) => {
    const html = `<p>${piece.repeat(80_000)}</p>`;
    const start = performance.now();
    narrationOf(html);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
