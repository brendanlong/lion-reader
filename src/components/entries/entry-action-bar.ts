import { formatHotkey, hotkeyAlternatives } from "@/components/keyboard/shortcuts";

/**
 * How much of the reader's bottom edge the floating action bar can cover (its
 * tallest is two rows on a phone while narration plays): scrolling to a
 * focused link, Page Down and narration's auto-scroll all keep clear of it.
 */
export const ACTION_BAR_CLEARANCE_PX = 112;

/**
 * An action button's text label: shown when the bar is wide enough for every
 * label, otherwise only an accessible name beside the icon. Keyed to the bar's
 * own width (it's an `@container/actions`), not the viewport's, because the
 * sidebar and the article's max width decide how much room it has.
 */
export const ENTRY_ACTION_LABEL_CLASSES = "sr-only @2xl/actions:not-sr-only @2xl/actions:ml-2";

/**
 * For the icon and label of an action that's on (narration playing, the summary
 * showing): the icon is filled too, and the button itself stays plain. E-paper
 * keeps the ink and has the fill alone: the accent grays out lighter than the
 * other labels there, which reads as dimmed.
 */
export const ENTRY_ACTION_ON_CLASSES = "text-accent epaper:text-body";

export function openOriginal(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}

/**
 * An action's tooltip: what it does, plus its keyboard shortcut while shortcuts
 * are on (`useKeyboardShortcutsContext().enabled`).
 */
export function entryActionTitle(
  action: string,
  shortcut?: { hotkey: string; enabled: boolean }
): string {
  return shortcut?.enabled
    ? `${action} (${formatHotkey(hotkeyAlternatives(shortcut.hotkey)[0])})`
    : action;
}
