/**
 * Saved reading positions (#2490): where a user stopped reading an article,
 * named by a numbered element (`data-para-id`, the numbering narration uses)
 * and the start of its text. Shared by the web reader and the native app's
 * reader so both record and restore positions the same way.
 *
 * An element number is only good for the HTML it was taken from: another
 * content version (full, feed, original) or a feed update numbers differently.
 * The fingerprint finds the element again in those.
 *
 * @module narration/reading-position
 */

/** How much of an element's text its fingerprint keeps. */
export const READING_POSITION_FINGERPRINT_LENGTH = 40;

export interface ReadingPosition {
  /** The element's `data-para-id` number. */
  element: number;
  /** {@link elementFingerprint} of that element. */
  fingerprint: string;
}

/**
 * The start of an element's text, whitespace collapsed; for an image with no
 * text, its alt text. Empty for an element with neither.
 */
export function elementFingerprint(element: Element): string {
  const text = element.textContent ?? "";
  const image = element.matches("img") ? element : element.querySelector("img");
  const said = text.trim() ? text : (image?.getAttribute("alt") ?? "");
  return said.replace(/\s+/g, " ").trim().slice(0, READING_POSITION_FINGERPRINT_LENGTH);
}

/**
 * The numbered element in `root` a saved position names: the one at its
 * number if its fingerprint still matches, else the matching one nearest that
 * number. Null when none matches (an empty fingerprint matches only at its own
 * number), and the article starts at the top.
 */
export function findReadingPositionElement(
  root: ParentNode,
  position: ReadingPosition
): Element | null {
  const elements = root.querySelectorAll("[data-para-id]");
  const at = elements[position.element];
  if (at && elementFingerprint(at) === position.fingerprint) return at;
  if (!position.fingerprint) return null;
  // Outward from its number, so the nearest match is the first found.
  for (
    let distance = 1;
    position.element - distance >= 0 || position.element + distance < elements.length;
    distance++
  ) {
    for (const index of [position.element - distance, position.element + distance]) {
      const element = elements[index];
      if (element && elementFingerprint(element) === position.fingerprint) return element;
    }
  }
  return null;
}

/** The position of the numbered element `element` in `root`, or null if there's none. */
export function readingPositionAt(root: ParentNode, element: number): ReadingPosition | null {
  const target = root.querySelector(`[data-para-id="para-${element}"]`);
  return target ? { element, fingerprint: elementFingerprint(target) } : null;
}

/** What the reader does to move through an article themselves. */
const READER_MOVES = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

/**
 * Calls `onMove` whenever the reader moves through the page themselves
 * (scrolling, touching, a key), as opposed to the page moving under them.
 * Returns a function that stops listening.
 */
export function onReaderMoves(onMove: () => void): () => void {
  const options = { capture: true, passive: true };
  READER_MOVES.forEach((type) => window.addEventListener(type, onMove, options));
  return () => READER_MOVES.forEach((type) => window.removeEventListener(type, onMove, options));
}

/**
 * Scrolls the element `position` names in `root` to `viewTop()` (viewport
 * coordinates) and keeps it there as `root` changes size — images loading
 * above it, which would push it down — until the reader moves themselves.
 * Content swapped into `root` later is searched again. Returns a function
 * that stops holding.
 */
export function holdReadingPosition(
  root: Element,
  position: ReadingPosition,
  scroller: { scrollBy(x: number, y: number): void },
  viewTop: () => number
): () => void {
  const align = () => {
    const target = findReadingPositionElement(root, position);
    if (!target) return;
    const offset = target.getBoundingClientRect().top - viewTop();
    if (Math.abs(offset) >= 1) scroller.scrollBy(0, offset);
  };
  align();
  const resizes = new ResizeObserver(align);
  resizes.observe(root);
  const stop = () => {
    resizes.disconnect();
    stopListening();
  };
  const stopListening = onReaderMoves(stop);
  return stop;
}
