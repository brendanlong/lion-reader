/**
 * Feeds Router
 *
 * Handles feed discovery and preview.
 * Provides endpoints for fetching and parsing feeds without saving them.
 */

import { z } from "zod";

import {
  createTRPCRouter,
  expensiveConfirmedProtectedProcedure,
  expensiveScopedProtectedProcedure,
} from "../trpc";
import { OAUTH_SCOPES } from "@/server/oauth/utils";
import { feedUrlSchema } from "../validation";
import { stripHtml } from "@/server/html/strip-html";
import { type ParsedEntry } from "@/server/feed/types";
import { pluginRegistry, getFeedHooks, type FeedHooks } from "@/server/plugins";
import { discoverFeedsAtUrl, resolveFeedAtUrl } from "@/server/services/feed-resolution";

// ============================================================================
// Constants
// ============================================================================

/**
 * Maximum number of sample entries to return in preview.
 */
const MAX_SAMPLE_ENTRIES = 5;

// ============================================================================
// Output Schemas
// ============================================================================

/**
 * Sample entry schema for preview.
 */
const sampleEntrySchema = z.object({
  guid: z.string().nullable(),
  link: z.string().nullable(),
  title: z.string().nullable(),
  author: z.string().nullable(),
  summary: z.string().nullable(),
  pubDate: z.date().nullable(),
});

/**
 * Feed preview output schema.
 */
const feedPreviewSchema = z.object({
  url: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  siteUrl: z.string().nullable(),
  iconUrl: z.string().nullable(),
  sampleEntries: z.array(sampleEntrySchema),
});

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Truncates text to a maximum length, adding ellipsis if needed.
 * Uses SAX parsing to strip HTML tags.
 *
 * @param text - The text to truncate (may contain HTML)
 * @param maxLength - Maximum length
 * @returns Truncated plain text
 */
function truncateText(text: string | undefined, maxLength: number): string | null {
  if (!text) {
    return null;
  }

  const stripped = stripHtml(text, maxLength);

  if (stripped.length <= maxLength) {
    return stripped;
  }

  return stripped.substring(0, maxLength - 3) + "...";
}

/**
 * Transforms a ParsedEntry to a sample entry for the preview response.
 *
 * Applies feed-specific cleaning (e.g., stripping LessWrong's "Published on..." prefix)
 * before generating the summary.
 *
 * @param entry - The parsed entry
 * @param feedHooks - The feed's plugin hooks (for feed-specific cleaning)
 * @returns A sample entry object
 */
function toSampleEntry(
  entry: ParsedEntry,
  feedHooks: FeedHooks
): z.infer<typeof sampleEntrySchema> {
  // Get the content to use for summary. mediaDescription is the fallback for
  // feeds that provide neither (YouTube); it's plain text, which truncateText
  // handles the same way.
  let content = entry.summary ?? entry.content ?? entry.mediaDescription;

  // Apply feed-specific cleaning via the matching plugin (if any)
  if (content) {
    content = feedHooks.cleanEntryContent(content);
  }

  return {
    guid: entry.guid ?? null,
    link: entry.link ?? null,
    title: entry.title ?? null,
    author: entry.author ?? null,
    summary: truncateText(content, 300),
    pubDate: entry.pubDate ?? null,
  };
}

/**
 * Output schema for discovered feed.
 */
const discoveredFeedSchema = z.object({
  url: z.string(),
  type: z.enum(["rss", "atom", "json", "unknown"]),
  title: z.string().optional(),
});

// ============================================================================
// Router
// ============================================================================

export const feedsRouter = createTRPCRouter({
  /**
   * Preview the feed a URL resolves to (`resolveFeedAtUrl`, as subscribing
   * does) without saving anything.
   *
   * Requires a confirmed account: it triggers outbound fetches, so anonymous
   * access would be a free scanning/amplification primitive. Also uses the
   * strict "expensive" rate limit. Open to the native app's token (it previews
   * a shared link that turned out to be a feed before subscribing).
   *
   * @param url - The feed URL (or HTML page with feed discovery)
   * @returns Feed preview with title, description, and sample entries
   */
  preview: expensiveScopedProtectedProcedure(OAUTH_SCOPES.READER_FULL_ACCESS)
    .meta({
      openapi: {
        method: "GET",
        path: "/feeds/preview",
        tags: ["Feeds"],
        summary: "Preview a feed without subscribing",
      },
    })
    .input(
      z.object({
        url: feedUrlSchema,
      })
    )
    .output(
      z.object({
        feed: feedPreviewSchema,
      })
    )
    .query(async ({ input }) => {
      const { url: finalFeedUrl, parsedFeed } = await resolveFeedAtUrl(input.url);

      // Sort entries by publication date (newest first) before taking sample
      // Entries without dates are placed last
      const sortedItems = [...parsedFeed.items].sort((a, b) => {
        if (!a.pubDate && !b.pubDate) return 0;
        if (!a.pubDate) return 1;
        if (!b.pubDate) return -1;
        return b.pubDate.getTime() - a.pubDate.getTime();
      });

      const feedHooks = getFeedHooks(finalFeedUrl);
      const sampleEntries = sortedItems
        .slice(0, MAX_SAMPLE_ENTRIES)
        .map((entry) => toSampleEntry(entry, feedHooks));

      return {
        feed: {
          url: finalFeedUrl,
          // Null only for a URL without a hostname, which we couldn't have fetched.
          title: feedHooks.resolveFeedTitle(parsedFeed) ?? "Untitled Feed",
          description: parsedFeed.description ?? null,
          siteUrl: parsedFeed.siteUrl ?? null,
          iconUrl: parsedFeed.iconUrl ?? null,
          sampleEntries,
        },
      };
    }),

  /**
   * Every feed a URL could mean (`discoverFeedsAtUrl`; preview and subscribe
   * take the first).
   *
   * Session-only, confirmed, and on the strict "expensive" rate limit: it fans
   * out several outbound fetches, so it's a stronger scanning/amplification
   * primitive than `preview`, and no token client needs it.
   */
  discover: expensiveConfirmedProtectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/feeds/discover",
        tags: ["Feeds"],
        summary: "Discover feeds from a URL",
      },
    })
    .input(
      z.object({
        url: feedUrlSchema,
      })
    )
    .output(
      z.object({
        feeds: z.array(discoveredFeedSchema),
        feedBuilderUrl: z.string().nullish(),
      })
    )
    .query(async ({ input }) => {
      const hostname = new URL(input.url).hostname;
      return {
        feeds: await discoverFeedsAtUrl(input.url),
        feedBuilderUrl: pluginRegistry.findByHostname(hostname)?.feedBuilderUrl ?? null,
      };
    }),
});
