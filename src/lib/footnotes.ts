/**
 * Footnote detection for rendered article HTML, so the reader can preview a
 * footnote when the pointer rests on its marker.
 *
 * Feeds mark footnotes up in many dialects (DPUB-ARIA `doc-noteref`, Pandoc
 * and markdown-it `fnref`/`fn`, Substack `footnote-anchor`, Wikipedia
 * `cite_note`, the ForumMagnum CKEditor plugin, bare `<sup><a href="#1">`), so
 * this works from structure rather than one dialect: an in-page link that
 * points *forward* to a block and looks like a note marker, or whose target
 * looks like a note. Anything it doesn't recognize keeps its plain
 * jump-to-anchor behavior, so a miss costs nothing; a false positive (a table
 * of contents link popping up a section) is the failure to avoid.
 *
 * The content is already sanitized (the services layer sanitizes on read), so
 * the preview clones the rendered nodes rather than re-parsing any HTML.
 */

/** Blocks that can hold one note's text, nearest first. */
const NOTE_BODY_SELECTOR = "li, aside, dd, p, div, td, blockquote";

/** ids/classes naming a footnote, an endnote, or a reference list. */
const NOTE_NAME = /foot|endnote|cite[-_]?note|reference|(?:^|[^a-z])(?:fn|notes?)(?:[^a-z]|$)/i;

/** ids/classes naming the marker side of a footnote. */
const NOTE_REF_NAME = /foot|fnref|noteref|cite[-_]?ref/i;

/** Marker text: `1`, `[12]`, `(3)`, `a`, `*`, `†`, `‡`, `§`. */
const MARKER_TEXT = /^(?:[[(]?(?:\d{1,4}|[a-z])[\])]?|[*†‡§¶]{1,3})$/i;

const NOTE_ROLES = new Set(["doc-endnote", "doc-footnote", "doc-endnotes", "note"]);

/** Footnote-list wrappers we never treat as one note: they hold every note. */
const LIST_OR_SECTION = new Set(["OL", "UL", "SECTION", "NAV", "ARTICLE", "HEADER", "FOOTER"]);

function namesNote(element: Element, pattern: RegExp): boolean {
  return pattern.test(element.id) || pattern.test(element.getAttribute("class") ?? "");
}

