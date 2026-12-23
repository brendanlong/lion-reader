/**
 * URL manipulation utilities.
 */

/**
 * Normalizes a URL by stripping the fragment (hash) portion.
 *
 * Fragments identify a location within a page (e.g., #section-2) but
 * don't affect which resource is fetched. Two URLs that differ only
 * by fragment point to the same article.
 *
 * @example
 * normalizeUrl("https://example.com/article#section-2")
 * // => "https://example.com/article"
 *
 * normalizeUrl("https://example.com/page?q=test#top")
 * // => "https://example.com/page?q=test"
 */
export function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    // If URL is invalid, return as-is (validation will catch it later)
    return url;
  }
}

/**
 * Percent-decode a URL component, returning it unchanged when it contains a
 * malformed escape rather than throwing.
 *
 * `decodeURIComponent` throws `URIError` on input like `%` or `%E0%A4%A`, and
 * `new URL()` accepts both — so any code that decodes a path segment from a
 * user-supplied URL crashes on input the validation layer happily let through.
 * Use this anywhere a URL's own bytes are decoded.
 */
export function safeDecodeURIComponent(component: string): string {
  try {
    return decodeURIComponent(component);
  } catch {
    return component;
  }
}

/** A scheme (`mailto:`, `https:`); a colon followed by a digit is a port instead. */
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:(?!\d)/i;

/**
 * What someone typed as a web address, with `https://` added when it has no
 * scheme (`example.com/blog`, `localhost:8080`, `//example.com`). Input with
 * another scheme, or a bare path, is left alone for validation to reject.
 */
export function withDefaultHttpsScheme(input: string): string {
  const trimmed = input.trim();
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (trimmed === "" || trimmed.startsWith("/") || SCHEME_PREFIX.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}
