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
import { useCurrentElement, useReaderView } from "./reader-paragraphs";

/** How long the reader stays on a paragraph before it's saved. */
export const READING_POSITION_SAVE_DELAY_MS = 3000;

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

  const scrollContainerRef = useScrollContainer();
  const readerView = useReaderView();
  const savedElement = saved?.element;
  const savedFingerprint = saved?.fingerprint;
  // Layout, so the article never paints at the top first.
  useLayoutEffect(() => {
    const root = contentRef.current;
    const scroller = scrollContainerRef?.current;
    if (followingRef.current) return;
    if (!root || !scroller || !contentHtml || savedElement === undefined) return;
    const position = { element: savedElement, fingerprint: savedFingerprint ?? "" };
    scrollToReadingPosition(root, position, scroller, readerView().top);
  }, [contentRef, contentHtml, scrollContainerRef, readerView, savedElement, savedFingerprint]);

  const storedElement = useEffectEvent(() => savedElement);
  const currentElement = useCurrentElement(contentRef);
  useEffect(() => {
    const scroller = scrollContainerRef?.current;
    const root = contentRef.current;
    if (!scroller || !root) return;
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
  }, [contentRef, scrollContainerRef, currentElement]);
}
