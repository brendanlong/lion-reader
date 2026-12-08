/**
 * Account export: a zip of everything that can't be re-created by subscribing
 * again elsewhere, in formats other tools read.
 *
 * - `index.html` — open in a browser to browse the export.
 * - `articles/<id>.html` — one standalone page per exported entry (see
 *   `listExportableEntries` for which), with the body the entry view shows.
 * - `images/<entryId>/<name>` — the user's stored objects those pages show
 *   (#2205), which deleting the account deletes from storage: the pages
 *   reference them by relative URL. Read through the storage client, never
 *   fetched by URL, and only the user's own: any other image stays a link,
 *   as does one storage can't read or under a public URL base since changed.
 * - `entries.json` — the same entries' metadata, for scripts.
 * - `bookmarks.html` — a Netscape bookmark file of saved and starred links,
 *   which browsers and bookmark managers (Raindrop.io, linkding, Linkwarden) import.
 * - `subscriptions.opml` — the subscription list.
 *
 * Streamed one page of entries at a time, each image right after the first
 * page showing it, so a large library never sits in memory.
 */

import { linkableUrl } from "@/server/http/linkable-url";
import type { db as dbType } from "@/server/db";
import { ZipWriter } from "@/server/file/zip-writer";
import { escapeHtml } from "@/lib/plain-text-html";
import { logger } from "@/lib/logger";
import { createSaxParser } from "@/server/html/sax";
import { getObject, isStorageAvailable } from "@/server/storage/s3";
import { type ExportableEntry, listExportableEntries } from "./entry-reads";
import { userObjectsPublicUrl, userStoredObjectKey } from "./stored-objects";
import { exportSubscriptionsOpml } from "./subscriptions";

/** @testonly */
export const EXPORT_PAGE_SIZE = 100;

type ExportedKind = "saved" | "upload" | "newsletter" | "feed";

interface ExportedEntryMetadata {
  id: string;
  kind: ExportedKind;
  url: string | null;
  title: string | null;
  author: string | null;
  siteName: string | null;
  feedTitle: string | null;
  summary: string | null;
  publishedAt: string | null;
  /** When the article was saved, or when the entry was fetched. */
  addedAt: string;
  read: boolean;
  starred: boolean;
  /** Path of the article's page within the zip. */
  file: string;
}

function entryKind(entry: ExportableEntry): ExportedKind {
  switch (entry.type) {
    case "saved":
      return entry.url === null ? "upload" : "saved";
    case "email":
      return "newsletter";
    case "web":
      return "feed";
  }
}

function displayTitle(entry: { title: string | null }): string {
  return entry.title?.trim() || "Untitled";
}

