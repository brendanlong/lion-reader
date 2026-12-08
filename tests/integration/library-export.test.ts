/**
 * The account export zip (#1785), read back with an independent zip reader.
 */

import { posix } from "node:path";
import JSZip from "jszip";
import { eq } from "drizzle-orm";
import { describe, it, expect, beforeEach, beforeAll, afterAll } from "vitest";
import { db } from "../../src/server/db";
import { users, feeds, entries, subscriptions, userEntries } from "../../src/server/db/schema";
import { createSession } from "../../src/server/auth/session";
import { RATE_LIMIT_CONFIGS } from "../../src/server/rate-limit";
import { GET } from "../../src/app/api/v1/export/route";
import { EXPORT_PAGE_SIZE, streamLibraryExport } from "../../src/server/services/library-export";
import { entryObjectsPrefix, storeEntryImage } from "../../src/server/services/stored-objects";
import {
  inlineImageUrlPrefix,
  storeExtractedImages,
} from "../../src/server/services/inline-images";
import { rewriteContentUrls } from "../../src/server/feed/content-cleaner";
import { storageConfig } from "../../src/server/config/env";
import { createSaxParser } from "../../src/server/html/sax";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { useFakeS3, type FakeS3 } from "../utils/fake-s3";
import {
  createTestEmailSubscription,
  createTestEntry,
  createTestFeed,
  createTestSubscription,
  createTestUser,
  withoutLinkConstraints,
} from "./helpers";

async function readExport(userId: string, database: typeof db = db): Promise<JSZip> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of streamLibraryExport(database, userId)) chunks.push(chunk);
  return JSZip.loadAsync(Buffer.concat(chunks));
}

async function readText(zip: JSZip, path: string): Promise<string> {
  const file = zip.file(path);
  if (!file) throw new Error(`${path} missing from export`);
  return file.async("string");
}

/** The PNG signature, which the write-time URL pass sniffs to store an inlined image. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Each `<img>`'s attributes, decoded, in document order. */
function imageAttributes(html: string): Record<string, string>[] {
  const images: Record<string, string>[] = [];
  createSaxParser({
    onopentag(name, attributes) {
      if (name === "img") images.push(attributes);
    },
  }).end(html);
  return images;
}

/** Every URL a page loads an image from: `src`s and `srcset` candidates, in order. */
function imageUrls(html: string): string[] {
  return imageAttributes(html).flatMap((attributes) => [
    ...(attributes.src ? [attributes.src] : []),
    ...(attributes.srcset?.split(",") ?? []).map((candidate) => candidate.trim().split(/\s+/)[0]),
  ]);
}

/** The bytes of the zip file `url` on `page` points to, or null if it points outside the zip. */
async function resolveInZip(zip: JSZip, page: string, url: string): Promise<Buffer | null> {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("/")) return null;
  const file = zip.file(posix.join(posix.dirname(page), url));
  return file ? Buffer.from(await file.async("uint8array")) : null;
}

interface ExportedEntry {
  id: string;
  kind: string;
  url: string | null;
  starred: boolean;
  file: string;
}

