/**
 * EntryContentBody Component
 *
 * Shared component for displaying entry content.
 * Used by EntryContent for all entry types (web, email, saved).
 */

"use client";

import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { SpinnerIcon, SparklesIcon, AlertIcon, DocumentIcon, EyeIcon } from "@/components/ui/icons";
import {
  StarButton,
  ReadToggleButton,
  OpenOriginalLink,
} from "@/components/entries/EntryStateButtons";
import { CollectionsButton } from "@/components/entries/CollectionsButton";
import { SummaryCard } from "@/components/summarization/SummaryCard";
import { useEntryNarration } from "@/components/narration/useEntryNarration";
import { selectDisplayedContent, showsFullContent } from "@/lib/entry-content";
import { useEntryTextStyles } from "@/lib/appearance/AppearanceProvider";
import { useSwipeGesture } from "@/lib/hooks/useSwipeGesture";
import { useContentEndOnScreen } from "@/lib/hooks/useContentEndOnScreen";
import { useKeyboardShortcutsContext } from "@/components/keyboard/KeyboardShortcutsProvider";
import { useShortcutHotkeys } from "@/components/keyboard/useShortcutHotkeys";
import { SHORTCUTS } from "@/components/keyboard/shortcuts";
import { EntryArticle } from "./EntryArticle";
import { ENTRY_ACTION_LABEL_CLASSES, entryActionTitle } from "./entry-action-bar";
import { useScrollContainer } from "@/components/layout/ScrollContainerContext";
import type { PrerecordedVoice } from "@/lib/narration/prerecorded-speech";

/**
 * Props for the EntryContentBody component.
 */
export interface EntryContentBodyProps {
  /** The unique identifier for the article */
  articleId: string;
  /** The article title */
  title: string;
  /** The source name (feed title or site name) */
  source: string;
  /** The article author */
  author: string | null;
  /** The article URL */
  url: string | null;
  /** The date to display */
  date: Date;
  /** Zone to format `date` in during a server render; see EntryArticle */
  dateTimeZone?: string;
  /** Optional prefix for the date (e.g., "Saved") */
  datePrefix?: string;
  /** The original HTML content */
  contentOriginal: string | null;
  /** The cleaned HTML content */
  contentCleaned: string | null;
  /** Fallback text content (summary or excerpt) */
  fallbackContent: string | null;
  /** Whether the article has been read */
  read: boolean;
  /** Whether the article is starred */
  starred: boolean;
  /** Callback when back button is clicked */
  onBack?: () => void;
  /** Callback to toggle read status */
  onToggleRead: () => void;
  /** Callback to toggle star status */
  onToggleStar: () => void;
  /** Whether to show original content */
  showOriginal: boolean;
  /** Callback to set show original state */
  setShowOriginal: (show: boolean) => void;
  /** Unsubscribe URL extracted from email newsletter (null for non-email entries) */
  unsubscribeUrl?: string | null;
  /** The next article in the list, opened by swiping left (and narration's continuation) */
  nextEntryId?: string;
  /** The previous article in the list, opened by swiping right */
  previousEntryId?: string;
  /** Opens another article */
  onOpenEntry?: (entryId: string) => void;
  // Full content fields
  /** Full content HTML (the article extracted from the page at the entry's URL) */
  fullContentCleaned?: string | null;
  /** Whether full content has been fetched */
  fullContentFetchedAt?: Date | null;
  /** Error message if full content fetch failed */
  fullContentError?: string | null;
  /** Whether to use full content (subscription setting) */
  fetchFullContent?: boolean;
  /** Whether full content is currently being fetched */
  isFullContentFetching?: boolean;
  /** Full content is on its way, to replace what shows */
  isAwaitingFullContent?: boolean;
  /** Narration went on to this article from the one before */
  narrationContinued?: boolean;
  /** Callback to toggle full content setting for subscription */
  onToggleFetchFullContent?: () => void;
  // Summarization fields
  /** Whether AI summarization is available */
  isSummarizationAvailable?: boolean;
  /** The generated summary, if any */
  summary?: {
    text: string;
    modelId: string;
    generatedAt: Date | null;
    settingsChanged: boolean;
  } | null;
  /** Whether to show the summary card */
  showSummary?: boolean;
  /** Error message if summarization failed */
  summaryError?: string | null;
  /** Whether summarization is in progress */
  isSummarizing?: boolean;
  /** Callback when summarize button is clicked */
  onSummarize?: () => void;
  /** Callback when summary close button is clicked */
  onSummaryClose?: () => void;
  /** Callback when regenerate summary is clicked */
  onSummaryRegenerate?: () => void;
  /** See EntryContentOptions */
  prerecordedNarration?: PrerecordedVoice;
  /** Host-supplied content rendered after the summary card, before the body */
  beforeContent?: ReactNode;
  /** Host-supplied content rendered after the body, before the footer */
  afterContent?: ReactNode;
  /**
   * Called as the article becomes finished: its last line is on screen, or
   * narration has said all of its text.
   */
  onFinished?: () => void;
}

