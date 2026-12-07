/**
 * The open entry's full content: its subscription's setting, the toggle, and
 * fetching it (on demand, and once on open when the setting is on). The
 * setting is read from the stored subscription, which updates and events
 * keep current, and from the entry's copy when the store doesn't hold it.
 */

"use client";

import { useCallback, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc/client";
import { applySubscriptionUpdate } from "@/lib/cache/operations";
import { showsFullContent } from "@/lib/entry-content";
import { useLocalSubscription } from "@/lib/hooks/useLocalSubscriptions";

interface FullContentEntry {
  fetchFullContent: boolean;
  fullContentCleaned?: string | null;
  fullContentFetchedAt?: Date | null;
  fullContentError?: string | null;
}

interface FullContent {
  fetchFullContent: boolean;
  isShowingFullContent: boolean;
  isFetching: boolean;
  /** Full content is to show but hasn't been fetched yet: what shows is about to change. */
  isAwaiting: boolean;
  /** Undefined when the entry has no subscription with the setting. */
  toggle: (() => void) | undefined;
  /** Fetches the full content again, after a fetch failed. */
  retry: () => void;
}

/**
 * @param subscriptionId - The subscription whose setting the toggle changes,
 *   or null when there is none (a saved article)
 */
export function useFullContent(
  entryId: string,
  entry: FullContentEntry | undefined,
  subscriptionId: string | null | undefined
): FullContent {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const subscription = useLocalSubscription(subscriptionId ?? undefined);
  const fetchFullContent = subscription?.fetchFullContent ?? entry?.fetchFullContent ?? false;

  const updateSubscriptionMutation = trpc.subscriptions.update.useMutation({
    onSuccess: (row) => applySubscriptionUpdate(utils, queryClient, row),
    onError: (error) => {
      toast.error("Failed to update subscription setting", {
        description: error.message,
      });
    },
  });

  const fetchMutation = trpc.entries.fetchFullContent.useMutation({
    onSuccess: (result) => {
      // The updated entry carries fullContentFetchedAt/fullContentError.
      if (result.entry) {
        utils.entries.get.setData({ id: entryId }, (oldData) => {
          if (!oldData) return oldData;
          return { entry: { ...oldData.entry, ...result.entry } };
        });
      } else {
        utils.entries.get.invalidate({ id: entryId });
      }

      if (!result.success && result.error) {
        toast.error("Failed to fetch full content", {
          description: result.error,
        });
      }
    },
    onError: (error) => {
      toast.error("Failed to fetch full content", {
        description: error.message,
      });
    },
  });

  // Fetched unless a fetch already succeeded; a previous error is retried.
  const needsFetch = !!entry && (!entry.fullContentFetchedAt || !!entry.fullContentError);

  const toggle = useCallback(() => {
    if (!subscriptionId) return;
    const newValue = !fetchFullContent;
    updateSubscriptionMutation.mutate({ id: subscriptionId, fetchFullContent: newValue });
    if (newValue && needsFetch) fetchMutation.mutate({ id: entryId });
  }, [
    subscriptionId,
    fetchFullContent,
    needsFetch,
    entryId,
    updateSubscriptionMutation,
    fetchMutation,
  ]);

  const retry = useCallback(() => fetchMutation.mutate({ id: entryId }), [fetchMutation, entryId]);

  const hasAutoFetched = useRef(false);
  useEffect(() => {
    if (hasAutoFetched.current || !fetchFullContent || !needsFetch) return;
    if (fetchMutation.isPending) return;
    hasAutoFetched.current = true;
    fetchMutation.mutate({ id: entryId });
  }, [fetchFullContent, needsFetch, entryId, fetchMutation]);

  return {
    fetchFullContent,
    isShowingFullContent: !!entry && showsFullContent({ ...entry, fetchFullContent }),
    isFetching: fetchMutation.isPending,
    isAwaiting:
      fetchFullContent && needsFetch && !fetchMutation.isSuccess && !fetchMutation.isError,
    toggle: subscriptionId ? toggle : undefined,
    retry,
  };
}
