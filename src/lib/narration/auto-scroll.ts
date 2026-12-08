/**
 * Where narration's auto-scroll puts the paragraph being read, shared by the
 * web reader and the native app's reader so both scroll alike.
 *
 * @module narration/auto-scroll
 */

/**
 * How to scroll a paragraph with `box` into the view between `top` and
 * `bottom` (viewport coordinates): not at all when it's all in view, centered
 * when it fits, and otherwise with its top at the top, so it's read from its
 * first line on screen.
 */
export function autoScrollBlock(
  box: { top: number; bottom: number },
  top: number,
  bottom: number
): "center" | "start" | null {
  if (box.top >= top && box.bottom <= bottom) return null;
  return box.bottom - box.top <= bottom - top ? "center" : "start";
}
