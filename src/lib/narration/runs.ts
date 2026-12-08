/**
 * The narration walk: how an entry's HTML becomes speech.
 *
 * Narration has to say every word of an entry exactly once, and point each
 * spoken paragraph at an element to highlight. Both come out of a single
 * depth-first walk that partitions the document's text into **runs**: a run is
 * a stretch of text with no block boundary in it, owned by the block that
 * encloses it.
 *
 * That partition is what makes coverage structural instead of rule-based. The
 * walk used to start from a list of elements that narrate and then decide, per
 * shape, who spoke for whom — so text in an element no rule claimed was
 * silently dropped, and text two rules claimed was said twice (issues #1441,
 * #1445, #1451). Here every text node lands in exactly one run, so a tag
 * classified wrongly moves a paragraph *boundary* rather than losing or
 * duplicating words.
 *
 * The runs are spoken verbatim by the TTS engine, and each names the
 * `data-para-id` it highlights (`./client-paragraph-ids`).
 *
 * @module narration/runs
 */

import { isBlockTag, isNonProseTag, narrationTargets } from "./block-elements";
import { mathSpeech } from "./math-speech";
import { buildAlignedNarration, type ParagraphMapEntry } from "./paragraph-map";

const SCRIPTABLE = "0123456789+-−=()";

/** Each {@link SCRIPTABLE} character's script form, and each script character as itself. */
function scriptForms(scripts: string): Map<string, string> {
  const forms = Array.from(scripts);
  return new Map([
    ...Array.from(SCRIPTABLE, (char, index): [string, string] => [char, forms[index]]),
    ...forms.map((char): [string, string] => [char, char]),
  ]);
}

const SUPERSCRIPTS = scriptForms("⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾");
const SUBSCRIPTS = scriptForms("₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎");
const ORDINAL_SUFFIX = /^(st|nd|rd|th)$/i;

/**
 * A `<sup>`/`<sub>`'s text as a TTS engine should get it. An HTML superscript
 * can be a footnote ("2019.<sup>1</sup>") or an exponent ("10<sup>12</sup>"),
 * and only context tells them apart, so digits become Unicode script
 * characters ("2019.¹", "10¹²") and the engine judges which it is. An
 * ordinal's suffix ("50<sup>th</sup>") stays on its number. Anything else is
 * kept apart from its base: run together, "10" and "12" are read as one number
 * (issue #2310).
 */
function spokenScript(tagName: string, inner: string): string {
  const forms = tagName === "sup" ? SUPERSCRIPTS : SUBSCRIPTS;
  const chars = Array.from(inner);
  if (chars.every((char) => forms.has(char))) return chars.map((char) => forms.get(char)).join("");
  return tagName === "sup" && ORDINAL_SUFFIX.test(inner) ? inner : ` ${inner}`;
}

/** One spoken paragraph and the element it highlights. */
export interface NarrationRun {
  /**
   * Index of the element to highlight in `narrationTargets` — its
   * `data-para-id`. `-1` when the text has no element of its own (a bare run at
   * the top level of the document); it is still spoken, just not highlighted.
   */
  o: number;
  /** The text to narrate, already in speakable form. */
  text: string;
}

/**
 * Where a `<br><br>` ended a paragraph.
 *
 * A marker rather than a newline because source formatting must not break a
 * paragraph — a feed that wraps its `<p>` text at 72 columns means nothing by
 * it. A parser is meant to drop a raw NUL, but `appendWords` strips them anyway
 * rather than let a stray one fake a paragraph break.
 */
const BREAK = "\u0000";

/** `Node.ELEMENT_NODE` etc., which linkedom doesn't expose as globals. */
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/**
 * How deep the walk descends before speaking what is left as one paragraph.
 *
 * Nothing a listener can follow nests this far, and the markup is
 * feed-controlled: a document nesting thousands of elements deep would
 * otherwise overflow the stack instead of being narrated.
 */
export const MAX_DEPTH = 64;

/** A table's own structure, which a layout table is walked through. */
const TABLE_STRUCTURE = new Set(["thead", "tbody", "tfoot", "tr", "td", "th"]);
const ROW_GROUPS = new Set(["thead", "tbody", "tfoot"]);

function isTableTag(el: Element | null): boolean {
  const tagName = el?.tagName.toLowerCase() ?? "";
  return tagName === "table" || TABLE_STRUCTURE.has(tagName);
}

