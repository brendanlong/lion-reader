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

/** A feed found from a URL, with its contents when finding it meant fetching it. */
interface FoundFeed extends DiscoveredFeed {
  fetched?: ResolvedFeed;
}

function foundFeed(fetched: FetchUrlResult, parsedFeed: ParsedFeed): FoundFeed {
  return {
    url: fetched.finalUrl,
    type: detectFeedType(fetched.text),
    title: parsedFeed.title || undefined,
    fetched: { url: fetched.finalUrl, parsedFeed },
  };
}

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
 * The feed in a fetched body, or null. The body decides, not the Content-Type:
 * some servers label their feed `text/html`.
 */
async function parseIfFeed(fetched: FetchUrlResult): Promise<ParsedFeed | null> {
  if (detectFeedType(fetched.text) === "unknown") return null;
  try {
    return await parseFeedAsync(fetched.text);
  } catch {
    return null;
  }
}

/**
 * The feed at a common path, or null if there isn't one. A 429 is rethrown so
 * no further probes start.
 */
async function probeFeedUrl(url: string): Promise<FoundFeed | null> {
  try {
    const fetched = await fetchUrl(url, PROBE_TIMEOUT_MS);
    const parsedFeed = await parseIfFeed(fetched);
    return parsedFeed ? foundFeed(fetched, parsedFeed) : null;
  } catch (error) {
    if (getAppErrorCode(error) === "UPSTREAM_RATE_LIMITED") throw error;
    return null;
  }
}

/**
 * Feeds at the site's common feed paths, stopping at the first batch that finds
 * any. A 429 fails the whole search, even if a probe in its batch found a feed.
 */
async function probeCommonFeedPaths(pageUrl: string): Promise<FoundFeed[]> {
  const urls = getCommonFeedUrls(pageUrl);
  for (let i = 0; i < urls.length; i += MAX_CONCURRENT_PROBES) {
    const batch = await Promise.all(urls.slice(i, i + MAX_CONCURRENT_PROBES).map(probeFeedUrl));
    const found = batch.filter((feed): feed is FoundFeed => feed !== null);
    // Several paths (/feed, /rss) can redirect to the same feed.
    if (found.length > 0) return [...new Map(found.map((feed) => [feed.url, feed])).values()];
  }
  return [];
}

/**
 * Fetches a user-supplied URL once and finds the feeds it means, in order of
 * preference: the URL itself if it's a feed, else the feeds its page
 * advertises or the site has at a common path.
 *
 * @throws parseError if the URL is neither a feed nor HTML, upstreamRateLimited
 *   if the site throttles us, or the fetch's own errors
 */
async function findFeedsAtUrl(inputUrl: string): Promise<FoundFeed[]> {
  const requestUrl = (await transformPageUrlToFeed(inputUrl)) ?? inputUrl;
  const fetched = await fetchUrl(requestUrl);

  if (!isHtmlContent(fetched.contentType, fetched.text)) {
    return [foundFeed(fetched, await parseFetchedFeed(fetched))];
  }

  // Relative hrefs and common paths resolve against the URL the HTML came
  // from: a redirect can change host and path.
  const linked = discoverFeeds(fetched.text, fetched.finalUrl);
  if (linked.length > 0) return linked;

  const servedAsHtml = await parseIfFeed(fetched);
  if (servedAsHtml) return [foundFeed(fetched, servedAsHtml)];

  return probeCommonFeedPaths(fetched.finalUrl);
}

/** Every feed a user-supplied URL could mean (`findFeedsAtUrl`). */
export async function discoverFeedsAtUrl(inputUrl: string): Promise<DiscoveredFeed[]> {
  const feeds = await findFeedsAtUrl(inputUrl);
  return feeds.map(({ url, type, title }) => ({ url, type, title }));
}

/**
 * Fetches the feed a user-supplied URL means: the first of `findFeedsAtUrl`.
 *
 * @throws validation if no feed is found, parseError if the content isn't a
 *   feed, upstreamRateLimited, or the fetch's own errors
 */
export async function resolveFeedAtUrl(inputUrl: string): Promise<ResolvedFeed> {
  const [first] = await findFeedsAtUrl(inputUrl);
  if (!first) {
    throw errors.validation("No feeds found at this URL");
  }
  if (first.fetched) return first.fetched;
  const fetched = await fetchUrl(first.url);
  return { url: fetched.finalUrl, parsedFeed: await parseFetchedFeed(fetched) };
}
