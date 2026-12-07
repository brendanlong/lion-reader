/**
 * The Star and Read/Unread toggles and the link to the original in the
 * reader's action bar, shared by the reader (EntryContentBody) and its
 * cold-load fallback (EntryContentFallback).
 *
 * They're icon-only at every width, like the star and unread dot on list rows,
 * which leaves the bar room to label the actions that have no list
 * counterpart. Amber is reserved for the star (an amber `text-star` icon when
 * starred); the read state is deliberately neutral, carried by the filled vs.
 * hollow circle, so "unread" (the most common state) stays quiet.
 */

"use client";

import { Button, buttonClassName } from "@/components/ui/button";
import {
  StarIcon,
  StarFilledIcon,
  CircleIcon,
  CircleFilledIcon,
  ExternalLinkIcon,
} from "@/components/ui/icons";
import { SHORTCUTS } from "@/components/keyboard/shortcuts";
import { useKeyboardShortcutsContext } from "@/components/keyboard/KeyboardShortcutsProvider";
import { useShortcutHotkeys } from "@/components/keyboard/useShortcutHotkeys";
import { entryActionTitle, openOriginal } from "./entry-action-bar";

interface StarButtonProps {
  starred: boolean;
  onToggle: () => void;
}

export function StarButton({ starred, onToggle }: StarButtonProps) {
  const { enabled } = useKeyboardShortcutsContext();
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onToggle}
      aria-label={starred ? "Remove from starred" : "Add to starred"}
      title={entryActionTitle(starred ? "Remove from starred" : "Add to starred", {
        hotkey: SHORTCUTS.toggleStar.hotkey,
        enabled,
      })}
    >
      {starred ? (
        <StarFilledIcon className="text-star h-5 w-5" />
      ) : (
        <StarIcon className="h-5 w-5" />
      )}
    </Button>
  );
}

interface ReadToggleButtonProps {
  read: boolean;
  onToggle: () => void;
}

export function ReadToggleButton({ read, onToggle }: ReadToggleButtonProps) {
  const { enabled } = useKeyboardShortcutsContext();
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onToggle}
      aria-label={read ? "Mark as unread" : "Mark as read"}
      title={entryActionTitle(read ? "Mark as unread" : "Mark as read", {
        hotkey: SHORTCUTS.toggleRead.hotkey,
        enabled,
      })}
    >
      {read ? <CircleIcon className="h-4 w-4" /> : <CircleFilledIcon className="h-4 w-4" />}
    </Button>
  );
}

/**
 * A link to the entry's original page. Binds the open entry's half of `v`;
 * useKeyboardShortcuts handles it in the list.
 */
export function OpenOriginalLink({ url }: { url: string }) {
  const { enabled } = useKeyboardShortcutsContext();
  useShortcutHotkeys(
    SHORTCUTS.openOriginal.hotkey,
    (e) => {
      e.preventDefault();
      openOriginal(url);
    },
    { enabled },
    [url]
  );
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className={buttonClassName({ variant: "ghost", size: "sm" })}
      aria-label="Open original"
      title={entryActionTitle("Open original", { hotkey: SHORTCUTS.openOriginal.hotkey, enabled })}
    >
      <ExternalLinkIcon className="h-4 w-4" />
    </a>
  );
}
