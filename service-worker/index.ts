/**
 * Lion Reader service worker, bundled to public/sw.js by
 * scripts/build-service-worker.mjs.
 *
 * It exists for the Share Target API (URLs and files) and PWA installability,
 * and deliberately caches nothing. Offline wouldn't work anyway (navigations
 * aren't intercepted and no HTML or data is cached), and caching assets here
 * only duplicated the browser's HTTP cache, added a worker round-trip for
 * assets the browser could serve from memory (an image-paint flash), and let a
 * freshly activated worker serve newer chunks to a tab still running older
 * HTML. Static assets are already immutable and content-hashed, or CDN-served
 * with long cache-control headers.
 *
 * For URL shares, the service worker redirects to /save which handles
 * saving the article and auto-closes itself.
 *
 * File shares store the file in IndexedDB and redirect to /save for processing.
 */

import { putSharedFile } from "../src/lib/share-store";
import {
  readSharedUrl,
  saveUrlForShare,
  SHARE_TARGET_ACTION,
  SHARE_TARGET_FIELDS,
} from "../src/lib/share-target";

// 'self' is the service worker global scope here.
const sw = self as unknown as ServiceWorkerGlobalScope & typeof globalThis;

// FetchEvent type for service workers
interface SWFetchEvent extends Event {
  readonly request: Request;
  readonly clientId: string;
  respondWith(response: Response | Promise<Response>): void;
}

// Helper to convert File/Blob to base64
async function fileToBase64(file: File | Blob): Promise<string> {
  const arrayBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

// A new worker takes over open tabs immediately instead of waiting for them all
// to close.
sw.addEventListener("install", () => {
  void sw.skipWaiting();
});

sw.addEventListener("activate", (event) => {
  (event as ExtendableEvent).waitUntil(sw.clients.claim());
});

// Handle share target POST requests
sw.addEventListener("fetch", ((event: SWFetchEvent) => {
  const url = new URL(event.request.url);

  // Intercept share target POST requests
  if (url.pathname === SHARE_TARGET_ACTION && event.request.method === "POST") {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const sharedFile = formData.get(SHARE_TARGET_FIELDS.file) as File | null;

          if (sharedFile) {
            // File was shared - store in IndexedDB for the /save page to process
            await putSharedFile({
              content: await fileToBase64(sharedFile),
              filename: sharedFile.name,
              type: sharedFile.type,
              title: formData.get(SHARE_TARGET_FIELDS.title)?.toString() || undefined,
            });
            return Response.redirect(saveUrlForShare(url.origin, { file: true }), 303);
          }

          // URL was shared - /save handles saving and auto-closes
          return Response.redirect(saveUrlForShare(url.origin, readSharedUrl(formData)), 303);
        } catch (error) {
          console.error("Share target error:", error);
          return Response.redirect(saveUrlForShare(url.origin, { error: "share_failed" }), 303);
        }
      })()
    );
    return; // Don't continue to other handlers
  }

  // Everything else, navigations included, is left to the browser, which
  // preserves streaming SSR and the browser's own HTTP cache.
}) as EventListener);

export {};
