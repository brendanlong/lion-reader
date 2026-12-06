/**
 * MarkAllReadButton Component
 *
 * Button (and Shift+A shortcut) that opens a confirmation dialog to mark all
 * entries as read. Encapsulates the button, dialog, and state management.
 */

"use client";

import { useState } from "react";
import { CheckCircleIcon } from "@/components/ui/icons";
import { TOOLBAR_LABEL_CLASSES } from "@/components/ui/state-toggle-button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useShortcutHotkeys } from "@/components/keyboard/useShortcutHotkeys";
import { formatHotkey, SHORTCUTS } from "@/components/keyboard/shortcuts";

interface MarkAllReadButtonProps {
  /** Description of what will be marked as read (e.g., "this feed", "all items") */
  contextDescription: string;
  /** Whether the mark all read mutation is in progress */
  isLoading: boolean;
  /** Called when the user confirms marking all as read */
  onConfirm: () => void;
  /** Whether Shift+A opens the dialog */
  shortcutEnabled?: boolean;
}

export function MarkAllReadButton({
  contextDescription,
  isLoading,
  onConfirm,
  shortcutEnabled = false,
}: MarkAllReadButtonProps) {
  const [showDialog, setShowDialog] = useState(false);

  useShortcutHotkeys(
    SHORTCUTS.markAllRead.hotkey,
    (e) => {
      e.preventDefault();
      setShowDialog(true);
    },
    { enabled: shortcutEnabled },
    [shortcutEnabled]
  );

  return (
    <>
      <button
        type="button"
        onClick={() => setShowDialog(true)}
        className="control-outline text-muted hover:bg-surface-muted hover:text-body inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-md p-2 transition-colors"
        title={`Mark all as read (${formatHotkey(SHORTCUTS.markAllRead.hotkey)})`}
        aria-label="Mark all as read"
      >
        <CheckCircleIcon className="h-5 w-5" />
        <span className={TOOLBAR_LABEL_CLASSES}>Mark all read</span>
      </button>

      <ConfirmDialog
        isOpen={showDialog}
        title="Mark all as read?"
        confirmLabel="Mark All Read"
        isLoading={isLoading}
        onConfirm={() => {
          onConfirm();
          setShowDialog(false);
        }}
        onCancel={() => setShowDialog(false)}
      >
        This will mark all unread entries in {contextDescription} as read.
      </ConfirmDialog>
    </>
  );
}
