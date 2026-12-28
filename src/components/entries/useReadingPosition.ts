/**
 * The saved reading position (#2490) in the web reader: opening an entry goes
 * back to where the reader stopped, on any device, and moving through it
 * records where they are. What a position names is in
 * `@/lib/narration/reading-position`.
 */

"use client";

import { useEffect, useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";
import { useScrollContainer } from "@/components/layout/ScrollContainerContext";
import { trpc } from "@/lib/trpc/client";
import { KEEPALIVE_CONTEXT } from "@/lib/trpc/provider";
import {
  onReaderMoves,
  readingPositionAt,
  scrollToReadingPosition,
  type ReadingPosition,
} from "@/lib/narration/reading-position";
import { useCurrentElement } from "./reader-paragraphs";

/** How long the reader stays on a paragraph before it's saved. */
const READING_POSITION_SAVE_DELAY_MS = 3000;

interface UseReadingPositionOptions {
  entryId: string;
  /** The element the numbered article body renders into. */
  contentRef: RefObject<HTMLElement | null>;
  /** The article body's HTML, numbered (`useNumberedHtml`). */
  contentHtml: string | null;
  /** Narration is playing: it takes the reader through the article. */
  narrating: boolean;
}

/**
 * Restores the entry's saved position and records the reader's as they move
 * through it. Nothing is recorded until the reader moves (or narration plays):
 * where the page puts them isn't a place they chose. Until then the saved
 * position is gone back to whenever it or the content arrives (a refetch, the
 * full article replacing the feed's).
 */
export function useReadingPosition({
  entryId,
  contentRef,
  contentHtml,
  narrating,
}: UseReadingPositionOptions): void {
  const utils = trpc.useUtils();
  const { data } = trpc.entries.getReadingPosition.useQuery({ id: entryId });
  const saved = data?.readingPosition ?? null;
  const { mutate } = trpc.entries.setReadingPosition.useMutation({
    trpc: { context: KEEPALIVE_CONTEXT },
    onSuccess: ({ readingPosition }, { id }) =>
      utils.entries.getReadingPosition.setData({ id }, { readingPosition }),
  });
  const save = useEffectEvent((position: ReadingPosition, at: Date) =>
    mutate({ id: entryId, ...position, changedAt: at, clientSentAt: new Date() })
  );

  // Set as the reader moves, before the scroll it causes.
  const followingRef = useRef(false);
  useEffect(
    () =>
      onReaderMoves(() => {
        followingRef.current = true;
      }),
    []
  );
  useEffect(() => {
    if (narrating) followingRef.current = true;
  }, [narrating]);

  // Where the reader last was, once they've moved.
  const latestRef = useRef<ReadingPosition | null>(null);
  const shownHtmlRef = useRef<string | null>(null);
  const savedElement = saved?.element;
  const savedFingerprint = saved?.fingerprint;
  // Goes to the saved position until the reader moves; after that, keeps them at
  // theirs when other content (full content, the feed's) replaces the article.
  // Layout, so the article never paints at the top first.
  useLayoutEffect(() => {
    const root = contentRef.current;
    if (!root || !contentHtml) return;
    const replaced = shownHtmlRef.current !== null && shownHtmlRef.current !== contentHtml;
    shownHtmlRef.current = contentHtml;
    const saved =
      savedElement === undefined
        ? null
        : { element: savedElement, fingerprint: savedFingerprint ?? "" };
    const position = !followingRef.current ? saved : replaced ? (latestRef.current ?? saved) : null;
    // Not the scroll container's ref: on mount it's attached after this runs.
    const scroller = scrollingAncestor(root);
    if (!position || !scroller) return;
    scrollToReadingPosition(root, position, scroller, scroller.getBoundingClientRect().top);
  }, [contentRef, contentHtml, savedElement, savedFingerprint]);

  const storedElement = useEffectEvent(() => savedElement);
  const currentElement = useCurrentElement(contentRef);
  const scrollContainerRef = useScrollContainer();
  useEffect(() => {
    const scroller = scrollContainerRef?.current;
    const root = contentRef.current;
    if (!scroller || !root || !contentHtml) return;
    let pending: { position: ReadingPosition; at: Date } | null = null;
    let sent: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(timer);
      if (!pending) return;
      sent = pending.position.element;
      save(pending.position, pending.at);
      pending = null;
    };
    const track = () => {
      if (!followingRef.current) return;
      const element = currentElement();
      const last = pending?.position.element ?? sent ?? storedElement();
      if (element === null || element === last) return;
      const position = readingPositionAt(root, element);
      if (!position) return;
      latestRef.current = position;
      pending = { position, at: new Date() };
      clearTimeout(timer);
      timer = setTimeout(flush, READING_POSITION_SAVE_DELAY_MS);
    };
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden") flush();
    };
    scroller.addEventListener("scroll", track, { passive: true });
    document.addEventListener("visibilitychange", flushWhenHidden);
    window.addEventListener("pagehide", flush);
    return () => {
      scroller.removeEventListener("scroll", track);
      document.removeEventListener("visibilitychange", flushWhenHidden);
      window.removeEventListener("pagehide", flush);
      flush();
    };
    // A new article body (full content replacing the feed's) is tracked anew.
  }, [contentRef, contentHtml, scrollContainerRef, currentElement]);
}

function scrollingAncestor(element: Element): HTMLElement | null {
  for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(ancestor).overflowY)) return ancestor;
  }
  return null;
}
