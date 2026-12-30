/**
 * Every parser that reads untrusted input must take time linear in its size.
 * Past quadratic bugs (comrak, quick-xml, regexes, the sanitizer's srcset and
 * SVG passes) all hid behind inputs too small to notice, so instead of a
 * wall-clock budget per input this measures how time *grows*: input eight
 * times as large must take well under sixty-four times as long.
 *
 * Each shape is a repeated or nested structure — the kind real feeds send a
 * few of and a hostile one sends a million of.
 */

import { describe, expect, it } from "vitest";

import { sanitizeEntryHtml } from "@lion-reader/sanitizer";

import { absolutizeUrls, cleanContent, extractBaseHref } from "@/server/feed/content-cleaner";
import { discoverFeeds } from "@/server/feed/discovery";
import { parseOpmlAsync } from "@/server/feed/opml";
import { parseFeed } from "@/server/feed/parser";
import { extractEmailUrl, extractUnsubscribeUrl } from "@/server/email/extract-url";
import { htmlToPlainText, stripHtml } from "@/server/html/strip-html";
import { extractAndStripTitleHeader } from "@/server/html/strip-title-header";
import { generateSummary } from "@/server/html/summary";
import { extractFrontmatter, markdownToHtmlAsync } from "@/server/markdown";

type Shape = (n: number) => string;
type Parser = (input: string) => unknown;

/** Size ratio between the two measurements. */
const GROWTH = 8;
/**
 * Fail above time ∝ size^1.6: quadratic code measures ~2, and linear code up
 * to ~1.3 at these sizes (allocation and cache effects are real), so the
 * margin absorbs a slower CI runner.
 */
const MAX_EXPONENT = 1.6;
/** Below this, timer and GC noise dominate; grow the input until it's reached. */
const MIN_MEASURABLE_MS = 4;
const START_BYTES = 16 * 1024;
/**
 * The largest input timed. A parser still under MIN_MEASURABLE_MS at this
 * size would need a constant too small to matter for a quadratic to hide.
 */
const MAX_BYTES = 1024 * 1024;
const ATTEMPTS = 3;

function inputOfSize(shape: Shape, bytes: number): string {
  let n = 1;
  while (shape(n).length < bytes) n *= 2;
  let lo = Math.max(1, n >> 1);
  while (lo < n) {
    const mid = (lo + n) >> 1;
    if (shape(mid).length < bytes) lo = mid + 1;
    else n = mid;
  }
  return shape(n);
}

/** The fastest of a few runs: noise (GC, scheduling) only ever adds time. */
async function fastestMs(parse: Parser, input: string): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < 2; i++) {
    const start = performance.now();
    try {
      await parse(input);
    } catch {
      // Rejecting hostile input is fine; it just has to be quick about it.
    }
    times.push(performance.now() - start);
  }
  return Math.min(...times);
}

/** How time grows with size, as the exponent k in time ∝ size^k. */
async function growthExponent(parse: Parser, shape: Shape): Promise<number> {
  // Untimed: first-call and JIT costs would land on the small input and pull
  // the exponent down, hiding a superlinear parser.
  await fastestMs(parse, inputOfSize(shape, START_BYTES));
  let bytes = START_BYTES;
  let small = inputOfSize(shape, bytes);
  let smallMs = await fastestMs(parse, small);
  while (smallMs < MIN_MEASURABLE_MS && bytes * 2 * GROWTH <= MAX_BYTES) {
    bytes *= 2;
    small = inputOfSize(shape, bytes);
    smallMs = await fastestMs(parse, small);
  }
  const large = inputOfSize(shape, bytes * GROWTH);
  const largeMs = await fastestMs(parse, large);
  if (largeMs < MIN_MEASURABLE_MS) return 1;
  return Math.log(largeMs / Math.max(smallMs, 0.01)) / Math.log(large.length / small.length);
}

async function expectLinear(parse: Parser, shape: Shape): Promise<void> {
  const exponents: number[] = [];
  for (let i = 0; i < ATTEMPTS; i++) {
    const exponent = await growthExponent(parse, shape);
    if (exponent <= MAX_EXPONENT) return;
    exponents.push(exponent);
  }
  expect(Math.min(...exponents), `time grows as size^${exponents.join(", ")}`).toBeLessThanOrEqual(
    MAX_EXPONENT
  );
}

const range = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join("");

