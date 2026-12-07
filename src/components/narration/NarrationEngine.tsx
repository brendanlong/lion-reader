/**
 * Runs `useNarration` for an article and reports it to the article view.
 *
 * Loaded with next/dynamic (see index.tsx) so the narration engine (speech
 * players, sentence splitting, paragraph mapping) stays out of the initial
 * bundle. Renders nothing; unmounting it stops narration.
 */

"use client";

import { useLayoutEffect, useMemo, useRef } from "react";
import { useNarration } from "./useNarration";
import type { UseNarrationConfig, UseNarrationReturn } from "./useNarrationTypes";

interface NarrationEngineProps extends UseNarrationConfig {
  /**
   * Receives the engine's view whenever it changes, and null on unmount. Its
   * controls are stable across renders (they forward to the latest engine), so
   * the article view can hold the view in state without a render loop.
   */
  onChange: (view: UseNarrationReturn | null) => void;
}

export function NarrationEngineImpl({ onChange, ...config }: NarrationEngineProps) {
  const narration = useNarration(config);

  // The hook's callbacks change identity on most renders; forwarding through a
  // ref keeps the reported controls stable, so reporting them can't loop.
  const latest = useRef(narration);
  useLayoutEffect(() => {
    latest.current = narration;
  });
  const controls = useMemo(
    () => ({
      play: () => latest.current.play(),
      pause: () => latest.current.pause(),
      skipForward: () => latest.current.skipForward(),
      skipBackward: () => latest.current.skipBackward(),
      playFromElement: (elementIndex: number) => latest.current.playFromElement(elementIndex),
      listenFrom: (elementIndex: number) => latest.current.listenFrom(elementIndex),
      stop: () => latest.current.stop(),
    }),
    []
  );

  const { state, isSupported, isCheckingVoices } = narration;

  // Layout effects, so the view re-renders with a new state before paint.
  useLayoutEffect(() => {
    onChange({ ...controls, state, isSupported, isCheckingVoices });
  }, [onChange, controls, state, isSupported, isCheckingVoices]);
  useLayoutEffect(() => () => onChange(null), [onChange]);

  return null;
}
