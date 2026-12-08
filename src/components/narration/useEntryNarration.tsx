/**
 * Narration for the entry reader: the lazily loaded engine, its controls,
 * paragraph highlighting, click-to-seek, click-to-mark and auto-scroll, behind
 * one hook so the reader places the pieces without knowing how narration works.
 */

"use client";

import { ACTION_BAR_CLEARANCE_PX } from "@/components/entries/entry-action-bar";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { NarrationControls, NarrationEngine } from "./index";
import { NarrationHighlightStyles } from "./NarrationHighlightStyles";
import {
  DEFAULT_NARRATION_STATE,
  getHighlightedParagraph,
  getNarrationPhase,
  type UseNarrationReturn,
} from "./useNarrationTypes";
import { useNarrationSettings } from "@/lib/narration/settings";
import { firstVisibleElement, seekTargetElement } from "@/lib/narration/seek-target";
import { autoScrollBlock } from "@/lib/narration/auto-scroll";
import { useScrollContainer } from "@/components/layout/ScrollContainerContext";
import { NEXT_ARTICLE, NO_MORE_ARTICLES } from "@/lib/narration/paragraph-map";
import { processHtmlForHighlighting } from "@/lib/narration/client-paragraph-ids";
import {
  clearNarrationContinuation,
  continueNarrationTo,
  narrationContinuesTo,
} from "./continuation";
import type { PrerecordedVoice } from "@/lib/narration/prerecorded-speech";

interface UseEntryNarrationOptions {
  /** The element the article body renders into. */
  contentRef: RefObject<HTMLDivElement | null>;
  articleId: string;
  title: string;
  feedTitle: string;
  /** The content variant on screen (`selectDisplayedContent`). */
  content: string | null;
  /**
   * The current view state, so the server narrates (and maps highlights
   * against) exactly the variant on screen, not a fixed
   * full/cleaned/original priority.
   */
  showFullContent: boolean;
  showOriginal: boolean;
  prerecordedVoice?: PrerecordedVoice;
  /** Narration went on to this article and should play once it's ready. */
  continued?: boolean;
  /** The next article in the list, and opening it; absent at its end. */
  next?: { id: string; open: () => void };
}

interface EntryNarration {
  /** Renders nothing visible; mount it anywhere. */
  engine: ReactNode;
  /**
   * The HTML to render: `content`, with paragraph ids while narration is
   * enabled. It doesn't change as narration starts and stops, which would
   * replace the article (restarting embeds, losing the text selection).
   */
  contentHtml: string | null;
  onContentClick: React.MouseEventHandler;
  /** For the action bar. */
  controls: ReactNode;
  /** Goes before the article body. */
  highlightStyles: ReactNode;
  /** Narration has said all of the article's own text: it's on "End of article." or after. */
  narratedToEnd: boolean;
  /** Playing, or about to (buffering). */
  isPlaying: boolean;
  /** Pauses narration (or a play that's starting), keeping its place. */
  pause: () => void;
}

const noop = () => {};

/**
 * Whether narration went on to `articleId` from the article before: for the
 * entry view to call as it opens, before its content loads, so closing it
 * first drops the continuation rather than leaving it for a later opening.
 */
export function useNarrationContinuedHere(articleId: string): boolean {
  const [continued] = useState(() => narrationContinuesTo(articleId));
  useEffect(() => clearNarrationContinuation(), []);
  return continued;
}

