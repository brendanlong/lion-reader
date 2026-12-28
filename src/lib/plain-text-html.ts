/**
 * Turning plain text into HTML, on the server and in the client.
 *
 * For extracting plain text from HTML, use `stripHtml` from
 * `@/server/html/strip-html` (streaming SAX parse).
 */

/**
 * Escapes HTML special characters for safe embedding in HTML.
 *
 * Replaces:
 * - & → &amp;
 * - < → &lt;
 * - > → &gt;
 * - " → &quot;
 * - ' → &#039;
 *
 * @param text - The text to escape
 * @returns The escaped text safe for HTML embedding
 */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

/**
 * Escapes plain text and wraps bare http(s) URLs in <a> tags. URLs are found
 * in the raw text, so a URL ends at `<`, `>` or `"` (as in the plain-text
 * link convention `<https://example.com>`), not inside one of their escapes.
 */
function linkifyAndEscape(text: string): string {
  let html = "";
  let last = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    // Trailing sentence punctuation is almost never part of the URL; a
    // trailing `)` only is when the URL itself contains `(`.
    let url = match[0].replace(/[.,!?]+$/, "");
    if (url.endsWith(")") && !url.includes("(")) {
      url = url.slice(0, -1);
    }
    const escapedUrl = escapeHtml(url);
    html += `${escapeHtml(text.slice(last, match.index))}<a href="${escapedUrl}">${escapedUrl}</a>`;
    last = match.index + url.length;
  }
  return html + escapeHtml(text.slice(last));
}

/**
 * Renders a plain-text body as HTML: escapes it, turns blank-line-separated
 * blocks into paragraphs (single newlines into `<br>`), and links bare http(s)
 * URLs.
 *
 * Shared by every source whose upstream hands us prose as plain text rather
 * than HTML, so all of them render identically. Accepts CRLF line endings
 * (MIME text bodies use them). Returns "" for blank input.
 */
export function plainTextToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .map((block) => linkifyAndEscape(block.trim()).replace(/\n/g, "<br>"))
    .filter((block) => block.length > 0)
    .map((block) => `<p>${block}</p>`)
    .join("");
}
