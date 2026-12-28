/**
 * fast-check generators for hostile entry HTML. Built from pieces that have
 * produced real bypasses (raw text, foreign content, table/select tree
 * rearrangement, half-tags, entity-encoded schemes), combined grammatically and
 * then mutated at the byte level, so the shapes no hand-written example covers
 * still come up.
 */

import * as fc from "fast-check";

// prettier-ignore
const TAGS = [
  // allow-listed
  "p", "div", "span", "a", "b", "i", "img", "picture", "source", "video", "audio", "track",
  "table", "tbody", "tr", "td", "th", "caption", "colgroup", "col", "ul", "li", "pre", "code",
  "details", "summary", "figure", "blockquote", "h1", "br", "hr", "input", "iframe", "time",
  "ruby", "rt", "bdo", "q",
  // MathML / SVG and their breakouts
  "math", "mi", "mo", "mn", "ms", "mtext", "mglyph", "malignmark", "annotation-xml", "annotation",
  "semantics", "maction", "mstyle", "svg", "g", "desc", "title", "text", "foreignObject", "image",
  "feImage", "use", "animate", "set", "font", "center",
  // raw text, RCDATA and other parser-mode changers
  "script", "style", "xmp", "noembed", "noframes", "noscript", "plaintext", "textarea", "template",
  "select", "option", "optgroup", "frameset", "object", "embed", "form", "button", "base", "meta",
  "link", "keygen", "listing", "body", "html", "head", "isindex", "image", "x", "mjx-container",
  "mjx-math", "a-b",
] as const;

// prettier-ignore
const ATTR_NAMES = [
  "href", "src", "srcset", "xlink:href", "onerror", "onload", "OnClick", "style", "id", "name",
  "class", "target", "rel", "title", "alt", "action", "formaction", "poster", "background", "data",
  "srcdoc", "sandbox", "allow", "encoding", "attributeName", "values", "to", "from", "is",
  "http-equiv", "content", "type", "checked", "align", "aria-describedby", "for", "data-x",
  "xmlns", "xmlns:xlink", "dir", "lang", "role", "width", "colspan",
] as const;

const URLS = [
  "javascript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "java&#x09;script:alert(1)",
  "java\tscript:alert(1)",
  "&#106;avascript:alert(1)",
  "&#x6A;avascript&colon;alert(1)",
  "\u0001javascript:alert(1)",
  " javascript:alert(1)",
  "javascript&#58;alert(1)",
  "jav&#x0A;ascript:alert(1)",
  "vbscript:msgbox(1)",
  "data:text/html,<script>alert(1)</script>",
  "data:image/svg+xml,<svg onload=alert(1)>",
  "data:image/png;base64,AAAA",
  " data:image/png;base64,AAAA",
  "https://example.com/a?b=1&c=2",
  "http://example.com",
  "//example.com/x",
  "\\\\example.com/x",
  "/\\example.com",
  "#frag",
  "#",
  "/relative",
  "mailto:a@b.c",
  "tel:1",
  "x, javascript:alert(1) 2x",
  "a.png 1x, javascript:alert(1) 2x",
  "https://www.youtube.com/embed/abc123",
  "https://player.vimeo.com/video/1",
  "https://www.youtube.com.evil.com/embed/x",
  "&quot;onerror=alert(1)//",
  "alert(1)",
  "text/html",
  "allow-scripts allow-same-origin",
  "refresh",
  "0;url=javascript:alert(1)",
  "footnote",
  "",
] as const;

// prettier-ignore
const TEXTS = [
  "a", " ", "<", ">", "&", '"', "'", "`", "=", "/", "&amp;", "&lt;", "&#60;", "&#x3c;", "&lt",
  "&am", "-->", "--!>", "<!--", "<!-->", "<!--->", "<!-- c --!>", "<![CDATA[", "]]>", "</", "</>",
  "<?", "<!", "\0", "\r\n", " ", "😀", "&#0;", "&#x110000;", "<<", "alert(1)",
  "<img src=x onerror=alert(1)>", "</script>", "</style>", "</title>", "</textarea>",
  "</noscript>", "</xmp>", "</iframe>", "</math>", "</svg>", "</p>", "</table>", "</select>",
  "</template>", "</body>", "</html>",
] as const;

