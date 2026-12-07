/**
 * NarrationControls Component
 *
 * Provides playback controls for article narration:
 * - Play/pause button
 * - Skip forward/backward buttons
 * - Current paragraph indicator
 * - Loading state
 *
 * Only renders if narration is supported in the current browser.
 *
 * NOTE: This component is loaded with next/dynamic ssr: false (see index.tsx).
 * This avoids hydration mismatches since we can't check browser support on the server.
 *
 * Usage: `narration` is the view `<NarrationEngine onChange={...}>` reports
 * (the engine runs useNarration); null until the engine has loaded.
 * ```tsx
 * import { NarrationControls, NarrationEngine } from "@/components/narration";
 *
 * <NarrationEngine id={id} content={content} onChange={setNarration} />
 * <NarrationControls narration={narration} />
 * ```
 */

"use client";

import { getNarrationPhase, type UseNarrationReturn } from "./useNarrationTypes";
import { useNarrationKeyboardShortcuts } from "./useNarrationKeyboardShortcuts";
import { Button } from "@/components/ui/button";
import { SHORTCUTS } from "@/components/keyboard/shortcuts";
import { useKeyboardShortcutsContext } from "@/components/keyboard/KeyboardShortcutsProvider";
import {
  ENTRY_ACTION_LABEL_CLASSES,
  entryActionTitle,
} from "@/components/entries/entry-action-bar";
import {
  PlayIcon,
  PauseIcon,
  SpinnerIcon,
  SkipBackwardIcon,
  SkipForwardIcon,
  NarrationIcon,
} from "@/components/ui/icons";

/**
 * Props for the NarrationControls component.
 */
export interface NarrationControlsProps {
  /**
   * The narration engine to drive, as reported by `NarrationEngine` to the
   * article view (which also needs the state for highlighting). A second
   * `useNarration` would mean a second speech engine for the same article.
   */
  narration: UseNarrationReturn;
  /** Listen starts at the paragraph the reader marked, not the top. */
  startsAtMark?: boolean;
}

/**
 * NarrationControls implementation.
 *
 * Exported for dynamic import in index.ts. Use the default export from
 * "@/components/narration" which wraps this with ssr: false.
 *
 * Renders playback controls for article narration. Only renders
 * if the Web Speech API is supported in the current browser.
 */
export function NarrationControlsImpl({ narration, startsAtMark = false }: NarrationControlsProps) {
  const { state, play, pause, skipForward, skipBackward, isSupported, isCheckingVoices } =
    narration;
  const phase = getNarrationPhase(state);
  const { enabled: shortcutsEnabled } = useKeyboardShortcutsContext();

  // Enable keyboard shortcuts for narration (must be called before early return)
  useNarrationKeyboardShortcuts({
    phase,
    controls: { play, pause, skipForward, skipBackward },
    isSupported,
  });

  // Don't render if narration is not supported in this browser
  // This check is safe since we're loaded with ssr: false
  if (!isSupported) {
    return null;
  }

  const { currentNarrationParagraph, totalParagraphs } = state;
  const {
    isPlaying,
    isPaused,
    isBuffering,
    isGenerating,
    isActive,
    shouldPause,
    canSkipBackward,
    canSkipForward,
  } = phase;

  // Determine the main button label and icon
  let mainButtonLabel: string;
  let mainButtonIcon: React.ReactNode;

  if (isGenerating) {
    mainButtonLabel = "Generating...";
    mainButtonIcon = <SpinnerIcon className="h-5 w-5" />;
  } else if (isBuffering) {
    // A chunk is generating, but playback is active — keep the spinner as an
    // activity indicator while letting the button pause.
    mainButtonLabel = "Pause";
    mainButtonIcon = <SpinnerIcon className="h-5 w-5" />;
  } else if (isPlaying) {
    mainButtonLabel = "Pause";
    mainButtonIcon = <PauseIcon className="h-5 w-5" />;
  } else if (isPaused) {
    mainButtonLabel = "Resume";
    mainButtonIcon = <PlayIcon className="h-5 w-5" />;
  } else {
    mainButtonLabel = "Listen";
    mainButtonIcon = <NarrationIcon />;
  }
  const isListen = mainButtonLabel === "Listen";
  const listenDescription = startsAtMark
    ? "Listen from the highlighted paragraph"
    : "Listen to this article";

  return (
    <div
      className={`flex items-center justify-center gap-1 ${isActive ? "max-sm:basis-full" : ""}`}
    >
      {/* Skip backward button - only show when active */}
      {isActive && (
        <Button
          variant="ghost"
          size="sm"
          onClick={skipBackward}
          disabled={!canSkipBackward}
          aria-label="Previous paragraph"
          title={entryActionTitle("Previous paragraph", {
            hotkey: SHORTCUTS.previousParagraph.hotkey,
            enabled: shortcutsEnabled,
          })}
          className="min-w-[36px] px-2"
        >
          <SkipBackwardIcon />
        </Button>
      )}

      {/* Main play/pause button */}
      <Button
        variant="ghost"
        size="sm"
        onClick={shouldPause ? pause : play}
        disabled={isGenerating || (isCheckingVoices && !shouldPause)}
        aria-label={isListen && startsAtMark ? listenDescription : mainButtonLabel}
        title={entryActionTitle(isListen ? listenDescription : mainButtonLabel, {
          hotkey: SHORTCUTS.playPause.hotkey,
          enabled: shortcutsEnabled,
        })}
      >
        {mainButtonIcon}
        {/* Once narration starts, the skip buttons and counter join this one, so
            the transport goes icon-only to keep the action bar on one row. */}
        <span className={isListen ? ENTRY_ACTION_LABEL_CLASSES : "sr-only"}>{mainButtonLabel}</span>
      </Button>

      {/* Skip forward button - only show when active */}
      {isActive && (
        <Button
          variant="ghost"
          size="sm"
          onClick={skipForward}
          disabled={!canSkipForward}
          aria-label="Next paragraph"
          title={entryActionTitle("Next paragraph", {
            hotkey: SHORTCUTS.nextParagraph.hotkey,
            enabled: shortcutsEnabled,
          })}
          className="min-w-[36px] px-2"
        >
          <SkipForwardIcon />
        </Button>
      )}

      {/* Paragraph indicator - only show when active */}
      {isActive && totalParagraphs > 0 && (
        <span
          className="ui-text-xs text-muted pr-1 tabular-nums"
          title="Click a paragraph to narrate from there"
        >
          <span aria-hidden="true">
            {currentNarrationParagraph + 1}/{totalParagraphs}
          </span>
          <span className="sr-only">
            Paragraph {currentNarrationParagraph + 1} of {totalParagraphs}
          </span>
        </span>
      )}
    </div>
  );
}
