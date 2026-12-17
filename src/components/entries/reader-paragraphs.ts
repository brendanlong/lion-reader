/**
 * The reader's numbered paragraphs (`data-para-id`), which narration and the
 * saved reading position both name places by.
 */

"use client";

import { useCallback, useMemo, useSyncExternalStore, type RefObject } from "react";
import { useScrollContainer } from "@/components/layout/ScrollContainerContext";
import { processHtmlForHighlighting } from "@/lib/narration/client-paragraph-ids";
import { firstVisibleElement } from "@/lib/narration/seek-target";
import { ACTION_BAR_CLEARANCE_PX } from "./entry-action-bar";

/** The part of the screen the article shows in (viewport coordinates), clear of the action bar. */
export function useReaderView(): () => { top: number; bottom: number } {
  const scrollContainerRef = useScrollContainer();
  return useCallback(() => {
    const box = scrollContainerRef?.current?.getBoundingClientRect();
    return {
      top: box?.top ?? 0,
      bottom: (box?.bottom ?? window.innerHeight) - ACTION_BAR_CLEARANCE_PX,
    };
  }, [scrollContainerRef]);
}

/**
 * The reader's current paragraph: the first numbered element on screen
 * (`firstVisibleElement`), where Listen starts with none marked and what the
 * saved reading position records.
 */
export function useCurrentElement(contentRef: RefObject<HTMLElement | null>): () => number | null {
  const readerView = useReaderView();
  return useCallback(() => {
    if (!contentRef.current) return null;
    const { top, bottom } = readerView();
    return firstVisibleElement(contentRef.current, top, bottom);
  }, [contentRef, readerView]);
}

/**
 * The entry HTML to render, with its elements numbered. Content is sanitized on
 * the server (src/server/html/sanitize.ts), so this only adds the numbering;
 * it's done in the browser (DOMParser), so a server render shows `content` as is.
 */
export function useNumberedHtml(content: string | null): string | null {
  const inBrowser = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );
  return useMemo(
    () => (content && inBrowser ? processHtmlForHighlighting(content) : content),
    [content, inBrowser]
  );
}
