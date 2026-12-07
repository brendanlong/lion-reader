/**
 * The reader action bar's picker for which stored version of the article
 * shows: the full article fetched from its page, the feed's content, or the
 * feed's content before cleaning. One button for all of them keeps the bar on
 * one row on a phone.
 */

"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertIcon, CheckIcon, DocumentIcon, SpinnerIcon } from "@/components/ui/icons";
import { ENTRY_ACTION_LABEL_CLASSES } from "./entry-action-bar";

/**
 * `feed` is what shows by default: the cleaned content, or the original when
 * that's all there is. `original` is offered only beside a cleaned version.
 */
export type ContentVersion = "full" | "feed" | "original";

function versionLabel(version: ContentVersion, offered: readonly ContentVersion[]): string {
  const offersFull = offered.includes("full");
  switch (version) {
    case "full":
      return "Full content";
    case "feed":
      return offersFull || !offered.includes("original") ? "Feed content" : "Cleaned up";
    case "original":
      return offersFull ? "Original feed content" : "Original";
  }
}

interface ContentVersionButtonProps {
  /** The versions this article can show, in menu order. Renders nothing for fewer than two. */
  offered: readonly ContentVersion[];
  selected: ContentVersion;
  onSelect: (version: ContentVersion) => void;
  isFetchingFull?: boolean;
  /** Why the last fetch of the full content failed, if it did. */
  fullError?: string | null;
}

export function ContentVersionButton({
  offered,
  selected,
  onSelect,
  isFetchingFull = false,
  fullError = null,
}: ContentVersionButtonProps) {
  const [isOpen, setIsOpen] = useState(false);
  if (offered.length < 2) return null;
  const close = () => setIsOpen(false);
  const showsError = Boolean(fullError) && selected === "full";

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setIsOpen(true)}
        aria-haspopup="dialog"
        className={showsError ? "border-danger-border text-danger hover:bg-danger-subtle" : ""}
        title={
          showsError
            ? `Couldn't fetch the full content (${fullError})`
            : "Choose which version of the article to show"
        }
      >
        {isFetchingFull ? (
          <SpinnerIcon className="h-4 w-4" />
        ) : showsError ? (
          <AlertIcon className="h-4 w-4" />
        ) : (
          <DocumentIcon className="h-4 w-4" />
        )}
        <span className={ENTRY_ACTION_LABEL_CLASSES}>{versionLabel(selected, offered)}</span>
      </Button>
      <Dialog
        isOpen={isOpen}
        onClose={close}
        title="Article version"
        titleId="content-version-title"
        size="sm"
      >
        <DialogHeader>
          <DialogTitle id="content-version-title">Article version</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <ul className="space-y-1">
            {offered.map((version) => (
              <li key={version}>
                <button
                  type="button"
                  aria-pressed={version === selected}
                  onClick={() => {
                    if (version !== selected) onSelect(version);
                    close();
                  }}
                  className={`ui-text-sm text-body hover:bg-surface-muted active:bg-surface-pressed flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors ${
                    version === selected
                      ? "bg-surface-muted control-outline"
                      : "control-outline-none"
                  }`}
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                    {version === selected && <CheckIcon className="h-4 w-4" />}
                  </span>
                  <span>
                    <span className="block font-medium">{versionLabel(version, offered)}</span>
                    {version === "full" && (
                      <span className="ui-text-xs text-muted block">
                        {showsError
                          ? `Couldn't be fetched: ${fullError}`
                          : "Fetched from the article's page, for every article from this source"}
                      </span>
                    )}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </DialogBody>
      </Dialog>
    </>
  );
}

/** The picker as the cold-load fallback shows it, before the entry's versions are known. */
export function ContentVersionButtonPlaceholder() {
  return (
    <Button variant="ghost" size="sm" disabled>
      <DocumentIcon className="h-4 w-4" />
      <span className={ENTRY_ACTION_LABEL_CLASSES}>Feed content</span>
    </Button>
  );
}
