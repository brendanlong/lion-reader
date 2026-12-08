/**
 * Selects which stored content variant is currently on screen.
 *
 * The entry view can show one of three variants — fetched full content, cleaned
 * feed content, or the original feed content — chosen by the
 * `fetchFullContent`/"show original" toggles. This selector is the single source
 * of truth for that choice, shared by the renderer (`EntryContentBody`), the
 * entries service and the narration service: narration must read aloud (and
 * highlight against) exactly the HTML the user is looking at, so the server
 * narrates the same variant the client displays and the paragraph map's element
 * indices line up with the rendered DOM.
 */

import { escapeHtml } from "@/lib/plain-text-html";

export interface EntryContentFields {
  fullContentCleaned?: string | null;
  contentCleaned: string | null;
  contentOriginal: string | null;
}

export interface EntryContentView {
  /** Full (fetched-from-URL) content is being shown. */
  showFullContent: boolean;
  /** The original (uncleaned) feed content is being shown. */
  showOriginal: boolean;
}

/**
 * Whether the entry view shows fetched full content: the subscription asks for
 * it and a fetch succeeded.
 */
export function showsFullContent(entry: {
  fullContentCleaned?: string | null;
  fullContentFetchedAt?: Date | null;
  fullContentError?: string | null;
  fetchFullContent?: boolean | null;
}): boolean {
  return Boolean(
    entry.fetchFullContent &&
    entry.fullContentCleaned &&
    entry.fullContentFetchedAt &&
    !entry.fullContentError
  );
}

/**
 * Returns the content variant currently displayed, mirroring the priority in
 * `EntryContentBody`: full content > cleaned feed content > original feed
 * content, with "show original" forcing the original variant.
 */
export function selectDisplayedContent(
  fields: EntryContentFields,
  view: EntryContentView
): string | null {
  if (view.showFullContent) {
    return fields.fullContentCleaned ?? null;
  }
  if (view.showOriginal) {
    return fields.contentOriginal;
  }
  return fields.contentCleaned ?? fields.contentOriginal;
}

/**
 * The entry with the body a reader without content toggles shows, as sanitized
 * HTML (the native app's offline entry): the variant `selectDisplayedContent`
 * picks (full content when `showsFullContent`, never "show original"), or
 * failing that (none, or empty) the summary as a paragraph of text, as
 * `EntryContentRenderer` falls back.
 */
export function withShownBody<
  T extends EntryContentFields &
    Parameters<typeof showsFullContent>[0] & { summary: string | null },
>(entry: T): T & { content: string | null; showsFullContent: boolean } {
  const full = showsFullContent(entry);
  const shown = selectDisplayedContent(entry, { showFullContent: full, showOriginal: false });
  return {
    ...entry,
    content: shown || (entry.summary ? `<p>${escapeHtml(entry.summary)}</p>` : null),
    showsFullContent: full,
  };
}
