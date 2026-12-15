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

/**
 * Hover this long before a preview opens, so sweeping the pointer across a
 * marker-dense paragraph doesn't flash cards. Moving from one marker to
 * another while a card is open switches at once.
 */
const OPEN_DELAY_MS = 300;
/** Grace period to move from the (tiny) marker into the card, to select text or follow a link. */
const CLOSE_DELAY_MS = 300;

/** Tallest a card gets before it scrolls. */
const MAX_CARD_HEIGHT = "min(24rem, 60vh)";

/** {@link MAX_CARD_HEIGHT} in px. */
function maxCardHeight(): number {
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return Math.min(24 * rem, 0.6 * window.innerHeight);
}

/** Set on a marker while its note is showing. */
const OPEN_MARKER_ATTRIBUTE = "data-footnote-open";

/**
 * The part of the window the article shows through: its nearest scrolling
 * ancestor (below the sticky header, beside the sidebar), or the window.
 */
function visibleArea(container: Element) {
  let top = 0;
  let left = 0;
  let bottom = window.innerHeight;
  let right = document.documentElement.clientWidth;
  for (let el = container.parentElement; el; el = el.parentElement) {
    const { overflowY } = getComputedStyle(el);
    if (overflowY === "auto" || overflowY === "scroll") {
      const rect = el.getBoundingClientRect();
      top = Math.max(top, rect.top);
      left = Math.max(left, rect.left);
      bottom = Math.min(bottom, rect.bottom);
      right = Math.min(right, rect.right);
      break;
    }
  }
  return { top, left, bottom, right };
}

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
      openTimer = setTimeout(
        () => {
          current = marker;
          setOpen({ marker, note, container });
        },
        current ? 0 : delay
      );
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
    // Capture phase, stopped, so Escape closes the card and not the article
    // (the reader's own Escape shortcut), like the dialog does.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !current) return;
      e.stopPropagation();
      e.preventDefault();
      hide(0);
    };
    cardHandlers.current = { enter: cancel, leave: () => hide(CLOSE_DELAY_MS) };

    container.addEventListener("pointerover", onPointerOver);
    container.addEventListener("pointerout", onPointerOut);
    container.addEventListener("focusin", onFocusIn);
    container.addEventListener("focusout", onFocusOut);
    container.addEventListener("click", onClick);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancel();
      container.removeEventListener("pointerover", onPointerOver);
      container.removeEventListener("pointerout", onPointerOut);
      container.removeEventListener("focusin", onFocusIn);
      container.removeEventListener("focusout", onFocusOut);
      container.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKeyDown, true);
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

  // Fixed-position, so it follows its marker through scrolls and resizes
  // (focusing a marker from the keyboard scrolls it into view, so closing on
  // scroll would close every keyboard-opened preview at once).
  const place = useCallback(() => {
    const card = cardRef.current;
    if (!card) return;
    const marker = footnote.marker.getBoundingClientRect();
    const bounds = visibleArea(footnote.container);
    // Hidden, not closed, while its marker is scrolled out of view.
    if (marker.bottom <= bounds.top || marker.top >= bounds.bottom) {
      card.style.visibility = "hidden";
      return;
    }
    // The card's natural size, ignoring the height cap the last placement set.
    const borders = card.offsetHeight - card.clientHeight;
    const size = {
      width: card.offsetWidth,
      height: Math.min(card.scrollHeight + borders, maxCardHeight()),
    };
    // Set directly rather than through state: this runs on every scroll frame.
    const { top, left, maxHeight } = placeFootnotePopover(marker, size, bounds);
    card.style.top = `${top}px`;
    card.style.left = `${left}px`;
    card.style.maxHeight = `min(${MAX_CARD_HEIGHT}, ${maxHeight}px)`;
    card.style.visibility = "visible";
  }, [footnote]);

  useLayoutEffect(() => {
    cardRef.current?.replaceChildren(cloneFootnote(footnote.note, footnote.container));
    place();
  }, [footnote, place]);

  // Marks the marker whose note is showing (styled in reader-prose.css).
  useEffect(() => {
    const { marker } = footnote;
    marker.setAttribute(OPEN_MARKER_ATTRIBUTE, "");
    return () => marker.removeAttribute(OPEN_MARKER_ATTRIBUTE);
  }, [footnote]);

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
      // Visual only: the marker is a link to the real note, which is where
      // assistive tech (and Enter) already goes; a copy would just repeat it.
      aria-hidden="true"
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      className={`${textSizeClass} reader-prose prose-a:text-accent footnote-preview border-edge-emphasis epaper:border-edge-strong bg-surface epaper:shadow-none fixed z-50 w-max max-w-[min(28rem,calc(100vw-1rem))] min-w-[min(12rem,calc(100vw-1rem))] overflow-y-auto overscroll-contain rounded-lg border px-4 py-3 shadow-lg`}
      style={{
        ...textStyle,
        // A note is secondary text: a step smaller than the article, and never
        // justified (a narrow justified card opens wide gaps between words).
        fontSize:
          typeof textStyle.fontSize === "string"
            ? `calc(${textStyle.fontSize} * 0.875)`
            : undefined,
        textAlign: "left",
        lineHeight: 1.5,
        // Placed (and shown) by `place`, once it can measure the card; React
        // leaves these alone afterwards because they never change.
        top: 0,
        left: 0,
        maxHeight: MAX_CARD_HEIGHT,
        visibility: "hidden",
      }}
    />,
    document.body
  );
}
