/**
 * Server-side HTML sanitization for entry content.
 *
 * Entry bodies come from untrusted feeds and are rendered in the browser via
 * `dangerouslySetInnerHTML`, so they must be sanitized before they reach the
 * client. The sanitizer itself is a native Rust module
 * (`@lion-reader/sanitizer`, see `native/sanitizer/` and
 * `src/server/html/CLAUDE.md`): one streaming allow-list pass over HTML, SVG
 * and MathML that writes every kept token itself, converting MathJax CHTML to
 * MathML on the way through. This module is a thin wrapper that keeps the
 * nullable-content signature and logs the native module's non-fatal warnings
 * (e.g. the MathJax layout-drift canary).
 *
 * The client renders trusted HTML and ships no sanitizer — do not
 * reintroduce one.
 */

import { createHash } from "node:crypto";

import {
  sanitizeEntryHtml as nativeSanitizeEntryHtml,
  sanitizeEntryHtmlAsync as nativeSanitizeEntryHtmlAsync,
} from "@lion-reader/sanitizer";

import { logger } from "@/lib/logger";
import { startSanitizeTimer } from "@/server/metrics/metrics";
import { NATIVE_INLINE_MAX_CHARS } from "@/server/native-inline";

function logWarnings(warnings: string[]): void {
  for (const warning of warnings) {
    logger.warn("Sanitizer warning", { warning });
  }
}

/**
 * Handles a *fatal* sanitizer failure — the native module threw instead of
 * returning output.
 *
 * The native pass never refuses markup; it throws only for a body over its
 * `MAX_INPUT_BYTES` or on a caught panic, and a throw carries **no** partial
 * or unsanitized HTML — there is nothing to serve but nothing. This wrapper
 * therefore turns the throw into the same `null` it already returns for empty
 * input, which every caller treats as "this entry has no body" (either a nullable content
 * column rendered as the empty state, or `?? ""`). Without it, one such entry
 * is a permanent HTTP 500 for `entries.get` and takes a whole ~100-entry Google
 * Reader `stream-contents` batch down with it.
 *
 * The log line carries a SHA-256 of the input rather than the input itself:
 * entry bodies are untrusted and can be private (saved articles), and the hash
 * is enough to find the row, since the raw content is what we store —
 * `encode(sha256(content_original::bytea), 'hex')` matches it.
 */
function sanitizeFailedClosed(html: string, error: unknown): null {
  logger.error("Sanitizer failed; serving empty content", {
    error: error instanceof Error ? error.message : String(error),
    htmlLength: html.length,
    htmlSha256: createHash("sha256").update(html, "utf8").digest("hex"),
  });
  return null;
}

/**
 * Sanitizes untrusted entry HTML for safe rendering in the browser.
 *
 * Returns `null` for `null`/empty input so callers can pass through nullable
 * content fields unchanged, and — see {@link sanitizeFailedClosed} — for a
 * fatal sanitizer failure, so one unsanitizable body can't 500 the request
 * that reads it. Synchronous — fine off the request path
 * (background jobs) and for small bodies; app-server request paths should
 * prefer {@link sanitizeEntryHtmlAsync} for large bodies.
 */
export function sanitizeEntryHtml(html: string | null | undefined): string | null {
  if (!html) return null;
  const stopTimer = startSanitizeTimer();
  try {
    const result = nativeSanitizeEntryHtml(html);
    logWarnings(result.warnings);
    return result.html;
  } catch (error) {
    return sanitizeFailedClosed(html, error);
  } finally {
    stopTimer();
  }
}

/**
 * Async form of {@link sanitizeEntryHtml}: the native pipeline runs on the
 * libuv thread pool for bodies above the inline threshold, so a large body
 * never blocks the event loop that serves UI requests; small bodies run
 * synchronously, which is cheaper than scheduling a task.
 *
 * Intended for app-server request paths (saved articles, on-demand
 * full-content fetch, read-path re-sanitize). Background jobs (feed
 * fetching, email ingest) deliberately use the synchronous
 * {@link sanitizeEntryHtml} — they already run off the request path, so the
 * async hop would be pure overhead.
 */
export async function sanitizeEntryHtmlAsync(
  html: string | null | undefined
): Promise<string | null> {
  if (!html) return null;
  // Small bodies run through the sync path, which records its own timing.
  if (html.length <= NATIVE_INLINE_MAX_CHARS) {
    return sanitizeEntryHtml(html);
  }
  const stopTimer = startSanitizeTimer();
  try {
    const result = await nativeSanitizeEntryHtmlAsync(html);
    logWarnings(result.warnings);
    return result.html;
  } catch (error) {
    return sanitizeFailedClosed(html, error);
  } finally {
    stopTimer();
  }
}