describe("streamLibraryExport", () => {
  async function cleanup(): Promise<void> {
    await db.delete(userEntries);
    await db.delete(entries);
    await db.delete(subscriptions);
    await db.delete(feeds);
    await db.delete(users);
  }

  beforeEach(cleanup);
  afterAll(cleanup);

  it("exports saved, uploaded, newsletter and starred entries, and nothing else", async () => {
    const userId = await createTestUser();
    const otherUserId = await createTestUser();

    const webFeedId = await createTestFeed({ url: "https://blog.example/feed.xml" });
    await createTestSubscription(userId, webFeedId);
    const plainEntryId = await createTestEntry(webFeedId, { userIds: [userId] });
    const starredEntryId = await createTestEntry(webFeedId, {
      url: "https://blog.example/starred",
      userIds: [userId],
      starredBy: [userId],
    });

    const savedId = await createTestEntry(userId, {
      type: "saved",
      url: "https://news.example/article",
      title: "Saved <one>",
      contentCleaned: '<p onclick="evil()">saved body<script>alert(1)</script></p>',
      userIds: [userId],
    });
    const uploadId = await createTestEntry(userId, {
      type: "saved",
      url: null,
      contentCleaned: "<p>uploaded body</p>",
      userIds: [userId],
    });

    const emailSubscriptionId = await createTestEmailSubscription(userId);
    const newsletterId = await createTestEntry(emailSubscriptionId, {
      type: "email",
      userIds: [userId],
    });
    const spamId = await createTestEntry(emailSubscriptionId, {
      type: "email",
      isSpam: true,
      userIds: [userId],
    });

    await createTestSubscription(otherUserId, webFeedId);
    const starredByOtherId = await createTestEntry(webFeedId, {
      userIds: [userId, otherUserId],
      starredBy: [otherUserId],
    });

    const otherUsersId = await createTestEntry(otherUserId, {
      type: "saved",
      url: "https://other.example/private",
      userIds: [otherUserId],
    });

    const zip = await readExport(userId);

    const exported: ExportedEntry[] = JSON.parse(await readText(zip, "entries.json"));
    expect(Object.fromEntries(exported.map((entry) => [entry.id, entry.kind]))).toEqual({
      [starredEntryId]: "feed",
      [savedId]: "saved",
      [uploadId]: "upload",
      [newsletterId]: "newsletter",
    });
    for (const excluded of [plainEntryId, spamId, starredByOtherId, otherUsersId]) {
      expect(zip.file(`articles/${excluded}.html`)).toBeNull();
    }

    const savedPage = await readText(zip, `articles/${savedId}.html`);
    expect(savedPage).toContain("saved body");
    expect(savedPage).toContain("Saved &lt;one&gt;");
    expect(savedPage).not.toContain("<script>");
    expect(savedPage).not.toContain("onclick");

    const index = await readText(zip, "index.html");
    for (const entry of exported) expect(index).toContain(`href="${entry.file}"`);

    const bookmarks = await readText(zip, "bookmarks.html");
    expect(bookmarks).toMatch(/^<!DOCTYPE NETSCAPE-Bookmark-file-1>/);
    expect(bookmarks).toContain('HREF="https://news.example/article"');
    expect(bookmarks).toContain('HREF="https://blog.example/starred"');
    expect(bookmarks).not.toContain("other.example");

    expect(await readText(zip, "subscriptions.opml")).toContain(
      'xmlUrl="https://blog.example/feed.xml"'
    );
  });

  it("never writes a non-http URL as a link", async () => {
    const userId = await createTestUser();
    const id = await createTestEntry(userId, { type: "saved", userIds: [userId] });

    // Stored links are http(s) by constraint; this is the export's own guard.
    await withoutLinkConstraints(async (tx) => {
      await tx.update(entries).set({ url: "javascript:alert(1)" }).where(eq(entries.id, id));

      const zip = await readExport(userId, tx);

      expect(await readText(zip, `articles/${id}.html`)).not.toContain("javascript:");
      expect(await readText(zip, "bookmarks.html")).not.toContain("javascript:");
    });
  });

  it("pages through libraries larger than one query page", async () => {
    const userId = await createTestUser();
    const ids: string[] = [];
    for (let i = 0; i < EXPORT_PAGE_SIZE + 1; i++) {
      ids.push(
        await createTestEntry(userId, {
          type: "saved",
          url: `https://example.com/${i}`,
          userIds: [userId],
        })
      );
    }

    const zip = await readExport(userId);

    const exported: ExportedEntry[] = JSON.parse(await readText(zip, "entries.json"));
    expect(exported.map((entry) => entry.id).sort()).toEqual([...ids].sort());
  });

  it("exports the body the entry view shows, which is full content only when the subscription asks for it", async () => {
    const userId = await createTestUser();
    const fullContent = {
      contentCleaned: "<p>feed excerpt</p>",
      fullContentCleaned: "<p>whole article</p>",
      fullContentFetchedAt: new Date(),
      starredBy: [userId],
      userIds: [userId],
    };

    const fullFeedId = await createTestFeed();
    await createTestSubscription(userId, fullFeedId, { fetchFullContent: true });
    const fullId = await createTestEntry(fullFeedId, fullContent);

    const excerptFeedId = await createTestFeed();
    await createTestSubscription(userId, excerptFeedId, { fetchFullContent: false });
    const excerptId = await createTestEntry(excerptFeedId, fullContent);

    const failedFeedId = await createTestFeed();
    await createTestSubscription(userId, failedFeedId, { fetchFullContent: true });
    const failedId = await createTestEntry(failedFeedId, {
      ...fullContent,
      fullContentError: "HTTP 500",
    });

    const zip = await readExport(userId);

    expect(await readText(zip, `articles/${fullId}.html`)).toContain("whole article");
    for (const id of [excerptId, failedId]) {
      const page = await readText(zip, `articles/${id}.html`);
      expect(page).toContain("feed excerpt");
      expect(page).not.toContain("whole article");
    }
  });
});

