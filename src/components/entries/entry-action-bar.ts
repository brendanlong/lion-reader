import { formatHotkey, hotkeyAlternatives } from "@/components/keyboard/shortcuts";

/**
 * An action button's text label: shown when the bar is wide enough for every
 * label, otherwise only an accessible name beside the icon. Keyed to the bar's
 * own width (it's an `@container/actions`), not the viewport's, because the
 * sidebar and the article's max width decide how much room it has.
 */
export const ENTRY_ACTION_LABEL_CLASSES = "sr-only @2xl/actions:not-sr-only @2xl/actions:ml-2";

/** An action's tooltip: what it does, plus its keyboard shortcut if it has one. */
export function entryActionTitle(action: string, hotkey?: string): string {
  return hotkey ? `${action} (${formatHotkey(hotkeyAlternatives(hotkey)[0])})` : action;
}
