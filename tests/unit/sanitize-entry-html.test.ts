import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import { narrationOf } from "../utils/narration";
import { htmlToPlainText } from "@/server/html/strip-html";
import { sanitizeEntryHtml, sanitizeEntryHtmlAsync } from "@/server/html/sanitize";

/** What the narration would say, in order. */
function narrated(result: ReturnType<typeof narrationOf>): string[] {
  return result.map((paragraph) => paragraph.text);
}

describe("sanitizeEntryHtml", () => {
  describe("nullable passthrough", () => {
    it("returns null for null/undefined/empty", () => {
      expect(sanitizeEntryHtml(null)).toBeNull();
      expect(sanitizeEntryHtml(undefined)).toBeNull();
      expect(sanitizeEntryHtml("")).toBeNull();
    });
  });

  describe("XSS removal", () => {
    it("strips event-handler attributes", () => {
      expect(sanitizeEntryHtml("<img src=x onerror=alert(1)>")).not.toContain("onerror");
    });

    it("removes <script> tags and their contents", () => {
      const out = sanitizeEntryHtml("<p>hi</p><script>alert(1)</script>");
      expect(out).toBe("<p>hi</p>");
    });

    it("removes <style> tags", () => {
      const out = sanitizeEntryHtml("<style>body{display:none}</style><p>x</p>");
      expect(out).toBe("<p>x</p>");
    });

    it("strips javascript: URLs from links", () => {
      const out = sanitizeEntryHtml('<a href="javascript:alert(1)">click</a>');
      expect(out).not.toContain("javascript:");
    });

    it("drops inline event handlers on block elements", () => {
      const out = sanitizeEntryHtml('<div onclick="evil()">x</div>');
      expect(out).toBe("<div>x</div>");
    });

    it("drops markup hidden inside rawtext/RCDATA elements (mXSS)", () => {
      // Inside title/xmp/noembed/noframes/noscript/plaintext the tokenizer
      // reads the contents as text, so an unwrap would re-emit them verbatim
      // and the browser would re-parse them as a live <img onerror>. The whole
      // subtree must be dropped instead.
      for (const tag of ["title", "xmp", "noembed", "noframes", "noscript", "plaintext"]) {
        const out =
          sanitizeEntryHtml(`<p>ok</p><${tag}><img src=x onerror=alert(1)></${tag}>`) ?? "";
        expect(out).not.toContain("onerror");
        expect(out).not.toContain("<img");
        expect(out).toContain("<p>ok</p>");
      }
    });
  });

  describe("link and image transforms (formerly the DOMPurify hook)", () => {
    it("opens external links in a new tab with safe rel", () => {
      const out = sanitizeEntryHtml('<a href="https://example.com">x</a>') ?? "";
      expect(out).toContain('target="_blank"');
      expect(out).toContain('rel="noopener noreferrer"');
    });

    it("treats protocol-relative links as external (anti reverse-tabnabbing)", () => {
      const out = sanitizeEntryHtml('<a href="//example.com">x</a>') ?? "";
      expect(out).toContain('target="_blank"');
      expect(out).toContain('rel="noopener noreferrer"');
    });

    it("detects external links case-insensitively", () => {
      const out = sanitizeEntryHtml('<a href="HTTPS://EXAMPLE.COM">x</a>') ?? "";
      expect(out).toContain('target="_blank"');
      expect(out).toContain('rel="noopener noreferrer"');
    });

    it("detects external links despite leading whitespace", () => {
      const out = sanitizeEntryHtml('<a href=" https://example.com">x</a>') ?? "";
      expect(out).toContain('rel="noopener noreferrer"');
    });

    it("leaves relative links untouched", () => {
      const out = sanitizeEntryHtml('<a href="/foo">x</a>') ?? "";
      expect(out).not.toContain("target");
      expect(out).toContain('href="/foo"');
    });

    it("adds loading=lazy to images", () => {
      const out = sanitizeEntryHtml('<img src="https://example.com/a.png">') ?? "";
      expect(out).toContain('loading="lazy"');
    });
  });

  describe("MathML (browser-native equations)", () => {
    it("preserves presentation MathML", () => {
      const html =
        '<math display="block"><mrow><mfrac><mi>a</mi><mn>2</mn></mfrac>' +
        "<mo>+</mo><msup><mi>x</mi><mn>2</mn></msup></mrow></math>";
      const out = sanitizeEntryHtml(html) ?? "";
      expect(out).toContain("<math");
      expect(out).toContain("<mfrac>");
      expect(out).toContain("<msup>");
      expect(out).toContain('display="block"');
    });

    it("strips href/javascript: and event handlers on MathML elements", () => {
      const out =
        sanitizeEntryHtml('<math><mi href="javascript:alert(1)" onclick="x()">y</mi></math>') ?? "";
      expect(out).not.toContain("javascript");
      expect(out).not.toContain("onclick");
      expect(out).toContain("<mi>y</mi>");
    });

    it("blocks the annotation-xml mutation-XSS vector, dropping its payload", () => {
      const out =
        sanitizeEntryHtml(
          '<math><annotation-xml encoding="text/html"><img src=x onerror=alert(1)></annotation-xml></math>'
        ) ?? "";
      expect(out).not.toContain("annotation-xml");
      expect(out).not.toContain("onerror");
      // annotation-xml is dropped WITH its subtree, so the payload is gone
      // entirely — not merely stripped of its event handler.
      expect(out).not.toContain("<img");
    });

    it("keeps presentation MathML but drops the TeX annotation (no source leak)", () => {
      // KaTeX/MathJax wrap the equation in <semantics> alongside an
      // <annotation> holding the raw TeX. <semantics> unwraps (presentation
      // MathML renders); the annotation drops with content so the TeX never
      // shows up as visible text next to the equation.
      const out =
        sanitizeEntryHtml(
          "<math><semantics><mrow><msup><mi>c</mi><mn>2</mn></msup></mrow>" +
            '<annotation encoding="application/x-tex">c^2</annotation></semantics></math>'
        ) ?? "";
      expect(out).toContain("<msup><mi>c</mi><mn>2</mn></msup>");
      expect(out).not.toContain("annotation");
      expect(out).not.toContain("c^2");
    });
  });

  describe("inline SVG (issue #923)", () => {
    it("keeps a safe inline SVG with camelCase attributes intact", () => {
      const out =
        sanitizeEntryHtml(
          '<p>x</p><svg viewBox="0 0 10 10"><linearGradient id="g">' +
            '<stop offset="0" stop-color="red"/></linearGradient>' +
            '<circle cx="5" cy="5" r="5" preserveAspectRatio="none" fill="url(#g)"/></svg>'
        ) ?? "";
      expect(out).toContain("<p>x</p>");
      expect(out).toContain("<svg");
      // camelCase must survive verbatim (case-folding would break rendering).
      expect(out).toContain("viewBox=");
      expect(out).toContain("<linearGradient");
      expect(out).toContain("preserveAspectRatio=");
      expect(out).not.toContain("viewbox=");
    });

    it("does not disturb surrounding uppercase HTML", () => {
      const out =
        sanitizeEntryHtml('<DIV TITLE="wrap"><svg><rect width="4" height="4"/></svg></DIV>') ?? "";
      // Uppercase HTML is matched case-insensitively; lol_html passes the
      // original bytes through untouched (HTML tag/attribute names are
      // case-insensitive, so this renders identically).
      expect(out).toContain('<DIV TITLE="wrap">');
      expect(out).toContain("<rect");
    });

    it("removes <script> inside svg", () => {
      const out = sanitizeEntryHtml('<svg><script>alert(1)</script><circle r="5"/></svg>') ?? "";
      expect(out).not.toContain("script");
      expect(out).toContain("<circle");
    });

    it("strips on* event handlers on svg elements", () => {
      const out =
        sanitizeEntryHtml(
          '<svg onload="alert(1)"><rect onclick="evil()" width="1" height="1"/></svg>'
        ) ?? "";
      expect(out).not.toContain("onload");
      expect(out).not.toContain("onclick");
      expect(out).not.toContain("alert");
    });

    it("removes <foreignObject> and its arbitrary HTML", () => {
      const out =
        sanitizeEntryHtml(
          "<svg><foreignObject><img src=x onerror=alert(1)></foreignObject></svg>"
        ) ?? "";
      expect(out.toLowerCase()).not.toContain("foreignobject");
      expect(out).not.toContain("onerror");
      expect(out).not.toContain("<img");
    });

    it("drops <use> entirely (external-reference risk)", () => {
      const out =
        sanitizeEntryHtml('<svg><use href="javascript:alert(1)"/><use xlink:href="#ok"/></svg>') ??
        "";
      expect(out).not.toContain("use");
      expect(out).not.toContain("javascript");
    });

    it("drops animation elements (no attributeName=href vector)", () => {
      const out =
        sanitizeEntryHtml(
          '<svg><a><animate attributeName="href" values="javascript:alert(1)"/></a></svg>'
        ) ?? "";
      expect(out).not.toContain("animate");
      expect(out).not.toContain("javascript");
    });

    it("strips javascript: hrefs on svg <a> but keeps safe links", () => {
      const out =
        sanitizeEntryHtml(
          '<svg><a href="javascript:alert(1)"><text>a</text></a>' +
            '<a xlink:href="https://ok.com"><text>b</text></a></svg>'
        ) ?? "";
      expect(out).not.toContain("javascript");
      expect(out).toContain('xlink:href="https://ok.com"');
    });

    it("forces safe rel/target on external svg <a> links (anti reverse-tabnabbing)", () => {
      const out = sanitizeEntryHtml('<svg><a href="https://ok.com"><text>x</text></a></svg>') ?? "";
      expect(out).toContain('target="_blank"');
      expect(out).toContain('rel="noopener noreferrer"');
      // In-document fragment links are not external and stay untouched.
      const frag = sanitizeEntryHtml('<svg><a href="#sec"><text>y</text></a></svg>') ?? "";
      expect(frag).not.toContain("target=");
    });

    it("decodes entity-obfuscated javascript: hrefs before checking", () => {
      const out =
        sanitizeEntryHtml('<svg><a href="jav&#x09;ascript:alert(1)"><text>x</text></a></svg>') ??
        "";
      expect(out).not.toContain("javascript");
    });

    it("allows http/data image refs but blocks javascript:", () => {
      const out =
        sanitizeEntryHtml(
          '<svg><image href="https://ex.com/a.png"/><image href="data:image/png;base64,iVBOR"/>' +
            '<image href="javascript:alert(1)"/></svg>'
        ) ?? "";
      expect(out).toContain('href="https://ex.com/a.png"');
      expect(out).toContain("data:image/png;base64");
      expect(out).not.toContain("javascript");
    });

    it("allows only same-document #fragment refs on template elements", () => {
      const out =
        sanitizeEntryHtml(
          '<svg><linearGradient href="https://evil.com/x"/><radialGradient href="#tmpl"/></svg>'
        ) ?? "";
      expect(out).not.toContain("evil.com");
      // The kept fragment ref is namespaced along with the id it points at.
      expect(out).toContain('href="#uc-tmpl"');
    });

    it("drops style attributes (CSS policy, matching HTML)", () => {
      const out = sanitizeEntryHtml('<svg><circle r="5" style="fill:red"/></svg>') ?? "";
      expect(out).not.toContain("style");
    });

    it("handles multiple SVGs and an unclosed SVG", () => {
      const two =
        sanitizeEntryHtml(
          '<svg><circle r="1"/></svg><p>mid</p><svg><rect width="2" height="2"/></svg>'
        ) ?? "";
      expect(two).toContain("<circle");
      expect(two).toContain("<p>mid</p>");
      expect(two).toContain("<rect");

      const unclosed = sanitizeEntryHtml('<p>a</p><svg><circle r="1">') ?? "";
      expect(unclosed).toContain("<p>a</p>");
      expect(unclosed).toContain("<circle");
    });
  });

  describe("additional XSS hardening (sanitize-html internals)", () => {
    it("drops inline style attributes (CSS-based vectors)", () => {
      const out = sanitizeEntryHtml('<p style="position:fixed;inset:0">x</p>') ?? "";
      expect(out).not.toContain("style");
      expect(out).toBe("<p>x</p>");
    });

    it("strips javascript: regardless of case/whitespace", () => {
      expect(sanitizeEntryHtml('<a href="\\tJAVASCRIPT:alert(1)">x</a>')).not.toContain(
        "javascript"
      );
    });

    it("strips dangerous srcset entries on images", () => {
      const out = sanitizeEntryHtml('<img srcset="javascript:alert(1) 1x">') ?? "";
      expect(out).not.toContain("javascript");
    });
  });

  describe("unpaired end tags (issue #1455)", () => {
    // lol_html can only remove an end tag it can pair with an open element, so
    // a stray `</body>`/`</html>` used to pass straight through — and every
    // server-side tree build of the output then stopped there, silently
    // truncating narration and AI summaries. The allow-list has to cover
    // end tags too.
    it("drops end tags for tags the allow-list doesn't keep", () => {
      expect(sanitizeEntryHtml("<p>a</p></body><p>b</p></html><p>c</p>")).toBe(
        "<p>a</p><p>b</p><p>c</p>"
      );
      expect(sanitizeEntryHtml("<p>a</p></HEAD><p>b</p>")).toBe("<p>a</p><p>b</p>");
      expect(sanitizeEntryHtml("<p>a</p></script><p>b</p>")).toBe("<p>a</p><p>b</p>");
    });

    it("keeps a stray end tag for an allow-listed tag", () => {
      // Harmless everywhere (a browser and linkedom both ignore it), and
      // dropping it would be a byte change nothing asked for.
      expect(sanitizeEntryHtml("<p>a</p></div><p>b</p>")).toBe("<p>a</p></div><p>b</p>");
    });

    it("leaves end-tag-shaped text that isn't an end tag alone", () => {
      const attr = '<p title="</body>">a</p>';
      expect(sanitizeEntryHtml(attr)).toBe(attr);
    });

    it("keeps the whole document parseable server-side", () => {
      // The user-visible symptom: narration and summaries parse the sanitized
      // HTML with linkedom, which ends the body at a `</body>`.
      const html = sanitizeEntryHtml("<p>a</p></body><p>b</p><p>c</p>") ?? "";
      expect(narrated(narrationOf(html))).toEqual(["a", "b", "c"]);
      expect(htmlToPlainText(html)).toBe("a\n\nb\n\nc");
    });
  });

  describe("legitimate content is preserved", () => {
    it("keeps headings, lists, blockquotes, code, and tables", () => {
      const html =
        "<h2>Title</h2><ul><li>a</li></ul><blockquote>q</blockquote>" +
        '<pre><code>x = 1</code></pre><table><tr><td colspan="2">c</td></tr></table>';
      const out = sanitizeEntryHtml(html) ?? "";
      expect(out).toContain("<h2>");
      expect(out).toContain("<li>");
      expect(out).toContain("<blockquote>");
      expect(out).toContain("<code>");
      expect(out).toContain('colspan="2"');
    });

    it("strips iframes from non-allow-listed hosts (phishing/tracking surface)", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://evil.example/fake-login" allowfullscreen></iframe>'
        ) ?? "";
      expect(out).not.toContain("<iframe");
      expect(out).not.toContain("evil.example");
    });

    it("keeps data: image URIs", () => {
      const out = sanitizeEntryHtml('<img src="data:image/png;base64,iVBOR">') ?? "";
      expect(out).toContain("data:image/png;base64");
    });

    it("keeps data:image/svg+xml image URIs (passive image context)", () => {
      const out = sanitizeEntryHtml('<img src="data:image/svg+xml,%3Csvg%3E%3C/svg%3E">') ?? "";
      expect(out).toContain("data:image/svg+xml");
    });

    it("drops non-image data: URIs from img src (no data:text/html sink)", () => {
      const out = sanitizeEntryHtml('<img src="data:text/html,<script>alert(1)</script>">') ?? "";
      expect(out).not.toContain("data:text/html");
      expect(out).not.toContain("<script");
    });

    it("drops the whole srcset when a candidate is a non-image data: URI", () => {
      const out =
        sanitizeEntryHtml('<img src="a.png" srcset="data:text/html,x 1x, b.png 2x">') ?? "";
      expect(out).not.toContain("srcset");
      expect(out).not.toContain("data:text/html");
    });

    it("keeps GFM task-list checkboxes so done and not-done differ (issue #1439)", () => {
      const out =
        sanitizeEntryHtml(
          '<ul><li><input type="checkbox" checked="" disabled=""> done</li>' +
            '<li><input type="checkbox" disabled=""> todo</li></ul>'
        ) ?? "";
      expect(out).toContain('<input type="checkbox" checked="" disabled="">');
      expect(out).toContain('<input type="checkbox" disabled="">');
    });

    it("rebuilds the checkbox so it carries no form binding or handler", () => {
      const out =
        sanitizeEntryHtml(
          '<input type="checkbox" name="a" value="b" form="f" onclick="alert(1)">'
        ) ?? "";
      expect(out).toBe('<input type="checkbox" disabled="">');
    });

    it("removes every non-checkbox input (entry content has no forms)", () => {
      const out = sanitizeEntryHtml('<p>a</p><input type="text" value="x"><p>b</p>') ?? "";
      expect(out).toBe("<p>a</p><p>b</p>");
    });

    it("keeps Markdown table alignment but only for real alignments", () => {
      const out =
        sanitizeEntryHtml(
          '<table><tr><th align="center">h</th><td align="right">v</td>' +
            '<td align="url(javascript:alert(1))">w</td></tr></table>'
        ) ?? "";
      expect(out).toContain('align="center"');
      expect(out).toContain('align="right"');
      expect(out).not.toContain("javascript");
    });

    it("preserves the narration data-para-id attribute", () => {
      const out = sanitizeEntryHtml('<p data-para-id="3">x</p>') ?? "";
      expect(out).toContain('data-para-id="3"');
    });

    it("preserves ARIA role/aria-* hooks (footnote assistive-tech semantics)", () => {
      // LessWrong-style footnotes carry doc-* roles that screen readers use to
      // announce footnotes; these attributes are inert and must survive.
      const html =
        '<sup><a href="#fn1" id="fnref1" role="doc-noteref" aria-describedby="fn1">1</a></sup>' +
        '<ol role="doc-endnotes"><li id="fn1" role="doc-endnote" aria-label="Footnote 1">note</li></ol>';
      const out = sanitizeEntryHtml(html) ?? "";
      expect(out).toContain('role="doc-noteref"');
      expect(out).toContain('role="doc-endnotes"');
      expect(out).toContain('role="doc-endnote"');
      expect(out).toContain('aria-label="Footnote 1"');
      // The footnote's id, its link and its ARIA reference are namespaced as a
      // set, so the link still lands on the note and the reference still
      // resolves (#1425).
      expect(out).toContain('href="#uc-fn1"');
      expect(out).toContain('id="uc-fn1"');
      expect(out).toContain('aria-describedby="uc-fn1"');
    });
  });

  describe("YouTube embed iframes (issue #1115)", () => {
    it("keeps a YouTube embed, rewritten to youtube-nocookie with forced sandbox", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" width="560" height="315"></iframe>'
        ) ?? "";
      expect(out).toContain('src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ"');
      expect(out).toContain('sandbox="allow-scripts allow-same-origin');
      expect(out).toContain('loading="lazy"');
      expect(out).toContain('width="560"');
      expect(out).toContain('height="315"');
    });

    it("normalizes protocol-relative embed srcs", () => {
      const out =
        sanitizeEntryHtml('<iframe src="//www.youtube.com/embed/abc123def45"></iframe>') ?? "";
      expect(out).toContain('src="https://www.youtube-nocookie.com/embed/abc123def45"');
    });

    it("keeps playback params but drops autoplay and JS-API params", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ?start=30&autoplay=1&enablejsapi=1"></iframe>'
        ) ?? "";
      expect(out).toContain("start=30");
      expect(out).not.toContain("autoplay");
      expect(out).not.toContain("enablejsapi");
    });

    it("keeps playlist embeds", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://www.youtube.com/embed/videoseries?list=PL0123abc"></iframe>'
        ) ?? "";
      expect(out).toContain(
        'src="https://www.youtube-nocookie.com/embed/videoseries?list=PL0123abc"'
      );
    });

    it("overrides a feed-supplied sandbox/allow with the forced values", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://www.youtube.com/embed/dQw4w9WgXcQ" sandbox="allow-top-navigation" allow="autoplay"></iframe>'
        ) ?? "";
      expect(out).not.toContain("allow-top-navigation");
      expect(out).not.toContain('allow="autoplay"');
    });

    it("removes YouTube iframes that are not embed URLs", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://www.youtube.com/watch?v=dQw4w9WgXcQ"></iframe><p>x</p>'
        ) ?? "";
      expect(out).toBe("<p>x</p>");
    });

    it("removes iframes with dangerous or missing srcs entirely", () => {
      expect(sanitizeEntryHtml('<iframe src="javascript:alert(1)"></iframe>')).toBe("");
      expect(sanitizeEntryHtml("<iframe></iframe>")).toBe("");
      expect(
        sanitizeEntryHtml('<iframe src="https://www.youtube.com.evil.com/embed/x"></iframe>')
      ).toBe("");
    });
  });

  describe("other allow-listed embed providers (issue #922)", () => {
    it("keeps a Vimeo embed with a forced sandbox", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://player.vimeo.com/video/76979871?h=abc" width="640" height="360"></iframe>'
        ) ?? "";
      expect(out).toContain('src="https://player.vimeo.com/video/76979871?h=abc"');
      expect(out).toContain('sandbox="allow-scripts');
      expect(out).toContain('loading="lazy"');
      expect(out).toContain('width="640"');
    });

    it("keeps a Spotify embed", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT"></iframe>'
        ) ?? "";
      expect(out).toContain('src="https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT"');
    });

    it("keeps a SoundCloud player pointing at SoundCloud", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F123"></iframe>'
        ) ?? "";
      expect(out).toContain("w.soundcloud.com/player/");
      expect(out).toContain("api.soundcloud.com");
    });

    it("keeps a Bandcamp EmbeddedPlayer", () => {
      const out =
        sanitizeEntryHtml(
          '<iframe src="https://bandcamp.com/EmbeddedPlayer/album=123/size=large/"></iframe>'
        ) ?? "";
      expect(out).toContain("bandcamp.com/EmbeddedPlayer/album=123/size=large/");
    });

    it("keeps a CodePen embed", () => {
      const out =
        sanitizeEntryHtml('<iframe src="https://codepen.io/team/embed/abcDEF"></iframe>') ?? "";
      expect(out).toContain('src="https://codepen.io/team/embed/abcDEF"');
    });
  });

  describe("pathologically nested markup", () => {
    // The MathJax and SVG passes build a DOM and walk it recursively, so
    // without a depth cap a few hundred KB of nesting overflows the stack —
    // which is a SIGSEGV, not a catchable exception, so it kills the whole
    // process instead of failing one sanitize call. Sanitization runs on
    // every read, so one such stored entry would crash the app server on
    // every read of it (including whole Google Reader stream-contents
    // batches). Hence the child process: an in-process regression would take
    // the vitest worker down with every other test in it.
    function sanitizeInChildProcess(makeHtml: string): { html: string; warnings: string[] } {
      const stdout = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { sanitizeEntryHtml } from "@lion-reader/sanitizer";
           process.stdout.write(JSON.stringify(sanitizeEntryHtml(${makeHtml})));`,
        ],
        { encoding: "utf8", cwd: path.resolve(import.meta.dirname, "../..") }
      );
      return JSON.parse(stdout) as { html: string; warnings: string[] };
    }

    it("drops a deeply nested <svg> instead of crashing the process", () => {
      const result = sanitizeInChildProcess(
        `"<svg>" + "<g>".repeat(20000) + "x" + "</g>".repeat(20000) + "</svg>"`
      );
      expect(result.html).toBe("x");
      expect(result.warnings.join(" ")).toContain("nested deeper than");
    });

    it("passes a deeply nested <mjx-container> through instead of crashing the process", () => {
      const result = sanitizeInChildProcess(
        `"<mjx-container><mjx-math>" + "<mjx-mrow>".repeat(20000) + "x" +
         "</mjx-mrow>".repeat(20000) + "</mjx-math></mjx-container>"`
      );
      // Spliced through verbatim, so the allow-list pass strips the mjx-*
      // wrappers and keeps the text.
      expect(result.html).toBe("x");
      expect(result.warnings.join(" ")).toContain("nested deeper than");
    });

    it("still sanitizes normal-depth SVG and MathJax around a pathological one", () => {
      const result = sanitizeInChildProcess(
        `'<svg viewBox="0 0 1 1"><circle r="1"/></svg>' +
         "<svg>" + "<g>".repeat(20000) + "x" + "</g>".repeat(20000) + "</svg>" +
         '<mjx-container><mjx-math><mjx-mi><mjx-c class="mjx-c1D465"></mjx-c></mjx-mi></mjx-math></mjx-container>'`
      );
      expect(result.html).toContain('viewBox="0 0 1 1"');
      expect(result.html).toContain("<circle");
      expect(result.html).toContain("<mi>\u{1D465}</mi>");
    });
  });
});

/**
 * Fatal sanitizer failures must degrade to "no content", not to an exception.
 *
 * lol_html refuses to rewrite a text-content start tag (`<style>`, `<title>`,
 * `<xmp>`, `<iframe>`, `<noembed>`) that appears while a `<select>` is open, or
 * anywhere after a `<frameset>` —
 * a streaming rewriter genuinely cannot tell whether a tree builder would keep
 * or ignore it, and guessing is the `<select><xmp><script>` mXSS gadget. It
 * therefore errors, and the native module surfaces that as a thrown JS error.
 * Nothing on the read path catches it, so before this handling a single such
 * entry was a permanent 500 for `entries.get` and for the whole Google Reader
 * `stream-contents` batch it appeared in.
 *
 * The guard is deliberately left in place; the wrapper is what has to cope.
 */
describe("sanitizer failure handling", () => {
  /** Markup that makes the native sanitizer throw, one per text-content tag. */
  const AMBIGUOUS = [
    ["<style> after an open <select>", "<div><select><option>a</div><style>x</style>"],
    ["<xmp> after an open <select>", "<select><xmp>x"],
    ["<title> after an open <select>", "<select><title>t</title>"],
    ["<iframe> after an open <select>", "<select><iframe>x"],
    // Accepted (#2457): lol_html can't rule out a frameset document either.
    ["<style> after a <frameset>", "<frameset><style>x</style>"],
    [
      "an embed after a closed <frameset>",
      '<p>a</p><frameset></frameset><iframe src="https://www.youtube.com/embed/abc123"></iframe>',
    ],
  ] as const;

  /**
   * `logger.error` writes through `console.error`, so spying on the global is
   * enough to assert the failure was reported — no internal module is mocked.
   */
  function captureErrorLogs(): { calls: () => string[] } {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    return { calls: () => spy.mock.calls.map((args) => args.join(" ")) };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each(AMBIGUOUS)("%s", (_name, html) => {
    it("returns null instead of throwing (sync)", () => {
      const logs = captureErrorLogs();
      expect(sanitizeEntryHtml(html)).toBeNull();
      expect(logs.calls().join("\n")).toContain("Sanitizer failed");
    });

    it("returns null instead of throwing (async, inline path)", async () => {
      const logs = captureErrorLogs();
      await expect(sanitizeEntryHtmlAsync(html)).resolves.toBeNull();
      expect(logs.calls().join("\n")).toContain("Sanitizer failed");
    });

    it("returns null instead of throwing (async, thread-pool path)", async () => {
      // Above the ~10 KB inline threshold, so this exercises the native async
      // task rather than falling back to the synchronous wrapper.
      const large = `${html}<p>${"padding ".repeat(2000)}</p>`;
      expect(large.length).toBeGreaterThan(10 * 1024);
      const logs = captureErrorLogs();
      await expect(sanitizeEntryHtmlAsync(large)).resolves.toBeNull();
      expect(logs.calls().join("\n")).toContain("Sanitizer failed");
    });
  });

  it("logs the input's length and hash so the offending entry can be found", () => {
    const logs = captureErrorLogs();
    const html = "<p>private-article-text</p><select><xmp>x";
    expect(sanitizeEntryHtml(html)).toBeNull();
    const line = logs.calls().join("\n");
    expect(line).toContain(`"htmlLength":${html.length}`);
    // sha256 of the raw content, which is what the DB stores.
    expect(line).toContain(
      `"htmlSha256":"${createHash("sha256").update(html, "utf8").digest("hex")}"`
    );
    // Never the untrusted body itself — saved articles can be private.
    expect(line).not.toContain("private-article-text");
  });

  it("leaves ordinary content alone and logs nothing", () => {
    const logs = captureErrorLogs();
    expect(sanitizeEntryHtml("<p>Hello <b>world</b></p>")).toBe("<p>Hello <b>world</b></p>");
    // A <select> on its own, and a <style> on its own, are both fine.
    expect(sanitizeEntryHtml("<select><option>a</option></select><p>x</p>")).toBe("<p>x</p>");
    expect(sanitizeEntryHtml("<style>p{color:red}</style><p>x</p>")).toBe("<p>x</p>");
    expect(logs.calls()).toEqual([]);
  });
});