/** Whether a table structure element sits where the spec parser would put it. */
function inExpectedParent(el: Element, tagName: string): boolean {
  const parent = el.parentElement?.tagName.toLowerCase() ?? "";
  if (tagName === "td" || tagName === "th") return parent === "tr";
  if (tagName === "tr") return parent === "table" || ROW_GROUPS.has(parent);
  return parent === "table";
}

/** What every level of the walk shares. */
interface WalkContext {
  /** Element → its `data-para-id` number. */
  targets: Map<Element, number>;
  /**
   * Nodes an ancestor's own narration already covered — a figure's image and
   * caption. Shared across nested walks (a table's cells, a caption): a set per
   * walk would reset at those boundaries and say the image a second time.
   */
  consumed: Set<Node>;
}

/**
 * The paragraphs an element's content narrates as, in speech order.
 *
 * @testonly
 */
export function narrationRuns(root: Element): NarrationRun[] {
  const targets = new Map<Element, number>();
  narrationTargets(root).forEach((el, index) => targets.set(el, index));
  return collectRuns(root, { targets, consumed: new Set() }, 0);
}

/** What the TTS engine says for `root`, as the player's paragraphs and the elements they highlight. */
export function directNarration(root: Element): {
  narrationText: string;
  paragraphMap: ParagraphMapEntry[];
} {
  return buildAlignedNarration(narrationRuns(root));
}

