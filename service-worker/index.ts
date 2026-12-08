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

// Service worker global scope - 'self' refers to the service worker context
// Use 'any' to bypass strict type checking for service worker-specific APIs
// that aren't fully typed in the standard lib.webworker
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
  if (url.pathname === "/api/share" && event.request.method === "POST") {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const sharedFile = formData.get("file") as File | null;
          const sharedUrl = formData.get("url")?.toString();
          const sharedText = formData.get("text")?.toString();
          const sharedTitle = formData.get("title")?.toString();

          if (sharedFile) {
            // File was shared - store in IndexedDB for the /save page to process
            const base64Content = await fileToBase64(sharedFile);

            await putSharedFile({
              content: base64Content,
              filename: sharedFile.name,
              type: sharedFile.type,
              title: sharedTitle || undefined,
            });

            // Redirect to save page with file indicator
            const redirectUrl = new URL("/save", url.origin);
            redirectUrl.searchParams.set("type", "file");
            redirectUrl.searchParams.set("shared", "true");

            return Response.redirect(redirectUrl.toString(), 303);
          } else if (sharedUrl || sharedText) {
            // URL was shared - redirect to /save page which handles saving and auto-closes
            let urlToSave = sharedUrl;

            if (!urlToSave && sharedText) {
              // Try to extract URL from text
              const urlMatch = sharedText.match(/https?:\/\/[^\s]+/);
              if (urlMatch) {
                urlToSave = urlMatch[0];
              } else if (sharedText.startsWith("http")) {
                urlToSave = sharedText;
              }
            }

            if (!urlToSave) {
              const errorUrl = new URL("/save", url.origin);
              errorUrl.searchParams.set("error", "no_url");
              return Response.redirect(errorUrl.toString(), 303);
            }

            const saveUrl = new URL("/save", url.origin);
            saveUrl.searchParams.set("url", urlToSave);
            saveUrl.searchParams.set("shared", "true");
            return Response.redirect(saveUrl.toString(), 303);
          } else {
            // No file or URL found
            const errorUrl = new URL("/save", url.origin);
            errorUrl.searchParams.set("error", "no_url_or_file");
            return Response.redirect(errorUrl.toString(), 303);
          }
        } catch (error) {
          console.error("Share target error:", error);
          const errorUrl = new URL("/save", url.origin);
          errorUrl.searchParams.set("error", "share_failed");
          return Response.redirect(errorUrl.toString(), 303);
        }
      })()
    );
    return; // Don't continue to other handlers
  }

  // Everything else, navigations included, is left to the browser, which
  // preserves streaming SSR and the browser's own HTTP cache.
}) as EventListener);

export {};
