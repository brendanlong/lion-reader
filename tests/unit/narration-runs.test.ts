/**
 * Unit tests for the narration walk (`narrationRuns`): what the TTS engine
 * says for an entry's HTML, paragraph by paragraph.
 *
 * The browser path through the same walk (`htmlToClientNarration`, with its
 * paragraph map) is in client-paragraph-ids.test.ts; shapes covered there
 * aren't repeated here.
 */

import { parseHTML } from "linkedom";
import { describe, it, expect } from "vitest";
import { narrationOf } from "../utils/narration";
import type { NarrationRun } from "../../src/lib/narration/runs";
import {
  EXTRA_ELEMENT_ALLOWANCE,
  MAX_ELEMENTS,
  MAX_TREE_DEPTH,
  parseBodyAsBrowser,
} from "../../src/lib/narration/parse-html";
import { parse, serialize } from "parse5";
import { MAX_DEPTH, narrationRuns } from "../../src/lib/narration/runs";

/**
 * What the narration says, in order. Most of these tests are about the words;
 * which element each paragraph highlights is `o`, held to the browser's
 * numbering in paragraph-id-consistency.test.ts.
 */
function narrated(result: NarrationRun[]): string[] {
  return result.map((paragraph) => paragraph.text);
}

/**
 * What the walk says over a tree `parseBodyAsBrowser` didn't cut short, as the
 * browser's isn't: the walk's own depth cap is all that keeps it off the stack.
 */
function narratedUncut(html: string): string[] {
  const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
  return narrationRuns(document.body).map((run) => run.text);
}