function htmlDocument(title: string, body: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style>body{max-width:42rem;margin:2rem auto;padding:0 1rem;font-family:Georgia,serif;line-height:1.6}img,video{max-width:100%;height:auto}.meta{color:#666;font-family:system-ui,sans-serif;font-size:.9rem}</style>
</head>
<body>
${body}
</body>
</html>
`;
}

function renderArticle(entry: ExportableEntry, bodyHtml: string | null): string {
  const source = entry.siteName ?? entry.feedTitle;
  const url = linkableUrl(entry.url);
  const date = (entry.publishedAt ?? entry.fetchedAt).toISOString().slice(0, 10);

  const meta = [
    entry.author ? escapeHtml(entry.author) : null,
    source ? escapeHtml(source) : null,
    date,
    url ? `<a href="${escapeHtml(url)}">Original</a>` : null,
  ].filter((part) => part !== null);

  return htmlDocument(
    displayTitle(entry),
    `<article>
<h1>${escapeHtml(displayTitle(entry))}</h1>
<p class="meta">${meta.join(" · ")}</p>
${bodyHtml ?? ""}
</article>`
  );
}

function toMetadata(entry: ExportableEntry): ExportedEntryMetadata {
  return {
    id: entry.id,
    kind: entryKind(entry),
    url: entry.url,
    title: entry.title,
    author: entry.author,
    siteName: entry.siteName,
    feedTitle: entry.feedTitle,
    summary: entry.summary,
    publishedAt: entry.publishedAt?.toISOString() ?? null,
    addedAt: entry.fetchedAt.toISOString(),
    read: entry.read,
    starred: entry.starred,
    file: `articles/${entry.id}.html`,
  };
}

const KIND_HEADINGS: Record<ExportedKind, string> = {
  saved: "Saved articles",
  upload: "Uploaded files",
  newsletter: "Newsletters",
  feed: "Starred feed entries",
};

function renderIndex(entries: ExportedEntryMetadata[], exportedAt: Date): string {
  const sections = (Object.keys(KIND_HEADINGS) as ExportedKind[]).flatMap((kind) => {
    const items = entries
      .filter((entry) => entry.kind === kind)
      .sort((a, b) => b.addedAt.localeCompare(a.addedAt));
    if (items.length === 0) return [];
    const list = items
      .map((entry) => {
        const source = entry.siteName ?? entry.feedTitle;
        return `<li><a href="${escapeHtml(entry.file)}">${escapeHtml(displayTitle(entry))}</a>${
          entry.starred ? " ★" : ""
        }${source ? ` <span class="meta">${escapeHtml(source)}</span>` : ""}</li>`;
      })
      .join("\n");
    return [`<h2>${KIND_HEADINGS[kind]} (${items.length})</h2>\n<ul>\n${list}\n</ul>`];
  });

  return htmlDocument(
    "Lion Reader export",
    `<h1>Lion Reader export</h1>
<p class="meta">Exported ${exportedAt.toISOString().slice(0, 10)}. Subscriptions are in subscriptions.opml, links in bookmarks.html, metadata in entries.json.</p>
${sections.length > 0 ? sections.join("\n") : "<p>No saved, starred or newsletter entries.</p>"}`
  );
}

function bookmarkLine(entry: ExportedEntryMetadata, url: string): string {
  const addDate = Math.floor(Date.parse(entry.addedAt) / 1000);
  const tags = entry.starred ? ` TAGS="starred"` : "";
  return `        <DT><A HREF="${escapeHtml(url)}" ADD_DATE="${addDate}"${tags}>${escapeHtml(
    displayTitle(entry)
  )}</A>`;
}

function bookmarkFolder(name: string, lines: string[], exportedAt: Date): string {
  const addDate = Math.floor(exportedAt.getTime() / 1000);
  return `    <DT><H3 ADD_DATE="${addDate}">${name}</H3>
    <DL><p>
${lines.join("\n")}
    </DL><p>`;
}

/** Saved articles in one folder, other starred links in another; entries without a web link are left out. */
function renderBookmarks(entries: ExportedEntryMetadata[], exportedAt: Date): string {
  const saved: string[] = [];
  const starred: string[] = [];
  for (const entry of entries) {
    const url = linkableUrl(entry.url);
    if (url === null) continue;
    if (entry.kind === "saved") saved.push(bookmarkLine(entry, url));
    else if (entry.starred) starred.push(bookmarkLine(entry, url));
  }

  return `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
${bookmarkFolder("Saved articles", saved, exportedAt)}
${bookmarkFolder("Starred", starred, exportedAt)}
</DL><p>
`;
}

/** Where stored objects go in the zip, by their path under the user's prefix. */
const OBJECTS_DIR = "images/";

/** Attributes whose whole value is one URL. */
const URL_ATTRIBUTES = new Set(["src", "href", "poster"]);

/** A start tag referencing at least one of the user's stored objects. */
interface StoredObjectTag {
  /** Offsets of its `<` and `>` in the HTML. */
  start: number;
  end: number;
  name: string;
  attributes: Record<string, string>;
}

/** An `srcset`'s parts, alternating between candidate URLs and separators. */
function splitSrcset(srcset: string): string[] {
  return srcset.split(/([\s,]+)/);
}

/** The value's URLs mapped through `map`, or null if `attribute` holds none. */
function mapAttributeUrls(
  attribute: string,
  value: string,
  map: (url: string) => string
): string | null {
  const name = attribute.toLowerCase();
  if (URL_ATTRIBUTES.has(name)) return map(value);
  if (name === "srcset") return splitSrcset(value).map(map).join("");
  return null;
}

/**
 * The start tags in `html` referencing one of the user's stored objects, and
 * the objects' keys. Sanitized HTML is the input, so attribute values are
 * already the URLs a browser would load.
 */
function findStoredObjectTags(
  html: string,
  userId: string
): { tags: StoredObjectTag[]; keys: Map<string, string> } {
  const tags: StoredObjectTag[] = [];
  const keys = new Map<string, string>();
  const match = (url: string): boolean => {
    const object = userStoredObjectKey(userId, url);
    if (object !== null) keys.set(object.key, object.path);
    return object !== null;
  };
  const parser = createSaxParser(
    {
      onopentag(name, attributes) {
        let matched = false;
        for (const [attribute, value] of Object.entries(attributes)) {
          mapAttributeUrls(attribute, value, (url) => {
            matched = match(url) || matched;
            return url;
          });
        }
        if (matched)
          tags.push({ start: parser.startIndex, end: parser.endIndex, name, attributes });
      },
    },
    // Names as written, so a re-serialized tag differs only in its URLs.
    { lowerCaseTags: false, lowerCaseAttributeNames: false }
  );
  parser.end(html);
  return { tags, keys };
}

/**
 * Re-serializes each tag with the URLs `relativeUrl` maps (null leaves a URL
 * as is), splicing it over the original.
 */
function rewriteStoredObjectTags(
  html: string,
  tags: StoredObjectTag[],
  relativeUrl: (url: string) => string | null
): string {
  const mapUrl = (url: string): string => relativeUrl(url) ?? url;
  const parts: string[] = [];
  let offset = 0;
  for (const tag of tags) {
    const attributes = Object.entries(tag.attributes).map(([attribute, value]) => {
      const rewritten = mapAttributeUrls(attribute, value, mapUrl) ?? value;
      return ` ${attribute}="${escapeHtml(rewritten)}"`;
    });
    // A self-closing slash nests foreign (SVG) content, so keep it.
    const close = html[tag.end - 1] === "/" ? " />" : ">";
    parts.push(html.slice(offset, tag.start), `<${tag.name}${attributes.join("")}${close}`);
    offset = tag.end + 1;
  }
  parts.push(html.slice(offset));
  return parts.join("");
}

/**
 * A stored object's bytes, or null if storage lacks it or fails to read it:
 * its page then keeps the object's URL, since one bad read mustn't cost the
 * user the whole export they may be leaving with.
 */
async function readStoredObject(key: string): Promise<Uint8Array | null> {
  try {
    return await getObject(key);
  } catch (error) {
    logger.warn("Couldn't read a stored object for an export", {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function* streamLibraryExport(
  db: typeof dbType,
  userId: string,
  exportedAt: Date = new Date()
): AsyncGenerator<Uint8Array> {
  const zip = new ZipWriter();
  const exported: ExportedEntryMetadata[] = [];
  // Without the storage client there's nothing to copy, so URLs stay as they are.
  const objectsUrl = isStorageAvailable() ? userObjectsPublicUrl(userId) : null;
  /** Each stored object's path in the zip once added; null if it couldn't be read. */
  const copiedObjects = new Map<string, string | null>();

  let afterId: string | null = null;
  do {
    const page = await listExportableEntries(db, userId, { afterId, limit: EXPORT_PAGE_SIZE });
    for (const entry of page.entries) {
      const metadata = toMetadata(entry);
      exported.push(metadata);

      let body = entry.contentHtml;
      if (body !== null && objectsUrl !== null && body.includes(objectsUrl)) {
        const { tags, keys } = findStoredObjectTags(body, userId);
        for (const [key, path] of keys) {
          if (copiedObjects.has(key)) continue;
          const object = await readStoredObject(key);
          if (object === null) {
            copiedObjects.set(key, null);
            continue;
          }
          const file = `${OBJECTS_DIR}${path}`;
          copiedObjects.set(key, file);
          yield await zip.addFile(file, object, entry.fetchedAt);
        }
        body = rewriteStoredObjectTags(body, tags, (url) => {
          const object = userStoredObjectKey(userId, url);
          const file = object === null ? null : copiedObjects.get(object.key);
          // Articles are one directory down from the zip's root.
          return file ? `../${file}` : null;
        });
      }
      yield await zip.addFile(metadata.file, renderArticle(entry, body), entry.fetchedAt);
    }
    afterId = page.nextAfterId;
  } while (afterId !== null);

  const { opml } = await exportSubscriptionsOpml(db, userId);
  yield await zip.addFile("subscriptions.opml", opml, exportedAt);
  yield await zip.addFile("entries.json", JSON.stringify(exported, null, 2), exportedAt);
  yield await zip.addFile("bookmarks.html", renderBookmarks(exported, exportedAt), exportedAt);
  yield await zip.addFile("index.html", renderIndex(exported, exportedAt), exportedAt);
  yield zip.finish();
}
