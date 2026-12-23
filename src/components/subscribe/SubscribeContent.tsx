/**
 * SubscribeContent Component
 *
 * Allows users to subscribe to new feeds.
 * Provides URL input with feed preview before confirming subscription.
 * If the URL is not a direct feed, automatically discovers feeds on the page.
 */

"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc/client";
import { handleSubscriptionCreated } from "@/lib/cache/operations";
import { clientPush } from "@/lib/navigation";
import { withDefaultHttpsScheme } from "@/lib/url";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import { ClientLink } from "@/components/ui/client-link";
import { FeedSiteLink } from "@/components/feeds/FeedSiteLink";
import { NewsletterAddressCard } from "@/components/subscribe/NewsletterAddressCard";
import {
  CheckCircleIcon,
  SpinnerIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
} from "@/components/ui/icons";

// ============================================================================
// Types
// ============================================================================

interface DiscoveredFeed {
  url: string;
  type: "rss" | "atom" | "json" | "unknown";
  title?: string;
}

type Step = "input" | "discovery" | "preview";

const FEED_TYPE_LABELS: Record<DiscoveredFeed["type"], string> = {
  rss: "RSS",
  atom: "Atom",
  json: "JSON Feed",
  unknown: "Feed",
};

// ============================================================================
// Component
// ============================================================================

