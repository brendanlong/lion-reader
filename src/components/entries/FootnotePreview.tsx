/**
 * Footnote previews: resting the mouse on a footnote marker in an article (or
 * tabbing to it) shows the footnote in a small card beside it, so reading it
 * doesn't mean jumping to the bottom and back. Taps keep the marker's plain
 * jump-to-footnote behavior: touch has no hover, and a tap is a deliberate
 * jump.
 *
 * Which links count as footnote markers is decided in `@/lib/footnotes`.
 */

"use client";

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cloneFootnote, findFootnote, placeFootnotePopover } from "@/lib/footnotes";

/** Hover this long before a preview opens, so sweeping across text doesn't flash cards. */
const OPEN_DELAY_MS = 150;
/** Grace period to move from the marker into the card (to select text or follow a link). */
const CLOSE_DELAY_MS = 200;

interface OpenFootnote {
  marker: HTMLAnchorElement;
  note: Element;
  /** The article both are in. */
  container: Element;
}

interface FootnotePreview {
  open: OpenFootnote | null;
  /** Keeps the card open while the pointer is on it. */
  onCardEnter: () => void;
  /** Closes the card shortly after the pointer leaves it. */
  onCardLeave: () => void;
}

function markerFor(target: EventTarget | null, container: Element): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest("a[href^='#']");
  return anchor instanceof HTMLAnchorElement && container.contains(anchor) ? anchor : null;
}

/**
 * Shows footnote previews for the article rendered in `containerRef`. `content`
 * is the HTML it renders: a new article closes any open preview.
 */
export function useFootnotePreview(
  containerRef: React.RefObject<HTMLDivElement | null>,
  content: string | null
): FootnotePreview {
  const [open, setOpen] = useState<OpenFootnote | null>(null);
  // The card lives outside the article (see FootnotePopover), so it reports
  // its own hover through these, which the effect below fills in.
  const cardHandlers = useRef({ enter: () => {}, leave: () => {} });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let current: HTMLAnchorElement | null = null;

    const cancel = () => {
      clearTimeout(openTimer);
      clearTimeout(closeTimer);
    };
    const show = (marker: HTMLAnchorElement, delay: number) => {
      cancel();
      if (marker === current) return;
      const note = findFootnote(marker, container);
      if (!note) return;
      openTimer = setTimeout(() => {
        current = marker;
        setOpen({ marker, note, container });
      }, delay);
    };
    const hide = (delay: number) => {
      cancel();
      closeTimer = setTimeout(() => {
        current = null;
        setOpen(null);
      }, delay);
    };

    const onPointerOver = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const marker = markerFor(e.target, container);
      if (marker) show(marker, OPEN_DELAY_MS);
    };
    const onPointerOut = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const marker = markerFor(e.target, container);
      if (marker && !marker.contains(e.relatedTarget as Node | null)) hide(CLOSE_DELAY_MS);
    };
    const onFocusIn = (e: FocusEvent) => {
      const marker = markerFor(e.target, container);
      // Keyboard focus only: a tap can focus the link too, and taps just jump.
      if (marker && marker.matches(":focus-visible")) show(marker, 0);
    };
    const onFocusOut = () => hide(0);
    // Following the link (or any click in the article) dismisses the preview.
    const onClick = () => hide(0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && current) hide(0);
    };
    cardHandlers.current = { enter: cancel, leave: () => hide(CLOSE_DELAY_MS) };

    container.addEventListener("pointerover", onPointerOver);
    container.addEventListener("pointerout", onPointerOut);
    container.addEventListener("focusin", onFocusIn);
    container.addEventListener("focusout", onFocusOut);
    container.addEventListener("click", onClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancel();
      container.removeEventListener("pointerover", onPointerOver);
      container.removeEventListener("pointerout", onPointerOut);
      container.removeEventListener("focusin", onFocusIn);
      container.removeEventListener("focusout", onFocusOut);
      container.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKeyDown);
      setOpen(null);
    };
  }, [containerRef, content]);

  const onCardEnter = useCallback(() => cardHandlers.current.enter(), []);
  const onCardLeave = useCallback(() => cardHandlers.current.leave(), []);
  return { open, onCardEnter, onCardLeave };
}

interface FootnotePopoverProps {
  footnote: OpenFootnote;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  /** The article's text style, so the card matches its font. */
  textStyle: React.CSSProperties;
  textSizeClass: string;
}

/**
 * The preview card. Portaled to `<body>` rather than rendered inside the
 * article: narration maps paragraphs by walking the article's DOM, and the
 * copied note must not land in that walk.
 */
export function FootnotePopover({
  footnote,
  onPointerEnter,
  onPointerLeave,
  textStyle,
  textSizeClass,
}: FootnotePopoverProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);

  // Fixed-position, so it follows its marker through scrolls and resizes
  // (focusing a marker from the keyboard scrolls it into view, so closing on
  // scroll would close every keyboard-opened preview at once).
  const place = useCallback(() => {
    const card = cardRef.current;
    if (!card) return;
    const marker = footnote.marker.getBoundingClientRect();
    const viewport = { width: document.documentElement.clientWidth, height: window.innerHeight };
    const onScreen = marker.bottom > 0 && marker.top < viewport.height;
    setPosition(
      onScreen ? placeFootnotePopover(marker, card.getBoundingClientRect(), viewport) : null
    );
  }, [footnote]);

  useLayoutEffect(() => {
    cardRef.current?.replaceChildren(cloneFootnote(footnote.note, footnote.container));
    place();
  }, [footnote, place]);

  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    document.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [place]);

  return createPortal(
    <div
      ref={cardRef}
      role="note"
      aria-label="Footnote"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={`${textSizeClass} reader-prose prose-a:text-accent footnote-preview border-edge-strong bg-surface epaper:shadow-none fixed z-50 max-h-[40vh] w-max max-w-[min(28rem,calc(100vw-1rem))] overflow-y-auto rounded-lg border px-4 py-3 shadow-lg`}
      style={{
        ...textStyle,
        // A note is secondary text: a step smaller than the article, and never
        // justified (a narrow justified card opens wide gaps between words).
        fontSize:
          typeof textStyle.fontSize === "string"
            ? `calc(${textStyle.fontSize} * 0.875)`
            : undefined,
        textAlign: "left",
        top: position?.top ?? 0,
        left: position?.left ?? 0,
        visibility: position ? "visible" : "hidden",
      }}
    />,
    document.body
  );
}
