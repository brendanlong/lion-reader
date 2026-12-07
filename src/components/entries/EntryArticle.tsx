/**
 * EntryArticle Component (SSR-safe)
 *
 * Pure presentational component for rendering an article.
 * Extracted from EntryContentBody to be SSR-compatible (no "use client").
 * Interactive features (narration, summarization, etc.) are passed
 * as slots from client components.
 */

import { type ReactNode, type CSSProperties, type RefObject } from "react";
import { ArrowLeftIcon, ExternalLinkIcon } from "@/components/ui/icons";
import { LocalTime } from "@/components/ui/local-time";
import { SkeletonText } from "@/components/ui/skeleton";
import { ENTRY_TEXT_STYLE } from "@/lib/appearance/config";
import { getDomain } from "@/lib/format";
import { formatDate } from "./EntryContentHelpers";
import { EntryContentRenderer } from "./EntryContentRenderer";

const DEFAULT_TEXT_SIZE_CLASS = "prose prose-zinc dark:prose-invert";
const ARTICLE_CLASSES = "mx-auto max-w-3xl px-4 pt-6 sm:pt-8";
/** Bottom padding for an article with no action bar, which otherwise provides it. */
const ARTICLE_END_CLASSES = "pb-6 sm:pb-8";
const TITLE_TEXT_CLASSES =
  "ui-text-xl sm:ui-text-2xl text-body leading-tight font-bold md:text-3xl";
const META_ROW_CLASSES =
  "ui-text-xs sm:ui-text-sm text-muted flex flex-wrap items-center gap-x-3 gap-y-1 sm:gap-x-4 sm:gap-y-2";

export interface EntryArticleProps {
  /** The article title */
  title: string;
  /** The article URL (null for email entries without a URL) */
  url: string | null;
  /** The source name (feed title or site name) */
  source: string;
  /** The article author */
  author: string | null;
  /** The date to display */
  date: Date;
  /**
   * Optional IANA time zone for formatting `date`. Omit to use the ambient zone
   * (the visitor's local zone). A prerendered mount passes a fixed zone on the
   * server so its SSR'd date doesn't render in the host's UTC; the `<time>`
   * re-renders in the visitor's zone after hydration (see LocalTime).
   */
  dateTimeZone?: string;
  /** Optional prefix for the date (e.g., "Saved") */
  datePrefix?: string;
  /** Pre-sanitized HTML content */
  contentHtml: string | null;
  /** Fallback text content (summary or excerpt) */
  fallbackContent: string | null;
  /** CSS class for text size (from useEntryTextStyles or default) */
  textSizeClass?: string;
  /** Inline style for text appearance */
  textStyle?: CSSProperties;
  /** Optional domain for footer link (defaults to extracting from url) */
  footerLinkDomain?: string;
  /** Unsubscribe URL extracted from email newsletter (null for non-email entries) */
  unsubscribeUrl?: string | null;
  /** Whether content is loading (shows skeleton) */
  isContentLoading?: boolean;
  /** Ref for the content container (for highlighting, image prefetch) */
  contentRef?: RefObject<HTMLDivElement | null>;
  /** A marker just after the content's last line, to tell when that's on screen. */
  contentEndRef?: RefObject<HTMLDivElement | null>;
  /** Shows a "Back to list" button calling this */
  onBack?: () => void;
  // Slots for interactive client components
  /**
   * The article's actions (star, read, narration, summarize, …), shown in a bar
   * that floats at the bottom of the screen while reading and settles after
   * the footer at the end.
   */
  actionButtons?: ReactNode;
  /** Content inserted before the main article content (e.g., summary card, narration highlight styles) */
  beforeContent?: ReactNode;
  /** Content inserted after the article content (e.g., CTA buttons in demo) */
  afterContent?: ReactNode;
  /** Click handler for the rendered content (e.g. narrating from a paragraph) */
  onContentClick?: React.MouseEventHandler;
  /** Touch event handlers for swipe gestures */
  onTouchStart?: React.TouchEventHandler;
  onTouchEnd?: React.TouchEventHandler;
  onTouchCancel?: React.TouchEventHandler;
}

