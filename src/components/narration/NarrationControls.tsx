/**
 * NarrationControls Component
 *
 * The Listen toggle that turns article narration on and off and, while it's
 * on, its transport: play/pause, skip forward/backward and the current
 * paragraph.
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
  ENTRY_ACTION_ON_CLASSES,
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
  const { state, play, pause, stop, skipForward, skipBackward, isSupported, isCheckingVoices } =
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
  const { isPlaying, isBuffering, isGenerating, isActive, shouldPause } = phase;
  const { canSkipBackward, canSkipForward } = phase;
  const isOn = isActive || isGenerating;

  let playPauseLabel: string;
  let playPauseIcon: React.ReactNode;
  if (isGenerating) {
    playPauseLabel = "Generating...";
    playPauseIcon = <SpinnerIcon className="h-5 w-5" />;
  } else if (isBuffering) {
    // A chunk is generating, but playback is active — keep the spinner as an
    // activity indicator while letting the button pause.
    playPauseLabel = "Pause";
    playPauseIcon = <SpinnerIcon className="h-5 w-5" />;
  } else if (isPlaying) {
    playPauseLabel = "Pause";
    playPauseIcon = <PauseIcon className="h-5 w-5" />;
  } else {
    playPauseLabel = "Resume";
    playPauseIcon = <PlayIcon className="h-5 w-5" />;
  }
  const onClasses = isOn ? ENTRY_ACTION_ON_CLASSES : "";
  const listenDescription = startsAtMark
    ? "Listen from the highlighted paragraph"
    : "Listen to this article";

  return (
    <>
      {/* Stays where it is while narration is on, to turn it off again. */}
      <Button
        variant="ghost"
        size="sm"
        onClick={isOn ? stop : play}
        disabled={isCheckingVoices && !isOn}
        aria-pressed={isOn}
        aria-label={!isOn && startsAtMark ? listenDescription : "Listen"}
        title={
          isOn
            ? "Stop listening"
            : entryActionTitle(listenDescription, {
                hotkey: SHORTCUTS.playPause.hotkey,
                enabled: shortcutsEnabled,
              })
        }
      >
        <NarrationIcon className={`h-4 w-4 ${onClasses}`} filled={isOn} />
        <span className={`${ENTRY_ACTION_LABEL_CLASSES} ${onClasses}`}>Listen</span>
      </Button>

      {/* Icon-only, and on phones a row of its own, to keep the action bar's first row as it was. */}
      {isOn && (
        <div className="flex items-center justify-center gap-1 max-sm:basis-full">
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

          <Button
            variant="ghost"
            size="sm"
            onClick={shouldPause ? pause : play}
            disabled={isGenerating || (isCheckingVoices && !shouldPause)}
            aria-label={playPauseLabel}
            title={entryActionTitle(playPauseLabel, {
              hotkey: SHORTCUTS.playPause.hotkey,
              enabled: shortcutsEnabled,
            })}
          >
            {playPauseIcon}
          </Button>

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

          {totalParagraphs > 0 && (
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
      )}
    </>
  );
}
