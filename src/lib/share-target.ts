/**
 * The PWA share target: the manifest declares it, the service worker handles
 * its POST, `/api/share` handles it when the worker doesn't, and `/save` shows
 * what came of it.
 */

export const SHARE_TARGET_ACTION = "/api/share";

/** The share's form fields. */
export const SHARE_TARGET_FIELDS = {
  title: "title",
  text: "text",
  url: "url",
  file: "file",
} as const;

/** Why a share didn't reach `/save` (its `error` parameter), and what `/save` says. */
export const SHARE_ERROR_MESSAGES = {
  no_url: "No URL was found in the shared content.",
  no_url_or_file: "No URL or file was found in the shared content.",
  share_failed: "Failed to process the shared content.",
  file_missing: "The shared file didn't reach Lion Reader. Try sharing it again.",
} as const;

export type ShareError = keyof typeof SHARE_ERROR_MESSAGES;

/**
 * The URL a share without a file carries: its `url`, or else the first URL in
 * its `text` (browsers often share a page as text).
 */
export function readSharedUrl(formData: FormData): { url: string } | { error: ShareError } {
  const url = formData.get(SHARE_TARGET_FIELDS.url)?.toString();
  if (url) return { url };
  const text = formData.get(SHARE_TARGET_FIELDS.text)?.toString();
  if (!text) return { error: "no_url_or_file" };
  const match = text.match(/https?:\/\/[^\s]+/);
  if (match) return { url: match[0] };
  return text.startsWith("http") ? { url: text } : { error: "no_url" };
}

/** `/save` with a share's outcome, as a URL to redirect to. */
export function saveUrlForShare(
  base: string,
  outcome: { url: string } | { file: true } | { error: ShareError }
): string {
  const url = new URL("/save", base);
  if ("error" in outcome) {
    url.searchParams.set("error", outcome.error);
  } else if ("file" in outcome) {
    url.searchParams.set("type", "file");
  } else {
    url.searchParams.set("url", outcome.url);
  }
  return url.toString();
}
