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
 * no element is on screen, and Listen starts at the top.
 */
export function firstVisibleElement(root: ParentNode, top: number, bottom: number): number | null {
  const elements = root.querySelectorAll("[data-para-id]");
  // Not rendered. (An image yet to load is, where it will show.)
  const rendered = (element: Element) => element.getClientRects().length > 0;
  const renderedFrom = (index: number) => {
    while (index < elements.length && !rendered(elements[index])) index++;
    return index;
  };
  // Elements are in document order, so their tops only grow: a binary search
  // for the first rendered one starting at or below `top` measures a handful of
  // them, not every one above the screen (this runs as the app's page scrolls).
  let low = 0;
  let high = elements.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const index = renderedFrom(middle);
    if (index === elements.length || elements[index].getBoundingClientRect().top >= top) {
      high = middle;
    } else {
      low = index + 1;
    }
  }
  const first = renderedFrom(low);
  if (first < elements.length && elements[first].getBoundingClientRect().top < bottom) {
    return narrationElementIndex(elements[first]);
  }
  let before = low - 1;
  while (before >= 0 && !rendered(elements[before])) before--;
  const across = elements[before];
  return across && across.getBoundingClientRect().bottom > top
    ? narrationElementIndex(across)
    : null;
}