/**
 * Shared component for rendering entry content with narration highlighting.
 * Used by EntryContent for all entry types.
 */
export function EntryContentBody({
  articleId,
  title,
  source,
  author,
  url,
  date,
  dateTimeZone,
  datePrefix,
  contentOriginal,
  contentCleaned,
  fallbackContent,
  read,
  starred,
  onBack,
  onToggleRead,
  onToggleStar,
  showOriginal,
  setShowOriginal,
  unsubscribeUrl,
  nextEntryId,
  previousEntryId,
  onOpenEntry,
  // Full content props
  fullContentCleaned,
  fullContentFetchedAt,
  fullContentError,
  fetchFullContent,
  isFullContentFetching,
  isAwaitingFullContent,
  narrationContinued,
  onToggleFetchFullContent,
  // Summarization props
  isSummarizationAvailable,
  summary,
  showSummary,
  summaryError,
  isSummarizing,
  onSummarize,
  onSummaryClose,
  onSummaryRegenerate,
  prerecordedNarration,
  beforeContent,
  afterContent,
  onFinished,
}: EntryContentBodyProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const next = useMemo(
    () =>
      onOpenEntry && nextEntryId
        ? { id: nextEntryId, open: () => onOpenEntry(nextEntryId) }
        : undefined,
    [onOpenEntry, nextEntryId]
  );
  const openPrevious = useMemo(
    () => (onOpenEntry && previousEntryId ? () => onOpenEntry(previousEntryId) : undefined),
    [onOpenEntry, previousEntryId]
  );
  const { enabled: keyboardShortcutsEnabled } = useKeyboardShortcutsContext();

  const showFullContent = showsFullContent({
    fullContentCleaned,
    fullContentFetchedAt,
    fullContentError,
    fetchFullContent,
  });

  // Check if both feed content versions are available for toggle
  // Only show this toggle when NOT showing full content
  const hasBothVersions = Boolean(contentCleaned && contentOriginal) && !showFullContent;

  // Select content based on state
  // Priority: full content (if enabled and available) > cleaned feed content > original feed content
  const contentToDisplay = selectDisplayedContent(
    { fullContentCleaned, contentCleaned, contentOriginal },
    { showFullContent, showOriginal }
  );

  const narration = useEntryNarration({
    contentRef,
    articleId,
    title,
    feedTitle: source,
    content: contentToDisplay,
    showFullContent,
    showOriginal,
    prerecordedVoice: prerecordedNarration,
    // Narrating the content that will show, not what it's about to replace.
    continued: Boolean(narrationContinued && !isAwaitingFullContent),
    next,
  });

  // Not the feed's excerpt while the full article is on its way, nor while
  // narration plays: its auto-scroll shows the end before it's been said.
  const contentEndRef = useRef<HTMLDivElement>(null);
  const contentEndOnScreen = useContentEndOnScreen(
    contentRef,
    contentEndRef,
    narration.contentHtml,
    Boolean(onFinished) && !isAwaitingFullContent && !narration.isPlaying
  );
  const finished = contentEndOnScreen || narration.narratedToEnd;
  useEffect(() => {
    if (finished) onFinished?.();
  }, [finished, onFinished]);

  // Turning the summary on goes to the top, where it shows, and pauses narration, which doesn't
  // read it; playing again goes on from where it was. Turning it off leaves the reader in place.
  const scrollContainerRef = useScrollContainer();
  const summaryOn = showSummary && Boolean(summary);
  const pauseNarration = narration.pause;
  const handleSummarize = useCallback(() => {
    if (!summaryOn) {
      pauseNarration();
      scrollContainerRef?.current?.scrollTo({ top: 0 });
    }
    onSummarize?.();
  }, [summaryOn, pauseNarration, scrollContainerRef, onSummarize]);

  // Get text appearance settings
  const { className: textSizeClass, style: textStyle } = useEntryTextStyles();

  // Image prefetching is owned by EntryContentRenderer (shared with the demo
  // reader); contentRef is forwarded there and to useEntryNarration.

  const {
    onTouchStart: handleTouchStart,
    onTouchEnd: handleTouchEnd,
    onTouchCancel: handleTouchCancel,
  } = useSwipeGesture({
    onSwipeLeft: next?.open,
    onSwipeRight: openPrevious,
    enabled: Boolean(next || openPrevious),
  });

  // The open entry's half of `m`/`s`; useKeyboardShortcuts handles them in the list.
  useShortcutHotkeys(
    SHORTCUTS.toggleRead.hotkey,
    (e) => {
      e.preventDefault();
      onToggleRead();
    },
    { enabled: keyboardShortcutsEnabled },
    [onToggleRead]
  );
  useShortcutHotkeys(
    SHORTCUTS.toggleStar.hotkey,
    (e) => {
      e.preventDefault();
      onToggleStar();
    },
    { enabled: keyboardShortcutsEnabled },
    [onToggleStar]
  );
  const canSummarize = Boolean(isSummarizationAvailable && onSummarize);
  useShortcutHotkeys(
    SHORTCUTS.toggleSummary.hotkey,
    (e) => {
      e.preventDefault();
      handleSummarize();
    },
    { enabled: keyboardShortcutsEnabled && canSummarize && !isSummarizing },
    [handleSummarize]
  );

  return (
    <>
      {narration.engine}
      <EntryArticle
        title={title}
        url={url}
        source={source}
        author={author}
        date={date}
        dateTimeZone={dateTimeZone}
        datePrefix={datePrefix}
        contentHtml={narration.contentHtml}
        fallbackContent={fallbackContent}
        textSizeClass={textSizeClass}
        textStyle={textStyle}
        unsubscribeUrl={unsubscribeUrl}
        contentRef={contentRef}
        contentEndRef={contentEndRef}
        onContentClick={narration.onContentClick}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchCancel}
        onBack={onBack}
        actionButtons={
          <>
            {/* Star + Read/Unread toggles (shared with the fallback and demo readers) */}
            <StarButton starred={starred} onToggle={onToggleStar} />
            <ReadToggleButton read={read} onToggle={onToggleRead} />
            {url && <OpenOriginalLink url={url} />}
            <CollectionsButton entryId={articleId} />

            {/* Content view toggle - only show when both versions exist and not showing full content */}
            {hasBothVersions && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowOriginal(!showOriginal)}
                aria-label={showOriginal ? "Show cleaned content" : "Show original content"}
                title={showOriginal ? "Show cleaned content" : "Show original content"}
              >
                <EyeIcon className="h-4 w-4" />
                <span className={ENTRY_ACTION_LABEL_CLASSES}>
                  {showOriginal ? "Show Cleaned" : "Show Original"}
                </span>
              </Button>
            )}

            {/* Full content toggle - shows when URL exists */}
            {url && onToggleFetchFullContent && (
              <Button
                variant={fullContentError ? "ghost" : fetchFullContent ? "primary" : "ghost"}
                size="sm"
                onClick={onToggleFetchFullContent}
                disabled={isFullContentFetching}
                className={
                  fullContentError ? "border-danger-border text-danger hover:bg-danger-subtle" : ""
                }
                aria-pressed={!fullContentError && fetchFullContent}
                title={
                  fullContentError
                    ? `Retry fetching full content (previous error: ${fullContentError})`
                    : fetchFullContent
                      ? "Switch to feed content"
                      : "Fetch full article content"
                }
              >
                {isFullContentFetching ? (
                  <>
                    <SpinnerIcon className="h-4 w-4" />
                    <span className={ENTRY_ACTION_LABEL_CLASSES}>Fetching...</span>
                  </>
                ) : fullContentError ? (
                  <>
                    <AlertIcon className="h-4 w-4" />
                    <span className={ENTRY_ACTION_LABEL_CLASSES}>Retry Fetch</span>
                  </>
                ) : (
                  <>
                    <DocumentIcon className="h-4 w-4" />
                    <span className={ENTRY_ACTION_LABEL_CLASSES}>Full Content</span>
                  </>
                )}
              </Button>
            )}

            {/* Summarize button */}
            {canSummarize && (
              <Button
                variant={summaryOn ? "primary" : "ghost"}
                size="sm"
                onClick={handleSummarize}
                disabled={isSummarizing}
                title={entryActionTitle(summary ? "Toggle summary" : "Generate AI summary", {
                  hotkey: SHORTCUTS.toggleSummary.hotkey,
                  enabled: keyboardShortcutsEnabled,
                })}
              >
                {isSummarizing ? (
                  <>
                    <SpinnerIcon className="h-4 w-4" />
                    <span className={ENTRY_ACTION_LABEL_CLASSES}>Summarizing...</span>
                  </>
                ) : summary ? (
                  <>
                    <SparklesIcon className="h-4 w-4" filled={showSummary} />
                    <span className={ENTRY_ACTION_LABEL_CLASSES}>
                      {showSummary ? "Hide Summary" : "Show Summary"}
                    </span>
                  </>
                ) : (
                  <>
                    <SparklesIcon className="h-4 w-4" />
                    <span className={ENTRY_ACTION_LABEL_CLASSES}>Summarize</span>
                  </>
                )}
              </Button>
            )}

            {/* Last, so on phones its transport takes a row of its own while playing */}
            {narration.controls}
          </>
        }
        beforeContent={
          <>
            {/* Summary card - shown above content when available */}
            {showSummary && (summary || summaryError || isSummarizing) && (
              <SummaryCard
                summary={summary?.text ?? ""}
                modelId={summary?.modelId ?? ""}
                generatedAt={summary?.generatedAt ?? null}
                isLoading={isSummarizing}
                error={summaryError}
                onClose={onSummaryClose}
                onRegenerate={
                  summaryError || summary?.settingsChanged ? onSummaryRegenerate : undefined
                }
              />
            )}

            {narration.highlightStyles}

            {beforeContent}
          </>
        }
        afterContent={afterContent}
      />
      {/* After the article, so Tab from a selection reaches it. */}
      {narration.listenFromSelection}
    </>
  );
}
