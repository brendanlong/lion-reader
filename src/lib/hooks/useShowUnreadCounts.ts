"use client";

import { createStoredBoolean } from "@/lib/stored-preference";

/**
 * Whether the sidebar shows unread counts next to its lists (default: true),
 * persisted to localStorage. Hiding them hides only the numbers: the sidebar's
 * unread-only filter still needs the counts, so they're synced either way.
 */
const store = createStoredBoolean("lion-reader:show-unread-counts", true);

export function useShowUnreadCounts(): boolean {
  return store.useValue();
}

export function setShowUnreadCounts(show: boolean): void {
  store.set(show);
}