function collectRuns(root: Element, ctx: WalkContext, depth: number): NarrationRun[] {
  const { targets, consumed } = ctx;
  /** Runs as they accumulate, each still naming the element it highlights. */
  const runs: { highlight: Element; text: string }[] = [];

  /**
   * The run being accumulated: its text, its owner, and what fed it. The text
   * is kept in pieces so an inline element can rewrite its own words without
   * copying the whole run: a paragraph of thousands of links would otherwise
   * take time quadratic in its length.
   */
  const pieces: string[] = [];
  let owner: Element = root;
  let images = 0;
  let firstImage: Element | null = null;
  let spokeWords = false;
  /** Runs ended so far, including ones that had nothing to push. */
  let flushes = 0;

  const push = (highlight: Element, value: string) => {
    // Two `<br>`s end a paragraph — with any amount of whitespace between them,
    // since `<br />\n<br />` is how feeds write it. Every other run of
    // whitespace, a single `<br>` included, is one space. One pass over each
    // gap: `/\s*\u0000\s*/` rescans a whitespace run from each of its positions.
    const paragraphs = value.replace(/[\s\u0000]+/g, (gap) =>
      gap.indexOf(BREAK) === gap.lastIndexOf(BREAK) ? " " : BREAK
    );
    for (const segment of paragraphs.split(BREAK)) {
      const paragraph = segment.trim();
      if (paragraph) runs.push({ highlight, text: paragraph });
    }
  };

  const flush = () => {
    // An image alone in its run is highlighted as itself rather than as the
    // block around it: `<div><img></div>` is how most editors emit a standalone
    // image, and the highlight CSS has a border for exactly this case.
    const highlight = images === 1 && !spokeWords && firstImage ? firstImage : owner;
    push(highlight, pieces.join(""));
    flushes += 1;
    pieces.length = 0;
    images = 0;
    firstImage = null;
    spokeWords = false;
  };

  const appendWords = (value: string) => {
    // A raw NUL would fake a `<br><br>`, so it never reaches a run.
    const words = value.includes(BREAK) ? value.replaceAll(BREAK, "") : value;
    pieces.push(words);
    if (words.trim()) spokeWords = true;
  };

  const appendImage = (img: Element) => {
    const value = imageText(img);
    if (!value) return;
    images += 1;
    firstImage = images === 1 ? img : null;
    // Padded because nothing else guarantees a gap around the alt text: a
    // caption or a cell's words can butt right up against it.
    pieces.push(` ${value} `);
  };

  const visitChildren = (el: Element, depth: number) => {
    el.childNodes.forEach((child) => visit(child, depth + 1));
  };

  const visitBlock = (el: Element, tagName: string, depth: number) => {
    flush();

    // A code listing isn't read aloud.
    if (tagName === "pre") return;
    if (depth >= MAX_DEPTH) {
      push(el, flatText(el, consumed));
      return;
    }
    if (tagName === "table" && !isLayoutTable(el)) {
      push(el, tableText(el, ctx, depth));
      return;
    }

    // A figure speaks the image it holds together with the caption, which
    // describes that image and nothing else. Both are marked consumed and the
    // walk still descends, so anything else the figure holds — a long
    // description in its own `<p>` — is narrated rather than swallowed.
    const image = figureImage(el, tagName, consumed);
    if (image) {
      const caption = figurePart(el, "figcaption", consumed);
      consumed.add(image);
      if (caption) consumed.add(caption);
      push(el, figureText(image, caption, ctx, depth));
    }

    const enclosing = owner;
    owner = el;
    visitChildren(el, depth);
    flush();
    owner = enclosing;
  };

  /**
   * A link speaks the words it wraps, and nothing else — an anchor with no
   * visible words (`<a href="…"> </a>`, which Substack scatters between linked
   * words) is invisible on the page, so it is silent here too. The one rewrite
   * is a URL as its own link text, which reads as noise: it says where it goes
   * instead, because "(link to example.com)" beats spelling out a URL.
   */
  const visitLink = (el: Element, depth: number) => {
    const href = el.getAttribute("href");
    const runsBefore = runs.length;
    const piecesBefore = pieces.length;

    if (depth >= MAX_DEPTH) appendWords(flatText(el, consumed));
    else visitChildren(el, depth);

    if (!href) return;
    // Either all of it landed in the run being built, or a block inside the
    // link (legal) flushed it as a paragraph of its own.
    if (runs.length === runsBefore) {
      if (pieces.slice(piecesBefore).join("").trim() === href) {
        pieces.length = piecesBefore;
        appendWords(linkTarget(href));
      }
    } else if (runs.length === runsBefore + 1 && runs[runsBefore].text === href) {
      runs[runsBefore].text = linkTarget(href);
    }
  };

  const visitInline = (el: Element, tagName: string, depth: number) => {
    if (tagName === "img") {
      appendImage(el);
      return;
    }
    if (tagName === "br") {
      pieces.push(BREAK);
      return;
    }
    if (tagName === "a") {
      visitLink(el, depth);
      return;
    }
    if (depth >= MAX_DEPTH) {
      appendWords(flatText(el, consumed));
      return;
    }
    if (tagName === "math") {
      appendWords(
        ` ${mathSpeech(el, MAX_DEPTH - depth, (token, depthLeft) =>
          subtreeText(token, ctx, MAX_DEPTH - depthLeft)
        )} `
      );
      return;
    }
    if (tagName === "sup" || tagName === "sub") {
      // Wrapped after the fact rather than read from `textContent`, so whatever
      // is inside (an image's alt text) is still spoken.
      const before = pieces.length;
      const flushesBefore = flushes;
      visitChildren(el, depth);
      if (flushes !== flushesBefore) return;
      const content = pieces.slice(before).join("").replaceAll(BREAK, " ");
      const inner = content.trim();
      if (inner) {
        const wrapped = spokenScript(tagName, inner);
        // Spaces at the element's edges stay outside, between the words.
        const lead = content.slice(0, content.length - content.trimStart().length);
        const trail = content.slice(content.trimEnd().length);
        pieces.length = before;
        pieces.push(`${lead}${wrapped}${trail}`);
      }
      return;
    }
    // Everything else is phrasing content (strong, em, span, …) and
    // continues the run of text around it.
    visitChildren(el, depth);
  };

  const visit = (node: Node, depth: number) => {
    if (consumed.has(node)) return;
    if (node.nodeType === TEXT_NODE) {
      appendWords(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== ELEMENT_NODE) return;

    const el = node as Element;
    const tagName = el.tagName.toLowerCase();
    if (isNonProseTag(tagName)) return;
    if (isBlockTag(tagName)) {
      visitBlock(el, tagName, depth);
      return;
    }
    // Only reached inside a layout table (a data table reads its own cells) —
    // a `<td>` elsewhere, as in `<math>`, is phrasing. Its structure costs no
    // depth, or an email's nesting would spend the budget four levels per table.
    // Structure nested inside structure (`<tr><tbody>`, which linkedom's parse
    // builds and the spec parser never does) does cost depth, so it stays bounded.
    if (TABLE_STRUCTURE.has(tagName) && isTableTag(el.parentElement) && depth < MAX_DEPTH) {
      const cell = tagName === "td" || tagName === "th";
      // A cell is a column of the page, so it ends the run before it. It owns
      // nothing, since cells aren't numbered — its text stays with the table.
      if (cell) flush();
      const cost = inExpectedParent(el, tagName) ? 0 : 1;
      el.childNodes.forEach((child) => visit(child, depth + cost));
      if (cell) flush();
      return;
    }
    visitInline(el, tagName, depth);
  };

  visitChildren(root, depth);
  flush();
  return runs.map((run) => ({ o: targets.get(run.highlight) ?? -1, text: run.text }));
}

/**
 * Whether a table is page layout rather than data, and so is walked like a
 * `<div>` instead of read as one paragraph of rows.
 *
 * Email newsletters (Substack's among them) lay the whole message out in nested
 * tables; read as data, an article became a single paragraph wrapped in
 * "Table: Table: …" (issue #1666). A data cell holds a value — at most one
 * paragraph of it, as Markdown and word processors wrap cells — while a layout
 * cell holds a document: headings or several paragraphs, directly or in the
 * tables nested inside it. A header
 * cell or a caption is something only data has, so either one keeps a table
 * read as data whatever its cells hold.
 */
function isLayoutTable(table: Element): boolean {
  let holdsDocument = false;
  const paragraphs = new Map<Element, number>();
  /** Each element with the cell it sits in, and whether that's a nested table's. */
  const stack: { el: Element; cell: Element | null; nested: boolean }[] = [];
  const pushChildren = (el: Element, cell: Element | null, nested: boolean) => {
    for (const child of Array.from(el.children)) stack.push({ el: child, cell, nested });
  };
  pushChildren(table, null, false);

  while (stack.length > 0) {
    const { el, cell, nested } = stack.pop() as (typeof stack)[number];
    const tagName = el.tagName.toLowerCase();
    if (isNonProseTag(tagName)) continue;
    // A nested table's header cells are its own; the document it holds is the
    // outer table's too, since a wrapper around an email's article is layout.
    if ((tagName === "th" || tagName === "caption") && !nested) return false;
    if (/^h[1-6]$/.test(tagName)) holdsDocument = true;
    if (tagName === "p" && cell) {
      const count = (paragraphs.get(cell) ?? 0) + 1;
      paragraphs.set(cell, count);
      if (count > 1) holdsDocument = true;
    }
    if (tagName === "table") pushChildren(el, null, true);
    else pushChildren(el, tagName === "td" || tagName === "th" ? el : cell, nested);
  }
  return holdsDocument;
}

/** The text of a subtree, as one string — the walk's output, joined. */
function subtreeText(el: Element, ctx: WalkContext, depth: number): string {
  return collectRuns(el, ctx, depth + 1)
    .map((run) => run.text)
    .join(" ");
}

/**
 * Everything an element holds, without descending: the walk's fallback at
 * `MAX_DEPTH`. Not `textContent`, which drops an image's alt text and reads
 * code blocks aloud.
 */
function flatText(el: Element, consumed: Set<Node>): string {
  const parts: string[] = [];
  /** Nodes to read, and the spaces that close a block once its children are. */
  const stack: (Node | string)[] = [el];
  while (stack.length > 0) {
    const node = stack.pop() as Node | string;
    if (typeof node === "string") {
      parts.push(node);
      continue;
    }
    if (consumed.has(node)) continue;
    if (node.nodeType === TEXT_NODE) {
      parts.push(node.textContent ?? "");
      continue;
    }
    if (node.nodeType !== ELEMENT_NODE) continue;

    const child = node as Element;
    const tagName = child.tagName.toLowerCase();
    if (isNonProseTag(tagName)) continue;
    if (tagName === "pre") continue;
    if (tagName === "img") {
      parts.push(` ${imageText(child)} `);
      continue;
    }
    // A line break separates words here as much as anywhere else, and this text
    // is spoken as one paragraph either way.
    if (tagName === "br") {
      parts.push(" ");
      continue;
    }
    // Nor may two blocks' words run together.
    if (isBlockTag(tagName) || TABLE_STRUCTURE.has(tagName)) {
      parts.push(" ");
      stack.push(" ");
    }
    const children = child.childNodes;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
  return parts.join("");
}

/**
 * A data table reads as one paragraph: its caption, then its rows with the cells
 * joined by commas.
 *
 * Read by walking the table rather than by querying for rows and cells, so that
 * everything in it is covered: whatever an author (or a Markdown renderer) put
 * outside the structure is narrated where it sits instead of nowhere. Cells
 * narrate through the walk too — flattening them to `textContent` would drop the
 * alt text of an image in a cell (issue #1445).
 */
function tableText(el: Element, ctx: WalkContext, depth: number): string {
  const parts: string[] = [];

  const readRow = (tr: Element): string => {
    const cells: string[] = [];
    tr.childNodes.forEach((node) => {
      if (node.nodeType === TEXT_NODE) {
        cells.push((node.textContent ?? "").trim());
        return;
      }
      if (node.nodeType !== ELEMENT_NODE) return;
      // A `th`/`td`, or whatever else ended up in the row.
      cells.push(nodeText(node as Element, ctx, depth));
    });
    return cells.filter((cell) => cell.trim()).join(", ");
  };

  const read = (parent: Element) => {
    parent.childNodes.forEach((node) => {
      if (node.nodeType === TEXT_NODE) {
        parts.push((node.textContent ?? "").trim());
        return;
      }
      if (node.nodeType !== ELEMENT_NODE) return;

      const child = node as Element;
      const tagName = child.tagName.toLowerCase();
      if (tagName === "tr") {
        parts.push(readRow(child));
        return;
      }
      // A row group holds rows; anything else (the caption, a stray block) is
      // read where it sits.
      if (tagName === "thead" || tagName === "tbody" || tagName === "tfoot") {
        read(child);
        return;
      }
      parts.push(nodeText(child, ctx, depth));
    });
  };
  read(el);

  return parts.filter((part) => part.trim()).join(". ");
}

/** What an element inside a table's structure contributes. */
function nodeText(el: Element, ctx: WalkContext, depth: number): string {
  const tagName = el.tagName.toLowerCase();
  // Checked here as well as in the walk: a table reads its children as roots of
  // their own sub-walk, which is not a path `visit` sees.
  if (isNonProseTag(tagName)) return "";
  // An image speaks for itself; everything else speaks through its contents.
  return tagName === "img" ? imageText(el) : subtreeText(el, ctx, depth).trim();
}

/** The image a figure narrates as, if it is a figure and it holds one. */
function figureImage(el: Element, tagName: string, consumed: Set<Node>): Element | null {
  return tagName === "figure" ? figurePart(el, "img", consumed) : null;
}

/**
 * Blocks a figure cannot speak through, because they narrate their own subtree:
 * a data table reads its cells (and a layout one isn't worth reaching into), a code block its listing, a nested figure its own
 * image, and a `<figcaption>` is a caption in its own right. Reaching past one
 * would say its contents twice.
 */
const OWN_NARRATION = new Set(["table", "pre", "figure", "figcaption"]);

/**
 * The image or caption a figure speaks for: the first one it holds through
 * wrappers that say nothing of their own (`<figure><div><img></div>` — what
 * WordPress-style editors emit).
 *
 * A wrapper that has text of its own keeps what it holds, because the figure
 * speaking for it would leave that text narrated twice or not at all.
 */
function figurePart(el: Element, selector: string, consumed: Set<Node>): Element | null {
  for (const candidate of Array.from(el.querySelectorAll(selector))) {
    if (consumed.has(candidate)) continue;
    const own = (candidate.textContent ?? "").trim();
    let held = true;
    for (
      let parent = candidate.parentElement;
      parent && parent !== el;
      parent = parent.parentElement
    ) {
      if (
        OWN_NARRATION.has(parent.tagName.toLowerCase()) ||
        (parent.textContent ?? "").trim() !== own
      ) {
        held = false;
        break;
      }
    }
    if (held) return candidate;
  }
  return null;
}

/**
 * A figure's image with the caption nothing else narrates: the caption is the
 * description when there is no alt text, and extra detail when there is.
 */
function figureText(
  image: Element,
  caption: Element | null,
  ctx: WalkContext,
  depth: number
): string {
  const alt = image.getAttribute("alt")?.trim();
  const captionText = caption ? subtreeText(caption, ctx, depth).trim() : "";
  if (alt) return captionText ? `Image: ${alt}. ${captionText}` : `Image: ${alt}`;
  // The caption is the only description there is.
  return captionText ? `Image: ${captionText}` : "";
}

/**
 * What an image contributes to the run it sits in: its alt text. An image
 * with none is decorative or undescribed, and either way says nothing.
 */
function imageText(img: Element): string {
  const alt = img.getAttribute("alt")?.trim();
  return alt ? `Image: ${alt}` : "";
}

/** What a link whose text is its own URL says instead. */
function linkTarget(href: string): string {
  try {
    return `(link to ${new URL(href).hostname})`;
  } catch {
    return `(link to ${href})`;
  }
}
