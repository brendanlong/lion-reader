/**
 * Which element a click on an article means for narration (to seek to, or to
 * mark as where Listen starts) — shared by the web reader and the native app's
 * reader so taps mean the same thing in both.
 *
 * @module narration/seek-target
 */

/** Content whose clicks already do something, so they never seek narration */
const NON_SEEK_TARGETS = "a, button, input, select, textarea, summary, label, video, audio, iframe";

/**
 * The narration element index (`data-para-id`) a click seeks to or marks, or null when
 * the click means something else: following a link or using a control,
 * selecting text (a multi-click), or dismissing a selection. Whether a selection
 * existed has to be captured on `pointerdown` and passed in, because the press
 * that dismisses one collapses it before `click` fires.
 */
export function seekTargetElement(
  event: { target: EventTarget | null; detail: number },
  hadSelectionAtPointerDown: boolean
): number | null {
  if (!(event.target instanceof Element)) return null;
  if (event.target.closest(NON_SEEK_TARGETS)) return null;
  if (event.detail > 1 || hadSelectionAtPointerDown) return null;
  if (window.getSelection()?.isCollapsed === false) return null;

  return narrationElementIndex(event.target.closest("[data-para-id]"));
}

/** A numbered element's narration element index (its `data-para-id`), if it has one. */
function narrationElementIndex(element: Element | null | undefined): number | null {
  const paraId = element?.getAttribute("data-para-id");
  const elementIndex = paraId ? Number(paraId.replace("para-", "")) : NaN;
  return Number.isInteger(elementIndex) ? elementIndex : null;
}

/**
 * The narration element index (`data-para-id`) that "Listen" on a selection
 * starts from: the element the selection starts in or, starting outside the
 * article's text (Select all, the summary, between elements), the first
 * numbered element in `root` it covers. Null for no selection, or one that
 * covers none of `root`'s numbered elements.
 */
export function selectionStartElement(
  selection: Selection | null,
  root: ParentNode
): number | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const container = range.startContainer;
  const start =
    container instanceof Element
      ? (container.childNodes[range.startOffset] ?? container)
      : container;
  const startElement = start instanceof Element ? start : start.parentElement;
  const numbered = startElement?.closest("[data-para-id]");
  if (numbered && root.contains(numbered)) return narrationElementIndex(numbered);
  return narrationElementIndex(
    Array.from(root.querySelectorAll("[data-para-id]")).find((el) => range.intersectsNode(el))
  );
}

/**
 * The narration element index (`data-para-id`) "Listen" starts from with
 * nothing marked: the first numbered element in `root` whose top is on screen,
 * between `top` and `bottom` (viewport coordinates), or, with none starting
 * there (one long element fills the screen), the one across `top`. Null when
 * no element is on screen.
 */
export function firstVisibleElement(root: ParentNode, top: number, bottom: number): number | null {
  let across: Element | undefined;
  for (const element of root.querySelectorAll("[data-para-id]")) {
    const box = element.getBoundingClientRect();
    // Not rendered (hidden, or an image yet to load).
    if (box.width === 0 && box.height === 0) continue;
    // In document order, so everything after this is below the screen too.
    if (box.top >= bottom) break;
    if (box.top >= top) return narrationElementIndex(element);
    if (box.bottom > top) across = element;
  }
  return narrationElementIndex(across);
}
