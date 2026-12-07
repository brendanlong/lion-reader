/**
 * The reader action bar's picker for which stored version of the article
 * shows: the full article fetched from its page, the feed's content, or the
 * feed's content before cleaning. One button for all of them keeps the bar on
 * one row on a phone.
 */

"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  AlertIcon,
  CheckIcon,
  CodeBracketIcon,
  DocumentIcon,
  DocumentTextIcon,
  SpinnerIcon,
} from "@/components/ui/icons";
import { ENTRY_ACTION_LABEL_CLASSES } from "./entry-action-bar";

/**
 * `feed` is what shows by default: the cleaned content, or the original when
 * that's all there is. `original` is offered only beside a cleaned version.
 */
export type ContentVersion = "full" | "feed" | "original";

/** On the bar's button as well as in the menu, so the bar shows which version is on without a label. */
const VERSION_ICONS = {
  full: DocumentTextIcon,
  feed: DocumentIcon,
  original: CodeBracketIcon,
} satisfies Record<ContentVersion, unknown>;

function versionLabel(version: ContentVersion, offered: readonly ContentVersion[]): string {
  switch (version) {
    case "full":
      return "Full content";
    case "feed":
      return offered.includes("original") ? "Cleaned up" : "Feed content";
    case "original":
      return "Original";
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
  /** Choosing the full content again after it failed to fetch calls this. */
  onRetryFull?: () => void;
}

export function ContentVersionButton({
  offered,
  selected,
  onSelect,
  isFetchingFull = false,
  fullError = null,
  onRetryFull,
}: ContentVersionButtonProps) {
  const [isOpen, setIsOpen] = useState(false);
  const idPrefix = useId();
  if (offered.length < 2) return null;
  const close = () => setIsOpen(false);
  const showsError = Boolean(fullError) && selected === "full" && !isFetchingFull;
  const selectedLabel = versionLabel(selected, offered);
  const SelectedIcon = VERSION_ICONS[selected];
  const descriptions: Partial<Record<ContentVersion, string>> = {
    full: showsError
      ? `Couldn't be fetched (${fullError}). Choose it to try again.`
      : "Fetched from the source",
    original: "Shown without cleaning",
  };

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setIsOpen(true)}
        aria-haspopup="dialog"
        aria-label={`Article version: ${selectedLabel}${isFetchingFull ? ", fetching" : showsError ? ", couldn't be fetched" : ""}`}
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
          <SelectedIcon className="h-4 w-4" />
        )}
        <span className={ENTRY_ACTION_LABEL_CLASSES}>{selectedLabel}</span>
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
            {offered.map((version) => {
              const isSelected = version === selected;
              const description = descriptions[version];
              const Icon = VERSION_ICONS[version];
              return (
                <li key={version}>
                  <button
                    type="button"
                    aria-current={isSelected}
                    aria-labelledby={`${idPrefix}-${version}-label`}
                    aria-describedby={
                      description ? `${idPrefix}-${version}-description` : undefined
                    }
                    data-autofocus={isSelected ? "" : undefined}
                    onClick={() => {
                      if (!isSelected) onSelect(version);
                      else if (version === "full" && showsError) onRetryFull?.();
                      close();
                    }}
                    className={`ui-text-sm text-body hover:bg-surface-muted active:bg-surface-pressed flex min-h-[44px] w-full items-center gap-3 rounded-md px-3 py-2 text-left transition-colors ${
                      isSelected ? "bg-surface-muted control-outline" : "control-outline-none"
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="flex flex-1 flex-col">
                      <span id={`${idPrefix}-${version}-label`} className="font-medium">
                        {versionLabel(version, offered)}
                      </span>
                      {description && (
                        <span
                          id={`${idPrefix}-${version}-description`}
                          className="ui-text-xs text-muted"
                        >
                          {description}
                        </span>
                      )}
                    </span>
                    {isSelected && <CheckIcon className="h-4 w-4 shrink-0" />}
                  </button>
                </li>
              );
            })}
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