export function SubscribeContent() {
  const queryClient = useQueryClient();
  // A shared URL (e.g. from the PWA share target, which routes feeds here as
  // /subscribe?url=...) pre-fills the field. useSearchParams is consistent
  // across SSR and hydration, so initializing state from it avoids a mismatch.
  const searchParams = useSearchParams();
  const sharedUrl = searchParams.get("url");
  const [url, setUrl] = useState(sharedUrl ?? "");
  const [urlError, setUrlError] = useState<string | undefined>();
  const [step, setStep] = useState<Step>("input");
  const [discoveredFeeds, setDiscoveredFeeds] = useState<DiscoveredFeed[]>([]);
  const [selectedFeedUrl, setSelectedFeedUrl] = useState<string | null>(null);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [feedBuilderUrl, setFeedBuilderUrl] = useState<string | null>(null);
  // Preview of a *discovered* feed runs outside `previewQuery` (see
  // handleSelectFeed), so it needs its own pending/error state.
  const [isPreviewingSelection, setIsPreviewingSelection] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);

  const utils = trpc.useUtils();

  // Preview query - only runs when we explicitly call refetch
  const previewQuery = trpc.feeds.preview.useQuery(
    { url: selectedFeedUrl || url },
    {
      enabled: false,
      retry: false,
    }
  );

  // Discovery query - only runs when we explicitly call refetch
  const discoverQuery = trpc.feeds.discover.useQuery(
    { url },
    {
      enabled: false,
      retry: false,
    }
  );

  // At the plan's subscription limit, say so up front rather than after a
  // preview. Read fresh: subscribing and unsubscribing happen elsewhere.
  const planQuery = trpc.users["me.plan"].useQuery(undefined, { refetchOnMount: "always" });
  const plan = planQuery.data;
  const subscriptionLimit = plan?.limits.maxSubscriptions ?? null;
  const atSubscriptionLimit =
    plan !== undefined &&
    subscriptionLimit !== null &&
    plan.usage.subscriptions >= subscriptionLimit;

  // Subscribe mutation
  const subscribeMutation = trpc.subscriptions.create.useMutation({
    onSuccess: (data) => {
      // Use centralized cache operation for consistent behavior with SSE events.
      // data.counts carries the server-absolute counts for the affected lists.
      const { counts, ...subscription } = data;
      handleSubscriptionCreated(utils, queryClient, subscription, counts);
      clientPush("/all");
    },
    onError: (error) => {
      toast.error("Failed to subscribe to feed", { description: error.message });
    },
  });

  const validateUrl = (value: string): boolean => {
    if (!value.trim()) {
      setUrlError("URL is required");
      return false;
    }

    try {
      const parsedUrl = new URL(withDefaultHttpsScheme(value));
      if (!["http:", "https:"].includes(parsedUrl.protocol)) {
        setUrlError("URL must use http or https protocol");
        return false;
      }
    } catch {
      setUrlError("Please enter a valid URL");
      return false;
    }

    setUrlError(undefined);
    return true;
  };

  const resetDiscoveryState = useCallback(() => {
    setSelectedFeedUrl(null);
    setDiscoveredFeeds([]);
    setDiscoveryError(null);
    setFeedBuilderUrl(null);
    setSelectionError(null);
  }, []);

  /**
   * Checks if an error indicates we should try discovery
   */
  const shouldTryDiscovery = useCallback((error: { message: string }): boolean => {
    const message = error.message.toLowerCase();
    return (
      message.includes("no feeds found") ||
      message.includes("failed to parse feed") ||
      message.includes("invalid feed format")
    );
  }, []);

  const handlePreview = async () => {
    if (!validateUrl(url)) {
      return;
    }

    // Reset state
    resetDiscoveryState();

    // First, try to preview directly
    const result = await previewQuery.refetch();

    if (result.data) {
      // Direct preview succeeded
      setStep("preview");
      return;
    }

    // If preview failed, check if we should try discovery
    if (result.error && shouldTryDiscovery(result.error)) {
      // Try discovery
      const discoverResult = await discoverQuery.refetch();

      if (discoverResult.data && discoverResult.data.feeds.length > 0) {
        // Found feeds via discovery
        setDiscoveredFeeds(discoverResult.data.feeds);
        setFeedBuilderUrl(discoverResult.data.feedBuilderUrl ?? null);
        setStep("discovery");
        return;
      }

      // No feeds found anywhere
      setDiscoveryError(
        "We couldn't find any feeds at this URL. Please check the URL and try again, or enter a direct feed URL."
      );
    }
    // If preview failed for other reasons (network error, etc.), the error will be shown via previewQuery.error
  };

  // When the field was pre-filled from a shared URL, auto-run the preview once
  // so the user lands straight on the feed preview / discovery step. The ref
  // guard keeps this from firing again as they edit the field afterwards.
  const autoPreviewedRef = useRef(false);
  // It waits for the plan, so a user at the limit sees that instead.
  const planSettled = !planQuery.isPending;
  useEffect(() => {
    if (
      !autoPreviewedRef.current &&
      sharedUrl &&
      step === "input" &&
      planSettled &&
      !atSubscriptionLimit
    ) {
      autoPreviewedRef.current = true;
      void handlePreview();
    }
    // handlePreview is intentionally excluded — this runs once, guarded by the ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharedUrl, step, planSettled, atSubscriptionLimit]);

  const handleSelectFeed = async (feedUrl: string) => {
    setSelectedFeedUrl(feedUrl);
    setSelectionError(null);
    setIsPreviewingSelection(true);
    try {
      // Fetch by explicit input rather than previewQuery.refetch(): the query's
      // key only picks up the new `selectedFeedUrl` after the re-render this
      // setState schedules, so a refetch here would re-run the *previous* URL
      // and settle onto a key nothing is reading — leaving the first click on a
      // discovered feed a visible no-op. The result lands in the cache under
      // the key previewQuery adopts on that re-render, so it renders the
      // preview step without a second request.
      await utils.feeds.preview.fetch({ url: feedUrl }, { retry: false });
      setStep("preview");
    } catch (error) {
      setSelectionError(
        error instanceof Error ? error.message : "Failed to load a preview for this feed."
      );
    } finally {
      setIsPreviewingSelection(false);
    }
  };

  const handleSubscribe = () => {
    subscribeMutation.mutate({ url: previewQuery.data?.feed.url ?? selectedFeedUrl ?? url });
  };

  const handleBack = () => {
    if (step === "preview" && discoveredFeeds.length > 0) {
      // Go back to discovery if we came from there
      setStep("discovery");
      setSelectedFeedUrl(null);
    } else {
      // Go back to input
      setStep("input");
      resetDiscoveryState();
    }
  };

  const formatDate = (date: Date) =>
    new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" }).format(date);

  const isLoading = previewQuery.isFetching || discoverQuery.isFetching || isPreviewingSelection;

  return (
    <div className="mx-auto max-w-2xl px-4 py-4 sm:p-6">
      <h1 className="ui-text-xl sm:ui-text-2xl text-body mb-4 font-bold sm:mb-6">
        Subscribe to Feed
      </h1>

      {atSubscriptionLimit && (
        <Alert variant="warning" className="mb-4">
          You&apos;ve reached your plan&apos;s limit of {subscriptionLimit.toLocaleString()}{" "}
          subscriptions and collections. Unsubscribe from a feed or delete a collection to add
          another.
        </Alert>
      )}

      {step === "input" && (
        <Card>
          <p className="ui-text-sm text-muted mb-4">
            Enter the URL of an RSS or Atom feed, or a website that has a feed. We&apos;ll
            automatically discover the feed if possible.
          </p>

          {/* Show discovery error if no feeds were found */}
          {discoveryError && (
            <Alert variant="error" className="mb-4">
              {discoveryError}
            </Alert>
          )}

          {/* Show preview error only if it's not a "should try discovery" type error */}
          {previewQuery.error && !shouldTryDiscovery(previewQuery.error) && (
            <Alert variant="error" className="mb-4">
              {previewQuery.error.message}
            </Alert>
          )}

          {/* Show discover error if fetch itself failed */}
          {discoverQuery.error && (
            <Alert variant="error" className="mb-4">
              {discoverQuery.error.message}
            </Alert>
          )}

          <form
            onSubmit={(e) => {
              e.preventDefault();
              handlePreview();
            }}
            className="space-y-4"
          >
            <Input
              id="url"
              type="text"
              inputMode="url"
              autoCapitalize="none"
              spellCheck={false}
              label="Feed URL"
              placeholder="example.com"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                if (urlError) setUrlError(undefined);
                if (discoveryError) setDiscoveryError(null);
              }}
              error={urlError}
              autoComplete="url"
              disabled={isLoading || atSubscriptionLimit}
            />

            <Button
              type="submit"
              className="w-full"
              loading={isLoading}
              disabled={atSubscriptionLimit}
            >
              Preview Feed
            </Button>
          </form>

          {/* Coming from another reader? Point at the bulk path (issue #1397). */}
          <p className="ui-text-sm text-muted mt-4">
            Moving from another reader? Bring everything over at once with{" "}
            <ClientLink
              href="/settings/subscriptions#import-export"
              className="text-accent hover:text-accent-hover font-medium"
            >
              OPML import
            </ClientLink>
            .
          </p>
        </Card>
      )}

      {step === "input" && <NewsletterAddressCard />}

      {step === "discovery" && (
        <div className="space-y-4">
          {/* Discovery Results Card */}
          <Card>
            <div className="mb-4 flex items-center gap-2">
              <CheckCircleIcon className="text-success h-5 w-5" />
              <h2 className="ui-text-lg text-body font-semibold">
                We found {discoveredFeeds.length} feed{discoveredFeeds.length !== 1 ? "s" : ""} on
                this site
              </h2>
            </div>

            <p className="ui-text-sm text-muted mb-4">Select a feed to preview and subscribe:</p>

            {/* Show error if preview of selected feed failed */}
            {selectionError && (
              <Alert variant="error" className="mb-4">
                {selectionError}
              </Alert>
            )}

            {/* Feed selection list */}
            <div className="space-y-2">
              {discoveredFeeds.map((feed) => (
                <button
                  key={feed.url}
                  type="button"
                  onClick={() => handleSelectFeed(feed.url)}
                  disabled={isLoading}
                  className={`w-full rounded-lg border p-4 text-left transition-colors ${
                    selectedFeedUrl === feed.url
                      ? "border-control-selected bg-surface-selected"
                      : "border-edge-strong epaper:border-fill-muted bg-surface hover:bg-surface-muted hover:border-edge-emphasis"
                  } ${isLoading ? "cursor-not-allowed opacity-50" : ""}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="text-body font-medium">{feed.title || "Untitled Feed"}</p>
                        <span className="control-outline ui-text-xs text-body bg-fill-muted inline-flex items-center rounded-full px-2 py-0.5 font-medium">
                          {FEED_TYPE_LABELS[feed.type]}
                        </span>
                      </div>
                      <p className="ui-text-xs text-muted mt-1 truncate font-mono">{feed.url}</p>
                    </div>
                    {selectedFeedUrl === feed.url && isLoading ? (
                      <SpinnerIcon className="text-faint h-5 w-5" />
                    ) : (
                      <ChevronRightIcon className="text-faint h-5 w-5" />
                    )}
                  </div>
                </button>
              ))}
            </div>

            {/* Feed builder link from plugin */}
            {feedBuilderUrl && (
              <p className="ui-text-sm text-muted mt-4">
                Looking for a custom feed?{" "}
                <a
                  href={feedBuilderUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-body hover:text-body inline-flex items-center gap-1 underline"
                >
                  Build a custom feed URL
                  <ExternalLinkIcon className="h-3.5 w-3.5" />
                </a>
              </p>
            )}
          </Card>

          {/* Back button */}
          <div className="flex">
            <Button variant="secondary" onClick={handleBack} disabled={isLoading}>
              Back
            </Button>
          </div>
        </div>
      )}

      {step === "preview" && (
        <div className="space-y-4">
          {/* Feed Preview Card */}
          <Card>
            <div className="mb-4 flex items-start justify-between">
              <div>
                <h2 className="ui-text-xl text-body font-semibold">
                  {previewQuery.data?.feed.title ?? "Untitled Feed"}
                </h2>
                <FeedSiteLink siteUrl={previewQuery.data?.feed.siteUrl} className="mt-0.5" />
              </div>
            </div>

            {previewQuery.data?.feed.description && (
              <p className="ui-text-sm text-muted mb-4">{previewQuery.data.feed.description}</p>
            )}

            <p className="ui-text-xs text-muted">
              Feed URL: <span className="font-mono">{previewQuery.data?.feed.url}</span>
            </p>
          </Card>

          {/* Sample Entries */}
          {previewQuery.data?.feed.sampleEntries &&
            previewQuery.data.feed.sampleEntries.length > 0 && (
              <Card padding="none">
                <h3 className="ui-text-sm border-edge text-body border-b px-4 py-3 font-medium">
                  Recent Entries
                </h3>
                <ul className="divide-edge divide-y">
                  {previewQuery.data.feed.sampleEntries.map((entry, index) => (
                    <li key={entry.guid ?? index} className="px-4 py-3">
                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0 flex-1">
                          <p className="text-body font-medium">{entry.title ?? "Untitled"}</p>
                          {entry.summary && (
                            <p className="ui-text-sm text-muted mt-1 line-clamp-2">
                              {entry.summary}
                            </p>
                          )}
                        </div>
                        {entry.pubDate && (
                          <span className="ui-text-xs text-muted shrink-0">
                            {formatDate(entry.pubDate)}
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </Card>
            )}

          {/* Error from subscribe */}
          {subscribeMutation.error && (
            <Alert variant="error">{subscribeMutation.error.message}</Alert>
          )}

          {/* Actions */}
          <div className="flex gap-3">
            <Button variant="secondary" onClick={handleBack} disabled={subscribeMutation.isPending}>
              Back
            </Button>
            <Button
              className="flex-1"
              onClick={handleSubscribe}
              loading={subscribeMutation.isPending}
              disabled={atSubscriptionLimit}
            >
              Subscribe
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
