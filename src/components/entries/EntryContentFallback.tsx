/**
 * EntryContentFallback Component
 *
 * Smart loading fallback for entry content that shows the entry's list-item
 * fields from the local store while the full content loads. Falls back to a
 * skeleton when the store doesn't hold the entry.
 *
 * Shows the reader's action bar as it will render: Star/Read/Collections and
 * the link to the original work now (the toggles optimistically), and the
 * buttons that need the full entry (full content, narration, summarize) are
 * disabled with their idle labels.
 */

"use client";

import { useLocalEntry } from "@/lib/hooks/useLocalEntries";
import { entrySourceName } from "@/lib/entry-types";
import { useEntryMutations } from "@/lib/hooks/useEntryMutations";
import { EntryReaderScrollContainer } from "./EntryReaderScrollContainer";
import {
  StarButton,
  ReadToggleButton,
  OpenOriginalLink,
} from "@/components/entries/EntryStateButtons";
import { Button } from "@/components/ui/button";
import { DocumentIcon, SparklesIcon } from "@/components/ui/icons";
import { NarrationControlsSkeleton } from "@/components/narration";
import { useNarrationSettings } from "@/lib/narration/settings";
import { CollectionsButton } from "./CollectionsButton";
import { useEntryContentOptions } from "./EntryContentOptions";
import { EntryArticle, EntryArticleSkeleton } from "./EntryArticle";
import { ENTRY_ACTION_LABEL_CLASSES } from "./entry-action-bar";

interface EntryContentFallbackProps {
  entryId: string;
  /** The read toggle, as the loaded entry's would. */
  onSetRead: (read: boolean) => void;
  onBack?: () => void;
  isSummarizationAvailable: boolean;
}

export function EntryContentFallback({
  entryId,
  onSetRead,
  onBack,
  isSummarizationAvailable,
}: EntryContentFallbackProps) {
  const cachedEntry = useLocalEntry(entryId);
  // Star/read work optimistically even while the full entry loads
  const { setStarred } = useEntryMutations();
  const [narrationSettings] = useNarrationSettings();
  const { offersFullContent } = useEntryContentOptions();

  return (
    <EntryReaderScrollContainer>
      {cachedEntry ? (
        <EntryArticle
          title={cachedEntry.title ?? "Untitled"}
          url={cachedEntry.url}
          source={entrySourceName(cachedEntry)}
          author={cachedEntry.author}
          date={cachedEntry.publishedAt ?? cachedEntry.fetchedAt}
          contentHtml={null}
          fallbackContent={null}
          isContentLoading
          onBack={onBack}
          actionButtons={
            <>
              <StarButton
                starred={cachedEntry.starred}
                onToggle={() => setStarred(entryId, !cachedEntry.starred)}
              />
              <ReadToggleButton
                read={cachedEntry.read}
                onToggle={() => onSetRead(!cachedEntry.read)}
              />
              {cachedEntry.url && <OpenOriginalLink url={cachedEntry.url} />}
              <CollectionsButton entryId={entryId} />
              {cachedEntry.url && offersFullContent?.(entryId) !== false && (
                <Button variant="ghost" size="sm" disabled>
                  <DocumentIcon className="h-4 w-4" />
                  <span className={ENTRY_ACTION_LABEL_CLASSES}>Full Content</span>
                </Button>
              )}
              {isSummarizationAvailable && (
                <Button variant="ghost" size="sm" disabled>
                  <SparklesIcon className="h-4 w-4" />
                  <span className={ENTRY_ACTION_LABEL_CLASSES}>Summarize</span>
                </Button>
              )}
              {narrationSettings.enabled && <NarrationControlsSkeleton />}
            </>
          }
        />
      ) : (
        <EntryArticleSkeleton onBack={onBack} />
      )}
    </EntryReaderScrollContainer>
  );
}
