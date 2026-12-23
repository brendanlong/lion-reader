/**
 * Turning a URL a user gave us into the feeds it means: a plugin's page→feed
 * mapping, then the URL itself, the feeds its HTML advertises, or feeds at the
 * site's common feed paths. Preview, discovery and every subscribe-by-URL path
 * resolve through here, so they agree on which feed a URL is.
 */

import { logger } from "@/lib/logger";
import { errors, getAppErrorCode } from "@/server/errors";
import { fetchUrl, HttpFetchError, isHtmlContent, type FetchUrlResult } from "@/server/http/fetch";
import { detectFeedType, parseFeedAsync } from "@/server/feed/parser";
import { discoverFeeds, getCommonFeedUrls, type DiscoveredFeed } from "@/server/feed/discovery";
import type { ParsedFeed } from "@/server/feed/types";
import { getFeedPlugin } from "@/server/plugins";

/**
 * Transforms a page URL into the corresponding feed URL using the matching
 * plugin's `feed.transformToFeedUrl` capability (e.g. a LessWrong front page,
 * user profile, post, or shortform page). Returns null when no plugin handles
 * the URL or it can't be transformed.
 */
async function transformPageUrlToFeed(url: string): Promise<string | null> {
  const transform = getFeedPlugin(url)?.capabilities.feed.transformToFeedUrl;
  if (!transform) return null;

  try {
    const feedUrl = await transform(new URL(url));
    return feedUrl?.href ?? null;
  } catch (error) {
    // Don't fall through to fetching the page itself: that's a second request
    // to the site that just throttled us
    if (error instanceof HttpFetchError && error.isRateLimited()) {
      throw errors.upstreamRateLimited(url);
    }
    logger.warn("Failed to transform page URL to feed URL", {
      url,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * A common feed path is a guess, so each probe gets less patience than the URL
 * the user gave.
 */
const PROBE_TIMEOUT_MS = 5000;

const MAX_CONCURRENT_PROBES = 5;

/** The feed a URL resolved to: its final URL (after redirects) and contents. */
export interface ResolvedFeed {
  url: string;
  parsedFeed: ParsedFeed;
}

/** What a URL led to: a feed (already fetched), or a page and the feeds found from it. */
type FeedsAtUrl =
  | { kind: "feed"; feed: ResolvedFeed; type: DiscoveredFeed["type"] }
  | { kind: "page"; feeds: DiscoveredFeed[] };

async function parseFetchedFeed(fetched: FetchUrlResult): Promise<ParsedFeed> {
  try {
    return await parseFeedAsync(fetched.text);
  } catch (error) {
    logger.info("URL isn't a parseable feed", {
      url: fetched.finalUrl,
      error: error instanceof Error ? error.message : String(error),
    });
    throw errors.parseError();
  }
}

/**
 * The feed at a common path, or null if there isn't one. A 429 is rethrown so
 * the remaining probes stop.
 */
async function probeFeedUrl(url: string): Promise<DiscoveredFeed | null> {
  try {
    const fetched = await fetchUrl(url, PROBE_TIMEOUT_MS);
    if (isHtmlContent(fetched.contentType, fetched.text)) return null;
    const parsedFeed = await parseFeedAsync(fetched.text);
    return {
      url: fetched.finalUrl,
      type: detectFeedType(fetched.text),
      title: parsedFeed.title || undefined,
    };
  } catch (error) {
    if (getAppErrorCode(error) === "UPSTREAM_RATE_LIMITED") throw error;
    return null;
  }
}

/** Feeds at the site's common feed paths, stopping at the first batch that finds any. */
async function probeCommonFeedPaths(pageUrl: string): Promise<DiscoveredFeed[]> {
  const urls = getCommonFeedUrls(pageUrl);
  for (let i = 0; i < urls.length; i += MAX_CONCURRENT_PROBES) {
    const batch = await Promise.all(urls.slice(i, i + MAX_CONCURRENT_PROBES).map(probeFeedUrl));
    const found = batch.filter((feed): feed is DiscoveredFeed => feed !== null);
    // Paths like /feed and /feed/ can redirect to the same feed.
    if (found.length > 0) return [...new Map(found.map((feed) => [feed.url, feed])).values()];
  }
  return [];
}

/**
 * Fetches a user-supplied URL once and works out which feeds it means.
 *
 * @throws parseError if the URL is neither a feed nor HTML, upstreamRateLimited
 *   if the site throttles us, or the fetch's own errors
 */
async function findFeedsAtUrl(inputUrl: string): Promise<FeedsAtUrl> {
  const requestUrl = (await transformPageUrlToFeed(inputUrl)) ?? inputUrl;
  const fetched = await fetchUrl(requestUrl);

  if (!isHtmlContent(fetched.contentType, fetched.text)) {
    const parsedFeed = await parseFetchedFeed(fetched);
    return {
      kind: "feed",
      feed: { url: fetched.finalUrl, parsedFeed },
      type: detectFeedType(fetched.text),
    };
  }

  // Relative hrefs and common paths resolve against the URL the HTML came
  // from: a redirect can change host and path.
  const linked = discoverFeeds(fetched.text, fetched.finalUrl);
  return {
    kind: "page",
    feeds: linked.length > 0 ? linked : await probeCommonFeedPaths(fetched.finalUrl),
  };
}

/**
 * Every feed a user-supplied URL could mean, in order of preference: the URL
 * itself if it's a feed, else the feeds its page advertises or the site has
 * at a common path.
 */
export async function discoverFeedsAtUrl(inputUrl: string): Promise<DiscoveredFeed[]> {
  const found = await findFeedsAtUrl(inputUrl);
  if (found.kind === "page") return found.feeds;
  return [
    {
      url: found.feed.url,
      type: found.type,
      title: found.feed.parsedFeed.title || undefined,
    },
  ];
}

/**
 * Fetches the feed a user-supplied URL means: the first of `discoverFeedsAtUrl`.
 *
 * @throws validation if no feed is found, parseError if the content isn't a
 *   feed, upstreamRateLimited, or the fetch's own errors
 */
export async function resolveFeedAtUrl(inputUrl: string): Promise<ResolvedFeed> {
  const found = await findFeedsAtUrl(inputUrl);
  if (found.kind === "feed") return found.feed;

  const [first] = found.feeds;
  if (!first) {
    throw errors.validation("No feeds found at this URL");
  }
  const fetched = await fetchUrl(first.url);
  return { url: fetched.finalUrl, parsedFeed: await parseFetchedFeed(fetched) };
}