describe("streamLibraryExport with stored images (#2205)", () => {
  let s3: FakeS3;

  beforeAll(async () => {
    s3 = await useFakeS3();
  });

  afterAll(async () => {
    await s3.close();
    await db.delete(userEntries);
    await db.delete(entries);
    await db.delete(users);
  });

  function image(bytes: string): Buffer {
    return Buffer.concat([PNG_SIGNATURE, Buffer.from(bytes)]);
  }

  async function storeImage(userId: string, entryId: string, data: Buffer): Promise<string> {
    const url = await storeEntryImage(entryObjectsPrefix(userId, entryId), data);
    if (url === null) throw new Error("Not a stored image type");
    return url;
  }

  async function savedEntry(userId: string, id: string, contentCleaned: string): Promise<void> {
    await createTestEntry(userId, { id, type: "saved", contentCleaned, userIds: [userId] });
  }

  /** Stores `data` the way a save does, as an inlined image the URL pass moves out. */
  async function storeInlinedImage(userId: string, entryId: string, data: Buffer): Promise<string> {
    const objectsPrefix = entryObjectsPrefix(userId, entryId);
    const { html, images } = rewriteContentUrls(
      `<img src="data:image/png;base64,${data.toString("base64")}">`,
      null,
      { imageUrlPrefix: inlineImageUrlPrefix(objectsPrefix)! }
    );
    await storeExtractedImages(objectsPrefix, images);
    return imageAttributes(html)[0].src;
  }

  it("copies the user's stored images into the zip, once each, and points the pages at them", async () => {
    const userId = await createTestUser();
    const otherUserId = await createTestUser();
    const firstId = generateUuidv7();
    const secondId = generateUuidv7();
    const otherUsersEntryId = generateUuidv7();

    const photo = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(400, 1)]);
    const large = image("large photo bytes");
    const photoUrl = await storeInlinedImage(userId, firstId, photo);
    const largeUrl = await storeImage(userId, firstId, large);
    const otherUsersUrl = await storeImage(otherUserId, otherUsersEntryId, image("someone else's"));
    const externalUrl = "https://cdn.example/remote.png";

    await savedEntry(
      userId,
      firstId,
      `<p>first</p><img src="${photoUrl}" srcset="${photoUrl} 1x, ${largeUrl} 2x" ` +
        `alt="a &amp; &quot;b&quot; &lt;c&gt;"><img src="${otherUsersUrl}"><img src="${externalUrl}">`
    );
    // The same image in a second entry.
    await savedEntry(userId, secondId, `<p>second</p><img src="${photoUrl}">`);
    await savedEntry(otherUserId, otherUsersEntryId, `<img src="${otherUsersUrl}">`);

    const zip = await readExport(userId);

    // Each image URL in document order, and the bytes it must load from the zip
    // (null: a URL left pointing outside it).
    const expected: Record<string, [string, Buffer | null][]> = {
      [firstId]: [
        [photoUrl, photo],
        [photoUrl, photo],
        [largeUrl, large],
        [otherUsersUrl, null],
        [externalUrl, null],
      ],
      [secondId]: [[photoUrl, photo]],
    };
    for (const [id, images] of Object.entries(expected)) {
      const page = `articles/${id}.html`;
      const urls = imageUrls(await readText(zip, page));
      expect(urls).toHaveLength(images.length);
      for (const [i, [original, data]] of images.entries()) {
        const inZip = await resolveInZip(zip, page, urls[i]);
        if (data === null) {
          expect(urls[i]).toBe(original);
        } else {
          expect(inZip?.equals(data), `${page} image ${i}`).toBe(true);
        }
      }
    }
    const [rewritten] = imageAttributes(await readText(zip, `articles/${firstId}.html`));
    expect(rewritten.alt).toBe('a & "b" <c>');

    // One copy of each of the user's images, and nothing of anyone else's.
    const copies = await Promise.all(
      Object.values(zip.files)
        .filter((file) => !file.dir && !/\.(html|json|opml)$/.test(file.name))
        .map(async (file) => Buffer.from(await file.async("uint8array")))
    );
    expect(copies).toHaveLength(2);
    for (const data of [photo, large]) {
      expect(copies.some((copy) => copy.equals(data))).toBe(true);
    }
  });

  it.each([
    {
      when: "storage no longer has it",
      async run(read: () => Promise<JSZip>): Promise<JSZip> {
        s3.objects.clear();
        return read();
      },
    },
    {
      when: "storage fails to read it",
      async run(read: () => Promise<JSZip>): Promise<JSZip> {
        const endpoint = storageConfig.endpoint;
        // Nothing listens on port 1, so every storage request fails.
        storageConfig.endpoint = "http://127.0.0.1:1";
        try {
          return await read();
        } finally {
          storageConfig.endpoint = endpoint;
        }
      },
    },
  ])("leaves an image's URL, and exports everything else, when $when", async ({ run }) => {
    const userId = await createTestUser();
    const id = generateUuidv7();
    const url = await storeImage(userId, id, image("unreadable"));
    await savedEntry(userId, id, `<img src="${url}">`);

    const zip = await run(() => readExport(userId));

    expect(imageUrls(await readText(zip, `articles/${id}.html`))).toEqual([url]);
    expect(zip.file("index.html")).not.toBeNull();
  });
});