describe("narrationRuns", () => {
  describe("basic paragraph handling", () => {
    it("extracts paragraphs with IDs and text", () => {
      const html = "<p>First paragraph.</p><p>Second paragraph.</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["First paragraph.", "Second paragraph."]);
    });

    it("handles empty HTML", () => {
      const result = narrationOf("");

      expect(narrated(result)).toEqual([]);
    });

    it("handles HTML with only whitespace", () => {
      const result = narrationOf("   \n\n   ");

      expect(narrated(result)).toEqual([]);
    });
  });

  describe("heading handling", () => {
    it("extracts h1 headings", () => {
      const html = "<h1>Main Title</h1>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Main Title"]);
    });

    it("extracts h4-h6 headings", () => {
      const html = "<h4>Minor heading</h4><h5>Smaller</h5><h6>Smallest</h6>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Minor heading", "Smaller", "Smallest"]);
    });
  });

  describe("inline code", () => {
    it("reads inline code as part of its sentence", () => {
      // Only a code block (`<pre>`) is skipped; a `<code>` span is words.
      const html = "<p>Use the <code>npm</code> command.</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Use the npm command."]);
    });
  });

  describe("blockquote handling", () => {
    // Each case: the paragraphs, and the element each highlights (blockquote 0).
    it.each([
      [
        "an attribution after the quote it follows",
        "<blockquote><p>Quote text</p><footer>— Author</footer></blockquote>",
        [
          { o: 1, text: "Quote text" },
          { o: 2, text: "— Author" },
        ],
      ],
      [
        "the block after a quote",
        "<blockquote><p>q</p></blockquote><p>after</p>",
        [
          { o: 1, text: "q" },
          { o: 2, text: "after" },
        ],
      ],
      [
        "a quoted figure around a table, then its caption",
        "<blockquote><figure><table><tr><td>Cell A</td></tr></table>" +
          "<figcaption>Data</figcaption></figure></blockquote>",
        [
          { o: 2, text: "Cell A" },
          { o: 3, text: "Data" },
        ],
      ],
    ])("reads %s as its own paragraph", (_name, html, runs) => {
      expect(narrationOf(html)).toEqual(runs);
    });

    it("keeps a multi-paragraph quote's paragraphs apart", () => {
      // One paragraph each, so the player speaks two instead of "ab" — and each
      // highlights the <p> being read rather than the whole quote.
      const html = "<blockquote><p>a</p><p>b</p></blockquote>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["a", "b"]);
      expect(result.map((p) => p.o)).toEqual([1, 2]);
    });

    it("keeps structure the quote wraps", () => {
      // Descending rather than flattening to textContent, so a list inside a
      // quote keeps its items apart and a table its cells.
      const html =
        "<blockquote><ul><li>a</li><li>b</li></ul></blockquote>" +
        "<blockquote><table><tr><td>A</td><td>B</td></tr></table></blockquote>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["a", "b", "A, B"]);
    });

    it("reads through a wrapper between the quote and its paragraphs", () => {
      // The pull-quote markup WordPress-style editors emit. `<div>`/`<section>`
      // get no paragraph of their own, so the quote has to walk through them or
      // its text is narrated nowhere at all.
      const html =
        '<blockquote><div class="quote-body"><p>Be excellent.</p></div><cite>Bill</cite></blockquote>';
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Be excellent.", "Bill"]);
    });

    it("narrates absurdly nested quotes instead of overflowing the stack", () => {
      // The content walk is recursive, so past a point it flattens what is
      // left rather than descending further. Deep enough that an uncapped walk
      // would overflow (measured: 2000 is fine, 5000 throws), so removing the
      // cap fails this test.
      const depth = 5000;
      const html = `${"<blockquote>".repeat(depth)}<p>the text</p>${"</blockquote>".repeat(depth)}`;
      const runs = narratedUncut(html);

      expect(runs).toHaveLength(1);
      expect(runs[0]).toContain("the text");
    });
  });

  describe("image handling", () => {
    it("says nothing for a figure's image whose alt text is blank", () => {
      expect(narrated(narrationOf('<figure><img alt=" "></figure><p>b</p>'))).toEqual(["b"]);
    });

    it("does not announce an image for a figure that holds none", () => {
      // A figure around a table is not an image; the table speaks for itself,
      // and the caption reads after it, where it is written.
      const html =
        "<figure><table><tr><td>Cell</td></tr></table><figcaption>Data</figcaption></figure>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Cell", "Data"]);
    });
  });

  describe("superscripts and subscripts", () => {
    it("keeps the spaces at their edges between the words", () => {
      const html = "<p>x<sup>2 </sup>y and end.<sup> 1</sup></p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["x² y and end. ¹"]);
    });

    it("doesn't rewrite text a block inside split from where it started", () => {
      // Several pieces after the split, so rewriting from where the script
      // started would catch some of them ("4⁵⁶").
      const html = "<div>a<sup><div></div>4<b>5</b>6</sup></div>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["a", "456"]);
    });
  });

  describe("link handling", () => {
    it("preserves link text", () => {
      const html = '<p>Check out <a href="https://example.com">this link</a>.</p>';
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Check out this link."]);
    });

    it("converts URL-only links to domain mention", () => {
      const html = '<p>Visit <a href="https://example.com">https://example.com</a>.</p>';
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Visit (link to example.com)."]);
    });

    it("says nothing for a link with no visible text", () => {
      expect(
        narrated(narrationOf('<p>Visit <a href="https://example.com"></a> for more.</p>'))
      ).toEqual(["Visit for more."]);
      // Substack puts a whitespace-only link between linked words.
      const html =
        '<p><a href="https://x.com/a">Newt</a><a href="https://x.com/b"> </a>' +
        '<a href="https://x.com/c">Scamander</a></p>';
      expect(narrated(narrationOf(html))).toEqual(["Newt Scamander"]);
    });

    it("does not announce an anchor that has no href", () => {
      // `<a id="fn1">` is a link target, not a link — it goes nowhere.
      const html = '<p><a id="fn1"></a>Footnote text</p>';
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Footnote text"]);
    });
  });

  describe("list handling", () => {
    it("keeps a multi-paragraph item's paragraphs separate", () => {
      // ul 0, li 1, then each <p>.
      expect(narrationOf("<ul><li><p>a</p><p>b</p></li></ul>")).toEqual([
        { o: 2, text: "a" },
        { o: 3, text: "b" },
      ]);
    });
  });

  describe("table handling", () => {
    it("reads a list in a cell through the walk, keeping its items apart", () => {
      // The blocks in a cell stay silent for the table's sake, so what they
      // would have narrated has to come through in the cell — and flattening
      // the cell to textContent would run the items together ("ab").
      const html = "<table><tr><td><ul><li>a</li><li>b</li></ul></td><td>c</td></tr></table>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["a b, c"]);
    });

    it("walks an email's layout tables like divs (issue #1666)", () => {
      // How newsletter emails lay out a post: nested tables whose cells hold
      // the article's headings and paragraphs.
      const html =
        "<table><tr><td><table><tr><td>" +
        '<img src="/avatar.png"> Author Name' +
        "</td></tr></table>" +
        "<h1>Title</h1><p>First paragraph.</p><p>Second paragraph.</p>" +
        '<table><tr><td><img alt="A chart"></td></tr></table>' +
        "</td><td>Sidebar</td></tr></table>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual([
        "Author Name",
        "Title",
        "First paragraph.",
        "Second paragraph.",
        "Image: A chart",
        "Sidebar",
      ]);
    });

    it("reads a table as data when each cell holds at most one paragraph", () => {
      // How Google Docs and Word export a table.
      const html =
        "<table><tr><td><p>Name</p></td><td><p>Age</p></td></tr>" +
        "<tr><td><p>Bob</p></td><td><table><tr><td>3</td></tr></table></td></tr></table>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Name, Age. Bob, 3"]);
    });

    it("spends one level of the depth budget per layout table", () => {
      const nest = (levels: number) => {
        let html = "<h1>T</h1><p>one</p><p>two</p>";
        for (let i = 0; i < levels; i++) html = `<table><tr><td>${html}</td></tr></table>`;
        return narrated(narrationOf(html));
      };

      expect(nest(30)).toEqual(["T", "one", "two"]);
      // Past the budget it is one paragraph, but the blocks' words stay apart.
      expect(nest(70)).toEqual(["T one two"]);
    });

    it("narrates data tables nested past the depth budget without overflowing", () => {
      let html = "w";
      for (let i = 0; i < 3000; i++) html = `<table><tr><th>h</th><td>${html}</td></tr></table>`;

      expect(() => narrationOf(html)).not.toThrow();
    });

    it("reads a table as data when it has header cells, whatever they hold", () => {
      const html =
        "<table><tr><th>Name</th><th>Notes</th></tr>" +
        "<tr><td>A</td><td><p>One.</p><p>Two.</p></td></tr></table>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Name, Notes. A, One. Two."]);
    });
  });

  describe("HTML entity handling", () => {
    it("decodes common HTML entities", () => {
      const html = "<p>Tom &amp; Jerry &lt;3 ice cream &quot;yum&quot;</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(['Tom & Jerry <3 ice cream "yum"']);
    });

    it("handles nbsp", () => {
      const html = "<p>Hello&nbsp;World</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Hello World"]);
    });
  });

  describe("whitespace normalization", () => {
    it("collapses multiple spaces", () => {
      const html = "<p>Too    many    spaces</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Too many spaces"]);
    });

    it("trims whitespace", () => {
      const html = "<p>  Trimmed content  </p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Trimmed content"]);
    });
  });

  describe("wrapper handling", () => {
    it("does not add separate entries for divs (they are containers)", () => {
      const html = "<div><p>Content inside div</p></div>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Content inside div"]);
    });

    it("narrates each sectioning wrapper that holds only text", () => {
      const html = "<section>First</section><article>Second</article><aside>Third</aside>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["First", "Second", "Third"]);
    });

    it("narrates the innermost wrapper only", () => {
      const html = "<div><div>Some text</div></div>";
      const result = narrationOf(html);

      // The outer wrapper is structural, so only the inner one speaks.
      expect(narrated(result)).toEqual(["Some text"]);
    });

    it("narrates a wrapper's loose text as well as its blocks, each once", () => {
      const html = "<div>Intro<p>Body</p>Outro</div>";
      const result = narrationOf(html);

      // Three runs: the wrapper's own text either side of the paragraph, which
      // speaks for itself. The loose runs highlight the wrapper (0), the
      // paragraph highlights itself (1).
      expect(narrated(result)).toEqual(["Intro", "Body", "Outro"]);
      expect(result.map((p) => p.o)).toEqual([0, 1, 0]);
    });
  });

  describe("markup nested past the depth the walk descends", () => {
    it("does not repeat an image an enclosing figure already spoke", () => {
      // The figure is above the cap, its image below it.
      const wrappers = MAX_DEPTH - 2;
      const html = `${"<div>".repeat(wrappers)}<figure><div><img alt="A cat"></div></figure>${"</div>".repeat(wrappers)}`;
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Image: A cat"]);
    });

    it("still speaks the text and the alt text it finds there", () => {
      // The cap keeps feed-controlled nesting from overflowing the stack; what
      // is below it is spoken as one paragraph rather than dropped.
      const wrappers = MAX_DEPTH + 6;
      const html = `${"<div>".repeat(wrappers)}<p>bottom text</p><img alt="deep alt">${"</div>".repeat(wrappers)}`;
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["bottom text Image: deep alt"]);
    });

    it("stops descending into nested inline elements", () => {
      const depth = 5000;
      const html = `<p>${"<span>".repeat(depth)}x${"</span>".repeat(depth)}</p>`;

      expect(narratedUncut(html)).toEqual(["x"]);
    });

    it("stops descending into table structure nested inside itself", () => {
      // Only a non-spec parse builds this, so the tree is built directly.
      const { document } = parseHTML("<!DOCTYPE html><html><body></body></html>");
      let inner: Element = document.createElement("table");
      document.body.appendChild(inner);
      for (let i = 0; i < 20000; i++) {
        const tag = i % 2 === 0 ? "tbody" : "tr";
        inner = inner.appendChild(document.createElement(tag));
      }
      inner.textContent = "x";

      const runs = narrationRuns(document.body);
      expect(runs.map((run) => run.text)).toEqual(["x"]);
    });
  });

  describe("markup nested too deep to parse", () => {
    // `<html>` and `<body>` are the first two levels.
    const divsAround = (count: number, html: string) =>
      `${"<div>".repeat(count)}${html}${"</div>".repeat(count)}`;

    it("reads up to the depth limit and stops past it", () => {
      expect(narrated(narrationOf(divsAround(MAX_TREE_DEPTH - 3, "<p>deep</p>")))).toEqual([
        "deep",
      ]);
      expect(
        narrated(narrationOf(`<p>before</p>${divsAround(MAX_TREE_DEPTH - 2, "<p>deep</p>")}`))
      ).toEqual(["before"]);
    });

    it("stops re-creating formatting elements past the element budget", () => {
      // Every paragraph reopens all the unclosed tags (distinct, so none is
      // dropped as a duplicate), far more elements per character than the
      // budget allows.
      const unclosed = 30;
      const open = Array.from({ length: unclosed }, (_, i) => `<b title="t${i}">`).join("");
      const html = `<p>${open}</p>${"<p>x</p>".repeat(5000)}`;
      const budget = html.length * MAX_ELEMENTS.perChar + EXTRA_ELEMENT_ALLOWANCE;
      const read = narrated(narrationOf(html)).length;

      expect(Math.abs(read - budget / (unclosed + 1))).toBeLessThan(3);
    });

    it("budgets the attributes re-created elements copy", () => {
      const title = "t".repeat(1000);
      const open = [0, 1, 2].map((i) => `<b title="${i}${title}">`).join("");
      const paragraph = `<p>${"Text of an ordinary paragraph. ".repeat(2)}</p>`;
      const html = `<p>${open}</p>${paragraph.repeat(3000)}`;
      const copied = 3 * (title.length + "title".length + 1);
      const read = narrated(narrationOf(html)).length;

      expect(
        Math.abs(read - (html.length * MAX_ELEMENTS.attributeCharsPerChar) / copied)
      ).toBeLessThan(3);
    });

    it("reads a long post after a link left open", () => {
      // Every block after the missing </a> reopens the link, copying its URL.
      const href = `https://example.com/track?${"utm_x=campaign&".repeat(10)}id=1`;
      const paragraphs = Array.from({ length: 3000 }, (_, i) => `<p>Short paragraph ${i}.</p>`);
      const html = `<p><a href="${href}" rel="noopener" target="_blank">Link</p>${paragraphs.join("")}`;
      expect(narrated(narrationOf(html))).toHaveLength(3001);
    });

    it("stops only between tokens, keeping what a misnested tag moved", () => {
      // The stop lands somewhere in the tail as `count` varies. The adoption
      // agency's </a> moves the block holding SENTINEL; stopping partway
      // through those moves dropped it, leaving a tree no prefix parses to.
      const open =
        "<p>" + "<b><i><u><s><em><strong><small><big><code><font><nobr><tt>".repeat(3) + "</p>";
      const tail = '<object><a><div id="fb">SENTINEL</a><p>after</p>' + "trailing text";
      const body = (markup: string) =>
        parseHTML(serialize(parse(`<!DOCTYPE html><html><body>${markup}</body></html>`))).document
          .body.innerHTML;
      let stopsInTail = 0;
      for (let count = 20; count < 60; count++) {
        const head = open + "<p>x</p>".repeat(count);
        const bounded = parseBodyAsBrowser(head + tail).innerHTML;
        const stoppedInHead = bounded.split(">x<").length - 1 < count;
        if (stoppedInHead || bounded === body(head + tail)) continue;
        stopsInTail++;
        const prefixes = Array.from({ length: tail.length }, (_, i) =>
          body(head + tail.slice(0, i))
        );
        expect(prefixes).toContain(bounded);
      }
      expect(stopsInTail).toBeGreaterThan(0);
    });

    it("reads a long article after a few unclosed formatting tags", () => {
      const paragraphs = Array.from({ length: 3000 }, (_, i) => `<p>Paragraph ${i}.</p>`);
      const html = `<p><b><i><u><s><strong>Intro</p>${paragraphs.join("")}`;
      expect(narrated(narrationOf(html))).toHaveLength(3001);
    });

    it("finishes the token that goes too deep, and stops after it", () => {
      // The text re-creates the <b> from the first line past the limit.
      const html =
        "<p><b>intro</p>" +
        "<p>more</p>".repeat(100) +
        "<div>".repeat(MAX_TREE_DEPTH - 2) +
        "x<p>after</p>";
      expect(narrated(narrationOf(html)).slice(-2)).toEqual(["more", "x"]);
    });

    it.each(["</br>", "</p>"])("doesn't count what a stray %s implies against it", (tag) => {
      const lines = Array.from({ length: 3000 }, (_, i) => `w${i}${tag}`).join("");
      expect(narrated(narrationOf(lines)).join(" ")).toContain("w2999");
    });

    it("doesn't count inline elements a new paragraph closes", () => {
      const html = Array.from({ length: MAX_TREE_DEPTH * 2 }, (_, i) => `<p><b>w${i}`).join("");
      expect(narrated(narrationOf(html))).toHaveLength(MAX_TREE_DEPTH * 2);
    });
  });

  describe("content that is not prose", () => {
    it("does not read a stylesheet or a script aloud", () => {
      // Sanitization drops both with their content, but narration refuses them
      // itself: read aloud, a stylesheet is not recoverable as speech.
      const html =
        "<style>.byline{color:#333}</style><p>Real text.</p><script>window.x=1;</script>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Real text."]);
    });

    it("stays silent inside a table, which reads its own children", () => {
      // A table narrates by walking its rows, which is not a path the ordinary
      // walk sees — the refusal has to hold there too.
      const html = "<table><script>alert(1)</script><tr><td>Cell</td></tr></table>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Cell"]);
    });

    it("numbers nothing inside it either", () => {
      // A lazy-loading `<noscript><img>` (what Jetpack emits): the client never
      // marks the element, so numbering it would shift every later paragraph.
      const html = '<p>Before</p><noscript><img alt="A cat"></noscript><p>After</p>';
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Before", "After"]);
      expect(result.map((p) => p.o)).toEqual([0, 1]);
    });
  });

  describe("figures that hold an image through a wrapper", () => {
    it("speaks a caption's image once, as the caption", () => {
      const html = '<figure><figcaption><img alt="A cat"></figcaption></figure>';
      const result = narrationOf(html);

      // The figure can't speak for an image inside its caption: the caption is
      // narration of its own, so reaching in would say the alt text twice.
      expect(narrated(result)).toEqual(["Image: A cat"]);
    });

    it("leaves a nested figure's image to that figure", () => {
      const html = '<figure><figure><img alt="A cat"></figure></figure>';
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Image: A cat"]);
    });

    it("leaves an image in a table to the table", () => {
      const html =
        '<figure><table><tr><td><img alt="A cat"></td></tr></table>' +
        "<figcaption>Data</figcaption></figure>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Image: A cat", "Data"]);
    });
  });

  describe("links", () => {
    it("does not announce a link whose image a figure speaks", () => {
      // What WordPress emits for an image linking to its full-size version: the
      // figure speaks the image, and the link adds nothing.
      const html =
        '<figure class="wp-block-image"><a href="https://example.com/cat-full.jpg">' +
        '<img src="/cat.jpg" alt="A tabby cat"></a><figcaption>Fig 1.</figcaption></figure>';
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Image: A tabby cat. Fig 1."]);
    });

    it("announces a link whose only content is the URL, block or not", () => {
      for (const html of [
        '<p><a href="https://x.com/p">https://x.com/p</a></p>',
        '<a href="https://x.com/p"><p>https://x.com/p</p></a>',
      ]) {
        expect(narrated(narrationOf(html))).toEqual(["(link to x.com)"]);
      }
    });
  });

  describe("definition lists", () => {
    it("narrates terms and definitions (issue #1451)", () => {
      const html = "<dl><dt>Term</dt><dd>Definition</dd></dl>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Term", "Definition"]);
    });

    it("does not repeat a definition's own paragraphs", () => {
      const html = "<dl><dt>Term</dt><dd><p>First</p><p>Second</p></dd></dl>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Term", "First", "Second"]);
    });
  });

  describe("br handling", () => {
    it("reads a line break as a break, not as a word join", () => {
      const html = "<p>Line one<br>Line two</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Line one Line two"]);
    });

    it("speaks a blank line's worth of breaks as separate paragraphs", () => {
      // The `<br><br>` articles are written in; both halves highlight the <p>.
      const html = "<p>Line one<br><br>Line two</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Line one", "Line two"]);
    });

    it("ends a paragraph on two breaks however they are written", () => {
      // `<br />\n<br />` is how feeds write a paragraph break; the whitespace
      // between the two is still just whitespace.
      for (const html of [
        "<p>Line one<br>\n<br>\nLine two</p>",
        "<p>Line one<br /> <br /> Line two</p>",
      ]) {
        expect(narrated(narrationOf(html))).toEqual(["Line one", "Line two"]);
      }
    });

    it("does not let source formatting break a paragraph", () => {
      // A blank line in the markup is whitespace, not a paragraph break.
      const html = "<p>Line one\n\nLine two</p>";
      const result = narrationOf(html);

      expect(narrated(result)).toEqual(["Line one Line two"]);
    });
  });
});