// srcset candidates, many small SVGs and unclosed <base> have their own
// linear-time tests next to the code (sanitize.rs, lib.rs, absolutize.rs,
// content-cleaner.timing.test.ts).
const HTML_SHAPES: Record<string, Shape> = {
  "nested divs": (n) => "<div>".repeat(Math.min(n, 400)) + "<p>x</p>".repeat(n),
  "sibling paragraphs": (n) => "<p>x</p>".repeat(n),
  "unclosed paragraphs": (n) => "<p>x".repeat(n),
  "lone <": (n) => "<".repeat(n),
  "unclosed tags": (n) => "<a ".repeat(n),
  "unclosed attribute value": (n) => '<a href="'.repeat(n),
  "unclosed comments": (n) => "<!--".repeat(n),
  "half entities": (n) => "&#".repeat(n),
  "unclosed script": (n) => "<script>" + "<a>".repeat(n),
  "one long word": (n) => "x".repeat(n),
  "whitespace run": (n) => " ".repeat(n) + "x",
  "misnested formatting": (n) => "<b>1<p>2</b>3</p>".repeat(n),
  "table rows": (n) => "<table>" + "<tr><td>x</td></tr>".repeat(n) + "</table>",
  "feed links": (n) => '<link rel="alternate" type="application/rss+xml" href="/f">'.repeat(n),
  "unsubscribe links": (n) => '<a href="https://e.com/x">unsubscribe</a> '.repeat(n),
  "stray end tags": (n) => "</body></html>".repeat(n),
  "many headings": (n) => "<h1>t</h1>".repeat(n),
  "id references": (n) => range(n, (i) => `<p id="i${i}"><a href="#i${i}">x</a></p>`),
  "attributes on one tag": (n) => "<p " + range(n, (i) => `a${i}=1 `) + ">x</p>",
  "adoption-agency nesting": (n) => "<b><i><div></b>".repeat(n) + "x",
  "mathjax glyphs": (n) =>
    "<mjx-container><mjx-math>" +
    '<mjx-mi><mjx-c class="mjx-c1D465"></mjx-c></mjx-mi>'.repeat(n) +
    "</mjx-math></mjx-container>",
  "unclosed mathjax containers": (n) => "<mjx-container><mjx-math>x".repeat(n),
  "math images": (n) => '<img src="/api/mathImage?tex=x%5E2">'.repeat(n),
  "one long math image": (n) => `<img src="/api/mathImage?tex=${"a_b%5Ec+".repeat(n)}">`,
  "formatting reopened per paragraph": (n) => "<a href=/x><b><i><u>" + "<p>x".repeat(n),
  "markup inside a dropped element": (n) => "<svg><foreignObject>" + "<div>x".repeat(n),
  "foreign-content breakouts": (n) => "<svg><g><p>x".repeat(n),
};

const MARKDOWN_SHAPES: Record<string, Shape> = {
  "nested blockquotes": (n) => ">".repeat(n) + " x",
  "nested list markers": (n) => "* ".repeat(n) + "x",
  "open emphasis": (n) => "*a".repeat(n),
  "open underscores": (n) => "_a".repeat(n),
  "open strong": (n) => "**a".repeat(n),
  "open brackets": (n) => "[".repeat(n) + "x",
  "open links": (n) => "[a](".repeat(n),
  "open images": (n) => "![".repeat(n),
  "reference definitions": (n) => range(n, (i) => `[r${i}]: /u${i}\n`) + "\n" + "[r1] ".repeat(n),
  "backtick runs": (n) => range(n, (i) => "`".repeat((i % 50) + 1) + "a"),
  "inline html": (n) => "<a ".repeat(n),
  "html comments": (n) => "<!--".repeat(n),
  "table columns": (n) =>
    "|" + "a|".repeat(n) + "\n|" + "-|".repeat(n) + "\n" + ("|" + "b|".repeat(n) + "\n").repeat(4),
  "table rows": (n) => "|a|b|\n|-|-|\n" + "|c|d|\n".repeat(n),
  footnotes: (n) => range(n, (i) => `x[^${i}] `) + "\n\n" + range(n, (i) => `[^${i}]: note\n`),
  autolinks: (n) => "www.a.com ".repeat(n),
  "inline math": (n) => "$x$ ".repeat(n),
  "unclosed dollars": (n) => "$a ".repeat(n),
  "many fractions": (n) => "$$" + "\\frac{1}{2}".repeat(n) + "$$",
  "matrix cells": (n) => "$$\\begin{matrix}" + "a&".repeat(n) + "\\end{matrix}$$",
  "code fences": (n) => "```\n".repeat(n),
  strikethrough: (n) => "~~a".repeat(n),
  "task list": (n) => "- [ ] x\n".repeat(n),
  alerts: (n) => "> [!NOTE]\n".repeat(n),
  "frontmatter lines": (n) => "---\n" + "a: b\n".repeat(n) + "---\nx",
};

const rss = (items: string) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items}</channel></rss>`;
const atom = (body: string) =>
  `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>${body}</feed>`;
const xhtml = (body: string) =>
  atom(
    `<entry><id>i</id><content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">${body}</div></content></entry>`
  );
const jsonFeed = (feed: object) =>
  JSON.stringify({ version: "https://jsonfeed.org/version/1.1", title: "t", ...feed });