export function useEntryNarration({
  contentRef,
  articleId,
  title,
  feedTitle,
  content,
  showFullContent,
  showOriginal,
  prerecordedVoice,
  continued = false,
  next,
}: UseEntryNarrationOptions): EntryNarration {
  const [narrationSettings] = useNarrationSettings();
  const showNarration = narrationSettings.enabled;

  // The engine loads lazily and reports its state here. It's only mounted while
  // narration is enabled, so disabling narration mid-playback stops it.
  const [narrationEngine, setNarrationEngine] = useState<UseNarrationReturn | null>(null);
  const narration = showNarration ? narrationEngine : null;
  const narrationState = narration?.state ?? DEFAULT_NARRATION_STATE;
  const isNarrationActive = getNarrationPhase(narrationState).isActive;

  const continuing = narrationSettings.continueToNextArticle;
  const following = continuing ? (next ? NEXT_ARTICLE : NO_MORE_ARTICLES) : undefined;
  const goOn = useCallback(() => {
    if (!continuing || !next) return;
    continueNarrationTo(next.id);
    next.open();
  }, [continuing, next]);

  // Narration that went on to this article plays once its engine is ready, and
  // passes over it if there's nothing to say.
  const play = narration?.play;
  const isSupported = narration?.isSupported ?? false;
  const isCheckingVoices = narration?.isCheckingVoices ?? false;
  const startedRef = useRef(false);
  useEffect(() => {
    if (!continued || !play || !isSupported || isCheckingVoices || startedRef.current) return;
    startedRef.current = true;
    play();
  }, [continued, play, isSupported, isCheckingVoices]);
  const onNothingToSay = useCallback(() => {
    if (continued) goOn();
  }, [continued, goOn]);

  // While narration is active, clicking a paragraph narrates from there (a
  // paused narration moves there and stays paused). Before it starts, a click
  // marks the paragraph (and a second one unmarks it): it's highlighted, and
  // Listen starts from it. Clicks that mean something else — following a link,
  // finishing a text selection — are left alone.
  const playFromElement = narration?.playFromElement;
  const isGenerating = getNarrationPhase(narrationState).isGenerating;
  // The mark is an element of this content, and done with once narration is going.
  const [mark, setMark] = useState<{ content: string | null; element: number } | null>(null);
  // Nor is there one without the highlight, where it couldn't be seen.
  const canMark = narrationSettings.highlightEnabled;
  if (mark && (isNarrationActive || mark.content !== content || !canMark)) setMark(null);
  const markedElement = mark?.element ?? null;
  // A double-click (to select a word) starts with a single one, whose mark it takes back.
  const markBeforeClickRef = useRef(mark);
  const highlightedParagraph = getHighlightedParagraph(narrationState) ?? markedElement;
  // The press that dismisses a selection collapses it before `click` fires, so
  // whether one existed has to be captured on the way down.
  const hadSelectionAtPointerDownRef = useRef(false);
  useEffect(() => {
    if (!showNarration) return;
    const recordSelection = () => {
      hadSelectionAtPointerDownRef.current = window.getSelection()?.isCollapsed === false;
    };
    document.addEventListener("pointerdown", recordSelection, true);
    return () => document.removeEventListener("pointerdown", recordSelection, true);
  }, [showNarration]);

  const onContentClick = useCallback(
    (event: React.MouseEvent) => {
      // Not while it's starting: that start has its paragraph already.
      if (!playFromElement || isGenerating) return;
      const element = seekTargetElement(event, hadSelectionAtPointerDownRef.current);
      if (isNarrationActive) {
        if (element !== null) playFromElement(element);
      } else if (!isSupported || !canMark) {
        return;
      } else if (event.detail === 2) {
        setMark(markBeforeClickRef.current);
      } else if (event.detail < 2) {
        markBeforeClickRef.current = mark;
        if (element !== null) setMark(mark?.element === element ? null : { content, element });
      }
    },
    [isNarrationActive, isGenerating, isSupported, canMark, content, mark, playFromElement]
  );

  // The part of the screen the article shows in, clear of the action bar.
  const scrollContainerRef = useScrollContainer();
  const readerView = useCallback(() => {
    const box = scrollContainerRef?.current?.getBoundingClientRect();
    return {
      top: box?.top ?? 0,
      bottom: (box?.bottom ?? window.innerHeight) - ACTION_BAR_CLEARANCE_PX,
    };
  }, [scrollContainerRef]);

  // Listen starts from the marked paragraph or, with none, the first one on screen.
  const startElement = useCallback(() => {
    if (markedElement !== null) return markedElement;
    if (!contentRef.current) return null;
    const { top, bottom } = readerView();
    return firstVisibleElement(contentRef.current, top, bottom);
  }, [markedElement, contentRef, readerView]);

  // Marked in the browser (DOMParser), so server rendering shows `content` as is.
  const inBrowser = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  );
  // Content is sanitized on the server (src/server/html/sanitize.ts), so this
  // only adds the highlighting markup.
  const contentHtml = useMemo(
    () => (content && showNarration && inBrowser ? processHtmlForHighlighting(content) : content),
    [content, showNarration, inBrowser]
  );

  // Auto-scroll to the highlighted paragraph while playing. The highlight
  // itself is CSS (NarrationHighlightStyles), not DOM manipulation.
  useEffect(() => {
    if (!contentRef.current || !isSupported) return;
    if (!narrationSettings.autoScrollEnabled) return;
    if (narrationState.status !== "playing") return;
    if (highlightedParagraph === null) return;

    const element = contentRef.current.querySelector(
      `[data-para-id="para-${highlightedParagraph}"]`
    ) as HTMLElement | null;

    if (!element) return;

    const view = readerView();
    const block = autoScrollBlock(element.getBoundingClientRect(), view.top, view.bottom);
    if (block) element.scrollIntoView({ behavior: "smooth", block });
  }, [
    contentRef,
    readerView,
    highlightedParagraph,
    isSupported,
    narrationSettings.autoScrollEnabled,
    narrationState.status,
  ]);

  return {
    engine: showNarration && (
      <NarrationEngine
        id={articleId}
        title={title}
        feedTitle={feedTitle}
        content={content}
        showFullContent={showFullContent}
        showOriginal={showOriginal}
        prerecordedVoice={prerecordedVoice}
        following={following}
        startElement={startElement}
        onFinished={goOn}
        onNothingToSay={onNothingToSay}
        onChange={setNarrationEngine}
      />
    ),
    contentHtml,
    onContentClick,
    controls: showNarration && (
      <NarrationControls narration={narration} startsAtMark={markedElement !== null} />
    ),
    highlightStyles: showNarration && isSupported && (
      <NarrationHighlightStyles
        highlightedParagraph={highlightedParagraph}
        enabled={narrationSettings.highlightEnabled}
        seekable={isNarrationActive}
      />
    ),
    // The closing paragraphs are the only ones with no element (`withEndOfArticle`).
    narratedToEnd: isNarrationActive && narrationState.currentParagraph === -1,
    isPlaying: getNarrationPhase(narrationState).shouldPause,
    pause: narration?.pause ?? noop,
  };
}
