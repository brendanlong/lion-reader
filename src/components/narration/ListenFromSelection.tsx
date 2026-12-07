/**
 * "Listen" by a text selection in the article: narrates from the paragraph the
 * selection starts in, like the native app's selection menu. A page can't add
 * to the browser's own context menu, so this floats by the selection instead.
 */

"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { Button } from "@/components/ui/button";
import { NarrationIcon } from "@/components/ui/icons";
import { ACTION_BAR_CLEARANCE_PX } from "@/components/entries/entry-action-bar";
import { selectionStartElement } from "@/lib/narration/seek-target";

/** Room for the button, and below the selection for a touch selection's handles. */
const BUTTON_HEIGHT_PX = 44;
const BUTTON_HALF_WIDTH_PX = 56;
const GAP_BELOW_PX = 24;
const GAP_ABOVE_PX = 8;
const EDGE_MARGIN_PX = 8;

interface Placement {
  elementIndex: number;
  top: number;
  left: number;
}

function placementFor(root: HTMLElement): Placement | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (!range.intersectsNode(root)) return null;
  const elementIndex = selectionStartElement(selection, root);
  if (elementIndex === null) return null;

  // Below the selection's last line, else above its first, else (neither on
  // screen, like Select all) at the bottom, above the action bar.
  const lines = range.getClientRects();
  const first = lines[0] ?? range.getBoundingClientRect();
  const last = lines[lines.length - 1] ?? first;
  const lowest = window.innerHeight - ACTION_BAR_CLEARANCE_PX - BUTTON_HEIGHT_PX;
  const below = last.bottom + GAP_BELOW_PX;
  const above = first.top - GAP_ABOVE_PX - BUTTON_HEIGHT_PX;
  const [top, x] =
    below >= 0 && below <= lowest
      ? [below, last.right]
      : above >= 0 && above <= lowest
        ? [above, first.left]
        : [lowest, window.innerWidth / 2];
  const edge = BUTTON_HALF_WIDTH_PX + EDGE_MARGIN_PX;
  return {
    elementIndex,
    top,
    left: Math.min(Math.max(x, edge), window.innerWidth - edge),
  };
}

export function ListenFromSelection({
  contentRef,
  onListen,
}: {
  contentRef: RefObject<HTMLElement | null>;
  onListen: (elementIndex: number) => void;
}) {
  const [placement, setPlacement] = useState<Placement | null>(null);
  // Mid-press, the button stays put: a touch browser may clear the selection on
  // the tap (ignoring the preventDefault below) before the click arrives.
  const pressingRef = useRef(false);

  const update = useCallback(() => {
    if (pressingRef.current) return;
    const root = contentRef.current;
    setPlacement(root ? placementFor(root) : null);
  }, [contentRef]);

  useEffect(() => {
    document.addEventListener("selectionchange", update);
    // Capturing, for the scroll of whichever container holds the article.
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    return () => {
      document.removeEventListener("selectionchange", update);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [update]);

  if (!placement) return null;

  return (
    <Button
      variant="secondary"
      size="sm"
      // Pressing it would otherwise clear the selection, and with it this button.
      onPointerDown={(event) => {
        event.preventDefault();
        pressingRef.current = true;
        // After the click, which follows pointerup in the same task; then it
        // catches up with whatever the selection did meanwhile.
        const release = () =>
          setTimeout(() => {
            pressingRef.current = false;
            update();
          });
        window.addEventListener("pointerup", release, { once: true });
        window.addEventListener("pointercancel", release, { once: true });
      }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        onListen(placement.elementIndex);
        window.getSelection()?.removeAllRanges();
      }}
      className="fixed z-50 -translate-x-1/2 gap-2 shadow-lg"
      style={{ top: placement.top, left: placement.left }}
    >
      <NarrationIcon />
      Listen
    </Button>
  );
}