/** The element an in-page `href` points at, inside `container`. */
function resolveFragment(href: string, container: Element): Element | null {
  if (!href.startsWith("#") || href.length < 2) return null;
  let id: string;
  try {
    id = decodeURIComponent(href.slice(1));
  } catch {
    id = href.slice(1);
  }
  // Escaped for a quoted attribute value (control characters as hex escapes).
  const escaped = id
    .replace(/["\\]/g, "\\$&")
    .replace(/[\0-\x1f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `);
  // Article ids aren't prefixed, so look inside the article, not the document.
  return container.querySelector(`[id="${escaped}"], a[name="${escaped}"]`);
}

function isAfter(reference: Node, other: Node): boolean {
  return (
    (reference.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
    !reference.contains(other)
  );
}

function looksLikeMarker(anchor: HTMLAnchorElement): boolean {
  if (anchor.getAttribute("role") === "doc-noteref") return true;
  if (anchor.closest("sup") || anchor.querySelector("sup")) return true;
  if (namesNote(anchor, NOTE_REF_NAME)) return true;
  const parent = anchor.parentElement;
  if (parent && parent.tagName === "SPAN" && namesNote(parent, NOTE_REF_NAME)) return true;
  return MARKER_TEXT.test(anchor.textContent?.trim() ?? "");
}

function looksLikeNote(body: Element, container: Element): boolean {
  for (let el: Element | null = body; el && el !== container; el = el.parentElement) {
    if (NOTE_ROLES.has(el.getAttribute("role") ?? "")) return true;
    if (namesNote(el, NOTE_NAME)) return true;
  }
  return false;
}

/**
 * The note an in-page link previews, or null when the link isn't a footnote
 * marker (or its target can't be shown on its own).
 */
export function findFootnote(anchor: HTMLAnchorElement, container: Element): Element | null {
  const target = resolveFragment(anchor.getAttribute("href") ?? "", container);
  // Notes follow their marker; a link back up the page is a back-link.
  if (!target || !isAfter(anchor, target)) return null;

  const body = LIST_OR_SECTION.has(target.tagName)
    ? null
    : target.matches(NOTE_BODY_SELECTOR)
      ? target
      : target.closest(NOTE_BODY_SELECTOR);
  if (!body || body === container || !container.contains(body) || body.contains(anchor)) {
    return null;
  }
  // A heading or a whole list is a section, not a note (table-of-contents links).
  if (body.querySelector("h1, h2, h3, h4, h5, h6, ol ol, section")) return null;
  // Both sides must agree a marker isn't a bare in-page link to some paragraph,
  // unless one side says so explicitly.
  const marker = looksLikeMarker(anchor);
  const note = looksLikeNote(body, container);
  if (!marker && !note) return null;
  if (!body.textContent?.trim()) return null;
  return body;
}

/**
 * A copy of `note` to show in a preview: without ids (the original is still on
 * the page, so copies would duplicate them) and without its back-links to the
 * text (links that point up the page), which make no sense out of place.
 */
export function cloneFootnote(note: Element, container: Element): DocumentFragment {
  const clone = note.cloneNode(true) as Element;
  const originals = note.querySelectorAll("a[href^='#']");
  const copies = clone.querySelectorAll("a[href^='#']");
  originals.forEach((original, index) => {
    const target = resolveFragment(original.getAttribute("href") ?? "", container);
    if (target && !isAfter(note, target) && !note.contains(target)) {
      // Drop the back-link along with a wrapper that holds nothing else
      // (`<sup><a>↩</a></sup>`, LessWrong's `<span class="footnote-back-link">`).
      let removable: Element = copies[index];
      while (
        removable.parentElement &&
        removable.parentElement !== clone &&
        removable.parentElement.textContent?.trim() === removable.textContent?.trim()
      ) {
        removable = removable.parentElement;
      }
      removable.remove();
    }
  });
  for (const el of [clone, ...clone.querySelectorAll("[id], a[name]")]) {
    el.removeAttribute("id");
    if (el.tagName === "A") el.removeAttribute("name");
  }
  const fragment = document.createDocumentFragment();
  fragment.append(...clone.childNodes);
  return fragment;
}

export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface Size {
  width: number;
  height: number;
}

/** Gap between the marker and the preview, and between the preview and the visible area's edge, in px. */
export const FOOTNOTE_POPOVER_GAP = 6;
export const FOOTNOTE_POPOVER_MARGIN = 8;

/**
 * Where to put a preview of `size` (its full, uncapped size) for a marker at
 * `marker`, within the visible area `bounds` (the article's scroll area):
 * above the marker, over text already read, unless it fits better below,
 * where it would cover what comes next. Centered on the marker but kept
 * inside `bounds`, with `maxHeight` the room on the chosen side, so a long
 * note scrolls instead of covering its own marker.
 */
export function placeFootnotePopover(
  marker: Rect,
  size: Size,
  bounds: Rect
): { top: number; left: number; maxHeight: number } {
  const spaceAbove = marker.top - FOOTNOTE_POPOVER_GAP - FOOTNOTE_POPOVER_MARGIN - bounds.top;
  const spaceBelow = bounds.bottom - FOOTNOTE_POPOVER_MARGIN - FOOTNOTE_POPOVER_GAP - marker.bottom;
  const above = size.height <= spaceAbove || spaceAbove >= spaceBelow;
  const maxHeight = Math.max(0, above ? spaceAbove : spaceBelow);
  const top = above
    ? marker.top - FOOTNOTE_POPOVER_GAP - Math.min(size.height, maxHeight)
    : marker.bottom + FOOTNOTE_POPOVER_GAP;

  const centered = (marker.left + marker.right) / 2 - size.width / 2;
  const minLeft = bounds.left + FOOTNOTE_POPOVER_MARGIN;
  const maxLeft = bounds.right - FOOTNOTE_POPOVER_MARGIN - size.width;
  const left = Math.max(minLeft, Math.min(centered, maxLeft));
  return { top, left, maxHeight };
}