describe("GET /api/v1/export", () => {
  async function exportRequest(userId?: string): Promise<Response> {
    const headers = new Headers();
    if (userId) {
      const { token } = await createSession(db, { userId });
      headers.set("cookie", `session=${token}`);
    }
    return GET(new Request("http://localhost/api/v1/export", { headers }));
  }

  afterAll(async () => {
    await db.delete(users);
  });

  it("streams a zip download that no cache keeps", async () => {
    const response = await exportRequest(await createTestUser());

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/zip");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename=".+\.zip"$/);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    expect(zip.file("index.html")).not.toBeNull();
  });

  it("refuses requests without a session, or from an unconfirmed account", async () => {
    expect((await exportRequest()).status).toBe(401);
    const unconfirmedId = await createTestUser({ tosAgreedAt: null, privacyPolicyAgreedAt: null });
    expect((await exportRequest(unconfirmedId)).status).toBe(403);
  });

  it("rate-limits repeated exports per user", async () => {
    const userId = await createTestUser();
    for (let i = 0; i < RATE_LIMIT_CONFIGS.libraryExport.capacity; i++) {
      const response = await exportRequest(userId);
      expect(response.status).toBe(200);
      await response.body?.cancel();
    }
    expect((await exportRequest(userId)).status).toBe(429);
  });
});