export function EntryArticle({
  title,
  url,
  source,
  author,
  date,
  dateTimeZone,
  datePrefix,
  contentHtml,
  fallbackContent,
  textSizeClass = DEFAULT_TEXT_SIZE_CLASS,
  textStyle,
  footerLinkDomain,
  unsubscribeUrl,
  isContentLoading,
  contentRef,
  contentEndRef,
  onBack,
  actionButtons,
  beforeContent,
  afterContent,
  onContentClick,
  onTouchStart,
  onTouchEnd,
  onTouchCancel,
}: EntryArticleProps) {
  const displayFooterDomain = footerLinkDomain ?? (url ? getDomain(url) : "original site");

  return (
    // At least as tall as the screen, so the action bar stays at its foot even
    // when the article is shorter.
    <article
      className={`${ARTICLE_CLASSES} flex min-h-full flex-col ${actionButtons ? "" : ARTICLE_END_CLASSES}`}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      <div className="flex-1">
        {onBack && <BackButton onBack={onBack} />}

        {/* Header */}
        <header className="mb-6 sm:mb-8">
          {/* Title and meta */}
          <div className="mb-4 sm:mb-6">
            {/* Title */}
            <div className="mb-2">
              {url ? (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${TITLE_TEXT_CLASSES} hover:text-accent block transition-colors`}
                >
                  {title}
                </a>
              ) : (
                <h1 className={TITLE_TEXT_CLASSES}>{title}</h1>
              )}
            </div>

            {/* Meta row: Source, Author, Date */}
            <div className={META_ROW_CLASSES}>
              <span className="font-medium">{source}</span>
              {author && author.toLowerCase().trim() !== source.toLowerCase().trim() && (
                <>
                  <span aria-hidden="true" className="text-faint hidden sm:inline">
                    |
                  </span>
                  <span className="hidden sm:inline">by {author}</span>
                  <span className="sm:hidden">- {author}</span>
                </>
              )}
              <span aria-hidden="true" className="text-faint hidden sm:inline">
                |
              </span>
              <LocalTime
                date={date}
                format={(d) =>
                  `${datePrefix ? `${datePrefix} ` : ""}${formatDate(d, dateTimeZone)}`
                }
                className="basis-full sm:basis-auto"
              />
            </div>
          </div>
        </header>

        {/* Divider */}
        <hr className="border-edge-strong mb-6 sm:mb-8" />

        {/* Before content slot (summary card, narration highlight styles) */}
        {beforeContent}

        {/* Content - show skeleton during progressive loading, otherwise render content */}
        {isContentLoading ? (
          <ContentSkeleton />
        ) : (
          <EntryContentRenderer
            sanitizedContent={contentHtml}
            fallbackContent={fallbackContent}
            contentRef={contentRef}
            onClick={onContentClick}
            textSizeClass={textSizeClass}
            textStyle={textStyle ?? {}}
          />
        )}
        {contentEndRef && !isContentLoading && <div ref={contentEndRef} aria-hidden="true" />}

        {/* After content slot (CTA buttons, etc.) */}
        {afterContent}

        {/* Footer with original link and unsubscribe link */}
        {(url || unsubscribeUrl) && (
          <footer className="border-edge-strong mt-8 border-t pt-6 sm:mt-12 sm:pt-8">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              {url && (
                <a
                  href={url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ui-text-sm text-accent hover:text-accent-hover inline-flex min-h-[44px] items-center gap-2 font-medium transition-colors"
                >
                  <ExternalLinkIcon className="h-4 w-4" />
                  Read on {displayFooterDomain}
                </a>
              )}
              {unsubscribeUrl && (
                <a
                  href={unsubscribeUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="ui-text-sm text-muted hover:text-body active:text-body inline-flex min-h-[44px] items-center gap-2 font-medium transition-colors"
                >
                  <ExternalLinkIcon className="h-4 w-4" />
                  Unsubscribe
                </a>
              )}
            </div>
          </footer>
        )}
      </div>

      {/* On e-paper the bar's own edge outlines its buttons as a group, so they
          drop their individual outlines; a button that's on is a black fill. */}
      {actionButtons && (
        <div className="@container/actions pointer-events-none sticky bottom-0 -mx-4 mt-6 flex justify-center px-4 pb-4">
          <div className="border-edge-strong bg-surface/95 epaper:bg-surface epaper:shadow-none epaper:backdrop-blur-none epaper:[&_.control-outline]:border-transparent pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-0 rounded-3xl border px-1 py-1.5 shadow-lg backdrop-blur-sm sm:gap-1 sm:px-2">
            {actionButtons}
          </div>
        </div>
      )}
    </article>
  );
}

function BackButton({ onBack }: { onBack: () => void }) {
  return (
    <button
      onClick={onBack}
      className="control-outline ui-text-sm text-muted hover:bg-surface-muted hover:text-body active:bg-surface-pressed mb-4 -ml-2 inline-flex min-h-[44px] items-center gap-2 rounded-md px-2 transition-colors sm:mb-6"
    >
      <ArrowLeftIcon className="h-4 w-4" />
      <span>Back to list</span>
    </button>
  );
}

/**
 * The article layout with placeholder lines, for when nothing about the entry
 * is known yet. The back button is real: it doesn't need the entry.
 */
export function EntryArticleSkeleton({ onBack }: { onBack?: () => void }) {
  return (
    <div className={`${ARTICLE_CLASSES} ${ARTICLE_END_CLASSES}`}>
      {onBack && <BackButton onBack={onBack} />}

      <header className="mb-6 sm:mb-8">
        <div className="mb-4 sm:mb-6">
          <div className={`${TITLE_TEXT_CLASSES} mb-2`}>
            <SkeletonText width="w-3/4" />
            <SkeletonText width="w-1/2" />
          </div>
          <div className={META_ROW_CLASSES}>
            <SkeletonText width="w-24" />
            {/* The date wraps to its own line on mobile, as in the real meta row */}
            <SkeletonText width="w-32" className="basis-full sm:basis-auto" />
          </div>
        </div>
      </header>

      <hr className="border-edge-strong mb-6 sm:mb-8" />

      <ContentSkeleton />
    </div>
  );
}

const CONTENT_SKELETON_PARAGRAPHS = [
  ["w-full", "w-full", "w-11/12", "w-2/3"],
  ["w-full", "w-11/12", "w-full", "w-1/3"],
  ["w-full", "w-4/5"],
];

/** Paragraphs of placeholder lines in the reader's text settings, so each line is a line of the article. */
function ContentSkeleton() {
  return (
    <div className={`${DEFAULT_TEXT_SIZE_CLASS} max-w-none`} style={ENTRY_TEXT_STYLE} role="status">
      <span className="sr-only">Loading content...</span>
      {CONTENT_SKELETON_PARAGRAPHS.map((lines, i) => (
        <p key={i}>
          {lines.map((width, j) => (
            <SkeletonText key={j} width={width} />
          ))}
        </p>
      ))}
    </div>
  );
}