const FEED_SHAPES: Record<string, Shape> = {
  "rss items": (n) => rss(range(n, (i) => `<item><title>a${i}</title><guid>g${i}</guid></item>`)),
  "rss nesting": (n) => rss("<x>".repeat(n) + "</x>".repeat(n)),
  "rss escaped description": (n) =>
    rss(`<item><description>${"&lt;p&gt;".repeat(n)}</description></item>`),
  "rss cdata sections": (n) =>
    rss(`<item><description>${"<![CDATA[x]]>".repeat(n)}</description></item>`),
  "rss categories": (n) => rss(`<item>${range(n, (i) => `<category>c${i}</category>`)}</item>`),
  "rss attributes": (n) => rss(`<item><enclosure ${range(n, (i) => `a${i}="1" `)}/></item>`),
  "rss namespace declarations": (n) =>
    rss(`<item>${range(n, (i) => `<x xmlns:a${i}="u"><a${i}:y/></x>`)}</item>`),
  "rss unclosed": (n) => rss("<item><title>".repeat(n)),
  "rss media": (n) =>
    rss(
      `<item xmlns:media="http://search.yahoo.com/mrss/">${'<media:content url="https://e.com/a.jpg" medium="image"/>'.repeat(n)}</item>`
    ),
  "rss doctype entities": (n) =>
    `<?xml version="1.0"?><!DOCTYPE rss [${'<!ENTITY e "x">'.repeat(n)}]>` +
    rss("<item><title>&e;</title></item>"),
  "atom entries": (n) =>
    atom(
      range(n, (i) => `<entry><id>i${i}</id><title>a</title><link href="https://e.com/"/></entry>`)
    ),
  "atom links": (n) =>
    atom(`<entry><id>i</id>${'<link rel="alternate" href="https://e.com/"/>'.repeat(n)}</entry>`),
  "atom xhtml": (n) => xhtml("<p>x</p>".repeat(n)),
  "atom xhtml nesting": (n) => xhtml("<div>".repeat(n) + "</div>".repeat(n)),
  "atom xhtml namespaces": (n) => xhtml(range(n, (i) => `<p xmlns:q${i}="u">x</p>`)),
  "atom xml:base nesting": (n) =>
    atom(
      `<entry><id>i</id>${"<x xml:base='a/'>".repeat(n)}${"</x>".repeat(n)}<link href="y"/></entry>`
    ),
  "json feed items": (n) =>
    jsonFeed({
      items: range(n, () => "x")
        .split("")
        .map((_, i) => ({ id: `${i}`, content_html: "<p>x</p>" })),
    }),
  "json feed nesting": (n) =>
    `{"version":"https://jsonfeed.org/version/1.1","items":[],"x":${"[".repeat(n)}${"]".repeat(n)}}`,
  "json feed tags": (n) =>
    jsonFeed({
      items: [
        {
          id: "1",
          tags: range(n, () => "x")
            .split("")
            .map((_, i) => `t${i}`),
        },
      ],
    }),
};

const opml = (body: string) => `<opml version="2.0"><body>${body}</body></opml>`;

const HTML_PARSERS: Record<string, Parser> = {
  sanitizeEntryHtml: (s) => sanitizeEntryHtml(s),
  stripHtml: (s) => stripHtml(s),
  htmlToPlainText: (s) => htmlToPlainText(s),
  generateSummary: (s) => generateSummary(s),
  extractAndStripTitleHeader: (s) => extractAndStripTitleHeader(s),
  discoverFeeds: (s) => discoverFeeds(s, "https://e.com/"),
  extractEmailUrl: (s) => extractEmailUrl(s),
  extractUnsubscribeUrl: (s) => extractUnsubscribeUrl(s),
  extractBaseHref: (s) => extractBaseHref(s, "https://e.com/"),
  absolutizeUrls: (s) => absolutizeUrls(s, "https://e.com/a/"),
  cleanContent: (s) => cleanContent(s),
};

const cases = (parsers: Record<string, Parser>, shapes: Record<string, Shape>) =>
  Object.entries(parsers).flatMap(([parser, parse]) =>
    Object.entries(shapes).map(([shape, make]) => [parser, shape, parse, make] as const)
  );

describe("parsers stay linear in their input", () => {
  it.each(cases(HTML_PARSERS, HTML_SHAPES))("%s on %s", async (_, __, parse, shape) => {
    await expectLinear(parse, shape);
  });

  it.each(
    cases(
      { markdownToHtmlAsync, extractFrontmatter: (s: string) => extractFrontmatter(s) },
      MARKDOWN_SHAPES
    )
  )("%s on %s", async (_, __, parse, shape) => {
    await expectLinear(parse, shape);
  });

  it.each(cases({ parseFeed: (s: string) => parseFeed(s) }, FEED_SHAPES))(
    "%s on %s",
    async (_, __, parse, shape) => {
      await expectLinear(parse, shape);
    }
  );

  it.each([
    [
      "flat outlines",
      (n: number) =>
        opml(range(n, (i) => `<outline type="rss" xmlUrl="https://e.com/f${i}" text="t"/>`)),
    ],
    [
      "nested folders",
      (n: number) => opml('<outline text="c">'.repeat(n) + '<outline xmlUrl="https://e.com/f"/>'),
    ],
    [
      "feeds in nested folders (#2441)",
      (n: number) => opml('<outline text="c"><outline xmlUrl="https://e.com/f"/>'.repeat(n)),
    ],
  ])("parseOpmlAsync on %s", async (_, shape) => {
    await expectLinear(parseOpmlAsync, shape);
  });
});