const quotes = fc.constantFrom('"', "'", "");

const attribute: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom(...ATTR_NAMES),
    fc.oneof(fc.constantFrom(...URLS), fc.constantFrom(...TEXTS)),
    quotes,
    fc.constantFrom(" ", "\t", "/", "\n", " /")
  )
  .map(([name, value, q, sep]) => {
    if (q === "" && value === "") return `${sep}${name}`;
    const v = q === "" ? value.replace(/[\s>]/g, "") : value.split(q).join("");
    return `${sep}${name}=${q}${v}${q}`;
  });

const openTag: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom(...TAGS),
    fc.array(attribute, { maxLength: 3 }),
    fc.constantFrom(">", " >", "/>", "", ">"),
    fc.boolean()
  )
  .map(
    ([tag, attrs, close, upper]) => `<${upper ? tag.toUpperCase() : tag}${attrs.join("")}${close}`
  );

const closeTag: fc.Arbitrary<string> = fc
  .tuple(fc.constantFrom(...TAGS), fc.constantFrom(">", " >", "", " x>"))
  .map(([tag, close]) => `</${tag}${close}`);

const token = fc.oneof(
  { weight: 4, arbitrary: openTag },
  { weight: 3, arbitrary: closeTag },
  { weight: 3, arbitrary: fc.constantFrom(...TEXTS) }
);

/** A sequence of tags, attributes and text, not necessarily well-formed. */
const hostileHtml: fc.Arbitrary<string> = fc
  .array(token, { minLength: 1, maxLength: 14 })
  .map((tokens) => tokens.join(""));

/** Well-nested markup: the shapes real feeds send, for properties about structure. */
const nestedHtml: fc.Arbitrary<string> = fc.letrec((tie) => ({
  node: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.constantFrom(...TEXTS),
    fc
      .tuple(
        fc.constantFrom(...TAGS),
        fc.array(attribute, { maxLength: 2 }),
        fc.array(tie("node"), { maxLength: 4 })
      )
      .map(([tag, attrs, children]) => `<${tag}${attrs.join("")}>${children.join("")}</${tag}>`)
  ),
})).node as fc.Arbitrary<string>;

/** `base` with a few bytes inserted, deleted or duplicated. */
function mutate(base: string): fc.Arbitrary<string> {
  const edit = fc.tuple(
    fc.nat(),
    fc.constantFrom("insert", "delete", "duplicate"),
    fc.constantFrom(
      "<",
      ">",
      "/",
      '"',
      "'",
      "=",
      " ",
      "\0",
      "&",
      "-",
      "!",
      "?",
      "\n",
      "a",
      "<svg>",
      "<math>"
    )
  );
  return fc.array(edit, { minLength: 1, maxLength: 4 }).map((edits) => {
    let s = base;
    for (const [pos, kind, piece] of edits) {
      const i = s.length === 0 ? 0 : pos % (s.length + 1);
      if (kind === "insert") s = s.slice(0, i) + piece + s.slice(i);
      else if (kind === "delete") s = s.slice(0, i) + s.slice(i + 1 + (pos % 3));
      else s = s.slice(0, i) + s.slice(i, i + 1 + (pos % 8)) + s.slice(i);
    }
    return s;
  });
}

/** Generated markup with byte-level damage, which reaches tokenizer states grammars miss. */
const mutatedHtml: fc.Arbitrary<string> = fc
  .oneof(hostileHtml, nestedHtml)
  .chain((base) => mutate(base));

export const anyHostileHtml: fc.Arbitrary<string> = fc.oneof(hostileHtml, nestedHtml, mutatedHtml);
