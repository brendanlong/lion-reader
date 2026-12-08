/**
 * Wallabag API Response Formatting
 *
 * Transforms Lion Reader data into the JSON format expected by Wallabag clients.
 *
 * Wallabag entries have numeric integer IDs. Every id a client sees is a
 * stored serial (issue #1117): entry ids are `entries.greader_item_id` (the
 * same global serial the Google Reader API uses for item ids, which callers
 * look up with `entryIdsToWallabagIds`), tag ids are the
 * collection subscription's `greader_stream_id` (tags are collections; see
 * src/server/wallabag/tags.ts), and the user id is `users.greader_user_id`.
 */

import { escapeHtml } from "@/lib/plain-text-html";
import { linkableUrl } from "@/server/http/linkable-url";
import type { EntryFull } from "@/server/services/entry-reads";
import type { EntryListItem } from "@/server/services/entries";
import type { SavedArticle } from "@/server/services/saved";

// ============================================================================
// Entry Formatting
// ============================================================================

export interface WallabagEntry {
  id: number;
  url: string | null;
  title: string | null;
  content: string | null;
  is_archived: 0 | 1;
  is_starred: 0 | 1;
  is_public: boolean;
  tags: WallabagTag[];
  created_at: string;
  updated_at: string;
  published_at: string | null;
  published_by: string[] | null;
  domain_name: string | null;
  reading_time: number;
  preview_picture: string | null;
  mimetype: string | null;
  language: string | null;
  uid: string;
  /** The Lion Reader UUID - used for reverse lookups */
  _lion_reader_id: string;
}

/**
 * Estimates reading time in minutes from HTML content.
 * Assumes ~200 words per minute reading speed.
 */
function estimateReadingTime(content: string | null): number {
  if (!content) return 0;
  // Strip HTML tags and count words. `[^<>]*`, not `[^>]*`: the sanitizer
  // passes a bare `<` in text through, and with `[^>]*` every one of them
  // scans to the end of the content — quadratic on `"a < b ".repeat(n)`.
  const text = content.replace(/<[^<>]*>/g, " ").trim();
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.round(wordCount / 200));
}

/**
 * Extracts domain from URL.
 */
function extractDomain(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Formats a date for Wallabag (ISO 8601).
 */
function formatDate(date: Date | null): string | null {
  if (!date) return null;
  return date.toISOString();
}

/**
 * The fields that vary between our entry shapes (full entry, list item, saved
 * article); everything else in a Wallabag entry is derived or constant.
 */
interface WallabagEntryInput {
  id: string;
  /** Wallabag integer id — the entry's stored serial (`entries.greader_item_id`). */
  wallabagId: number;
  url: string | null;
  title: string | null;
  content: string | null;
  read: boolean;
  starred: boolean;
  author: string | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  publishedAt: Date | null;
  previewPicture: string | null;
  tags: WallabagTag[];
}

/**
 * Builds a Wallabag entry from the varying fields, deriving the constant and
 * computed ones (archived/starred flags, domain, reading time). This is the
 * single place the Wallabag entry shape is assembled, so the three format*
 * helpers below can't drift.
 */
function buildWallabagEntry(input: WallabagEntryInput): WallabagEntry {
  const url = linkableUrl(input.url);
  return {
    id: input.wallabagId,
    url,
    title: input.title,
    content: input.content,
    is_archived: input.read ? 1 : 0,
    is_starred: input.starred ? 1 : 0,
    is_public: false,
    tags: input.tags,
    created_at: formatDate(input.createdAt)!,
    updated_at: formatDate(input.updatedAt)!,
    published_at: formatDate(input.publishedAt),
    published_by: input.author ? [input.author] : null,
    domain_name: extractDomain(url),
    reading_time: estimateReadingTime(input.content),
    preview_picture: linkableUrl(input.previewPicture),
    mimetype: "text/html",
    language: null,
    uid: input.id,
    _lion_reader_id: input.id,
  };
}

/**
 * Formats a full entry as a Wallabag entry.
 */
export function formatEntryFull(
  entry: EntryFull,
  wallabagId: number,
  tags: WallabagTag[]
): WallabagEntry {
  return buildWallabagEntry({
    id: entry.id,
    wallabagId,
    url: entry.url,
    title: entry.title,
    content:
      entry.fullContent ??
      entry.contentCleaned ??
      entry.contentOriginal ??
      textAsHtml(entry.summary),
    read: entry.read,
    starred: entry.starred,
    author: entry.author,
    createdAt: entry.fetchedAt,
    updatedAt: entry.updatedAt,
    publishedAt: entry.publishedAt,
    previewPicture: null,
    tags,
  });
}

/**
 * Formats a list entry as a Wallabag entry (no full content).
 */
export function formatEntryListItem(
  entry: EntryListItem,
  wallabagId: number,
  tags: WallabagTag[]
): WallabagEntry {
  return buildWallabagEntry({
    id: entry.id,
    wallabagId,
    url: entry.url,
    title: entry.title,
    content: textAsHtml(entry.summary),
    read: entry.read,
    starred: entry.starred,
    author: entry.author,
    createdAt: entry.fetchedAt,
    updatedAt: entry.updatedAt,
    publishedAt: entry.publishedAt,
    previewPicture: null,
    tags,
  });
}

/**
 * Formats a saved article as a Wallabag entry.
 */
export function formatSavedArticle(
  article: SavedArticle,
  wallabagId: number,
  tags: WallabagTag[]
): WallabagEntry {
  return buildWallabagEntry({
    id: article.id,
    wallabagId,
    url: article.url,
    title: article.title,
    content: article.contentCleaned ?? textAsHtml(article.excerpt),
    read: article.read,
    starred: article.starred,
    author: article.author,
    createdAt: article.savedAt,
    updatedAt: article.savedAt,
    publishedAt: null,
    previewPicture: article.imageUrl,
    tags,
  });
}

// ============================================================================
// Tag Formatting
// ============================================================================

export interface WallabagTag {
  id: number;
  label: string;
  slug: string;
}

export function formatTag(tag: { id: bigint; label: string }): WallabagTag {
  return {
    id: Number(tag.id),
    label: tag.label,
    slug: tag.label.toLowerCase().replace(/\s+/g, "-"),
  };
}

// ============================================================================
// Paginated Response
// ============================================================================

export interface WallabagPaginatedResponse {
  page: number;
  limit: number;
  pages: number;
  total: number;
  _embedded: {
    items: WallabagEntry[];
  };
  _links: {
    self: { href: string };
    first: { href: string };
    last: { href: string };
    next?: { href: string };
  };
}

/**
 * Creates a paginated Wallabag response.
 */
export function createPaginatedResponse(
  items: WallabagEntry[],
  page: number,
  perPage: number,
  total: number,
  baseUrl: string
): WallabagPaginatedResponse {
  const pages = Math.max(1, Math.ceil(total / perPage));

  const response: WallabagPaginatedResponse = {
    page,
    limit: perPage,
    pages,
    total,
    _embedded: { items },
    _links: {
      self: { href: `${baseUrl}?page=${page}&perPage=${perPage}` },
      first: { href: `${baseUrl}?page=1&perPage=${perPage}` },
      last: { href: `${baseUrl}?page=${pages}&perPage=${perPage}` },
    },
  };

  if (page < pages) {
    response._links.next = { href: `${baseUrl}?page=${page + 1}&perPage=${perPage}` };
  }

  return response;
}

/** `content` is HTML; summaries and excerpts are plain text with entities decoded. */
function textAsHtml(text: string | null): string | null {
  return text === null ? null : escapeHtml(text);
}
