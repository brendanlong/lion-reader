/**
 * Narration in the native app's reader view: bundled into the app's reader
 * assets by `scripts/export-app-narration.ts` (`pnpm app:narration`) and run in
 * its WebView, so the app speaks, numbers and highlights an article with the
 * web's own walk over the browser's own parse of it, the way
 * `htmlToClientNarration` does on the web.
 *
 * Talks to the app over its `lionReader` message channel: it sends each
 * article's narration (`{type: "narration"}`), the paragraph the user tapped
 * (`{type: "tap"}`) and, as it changes, the first one on screen, where Listen
 * starts with none marked (`{type: "visible"}`), and the reader's saved
 * position as they move through the article (`{type: "position"}`, see
 * `./reading-position`). The app calls `lionNarration.highlight`,
 * `lionNarration.selectedParagraph` (for "Listen" on a selection),
 * `lionNarration.replaceArticle` (to show another article in the same page),
 * `lionNarration.restorePosition` and `lionNarration.readerMoved`.
 *
 * @module narration/app-reader
 */

import { autoScrollBlock } from "./auto-scroll";
import { narrationTargets } from "./block-elements";
import {
  narrationParagraphForElement,
  splitNarrationParagraphs,
  withEndOfArticle,
  type ParagraphMapEntry,
} from "./paragraph-map";
import { directNarration } from "./runs";
import { firstVisibleElement, seekTargetElement, selectionStartElement } from "./seek-target";
import { onReaderMoves, readingPositionAt, scrollToReadingPosition } from "./reading-position";

interface AppChannel {
  postMessage(message: string): void;
}

declare global {
  interface Window {
    lionReader?: AppChannel;
    lionNarration?: {
      /** `smooth`: scroll to it smoothly rather than jumping (off when the app's animations are). */
      highlight(paragraph: number | null, scroll: boolean, smooth?: boolean): void;
      selectedParagraph(): number | null;
      /**
       * Replaces the article (header, summary and body), as loading a page with it would.
       * `keepPlace` (the same article, its summary on or off): the article's text stays where
       * it is on screen.
       */
      replaceArticle(html: string, keepPlace?: boolean): void;
      /**
       * Goes to a saved reading position (`./reading-position`), unless the reader has
       * moved through this article already. Whether it went there.
       */
      restorePosition(element: number, fingerprint: string): boolean;
      /**
       * The reader moved through the article in a way the page doesn't see (the app scrolled
       * it for them, as a volume-button page turn does): their position is reported from now on.
       */
      readerMoved(): void;
    };
  }
}

const HIGHLIGHT_CLASS = "lr-narrating";

/**
 * Numbers the article's elements and builds its narration. The app's header and
 * summary come first in `<body>`; set aside while this runs, what's left parses
 * exactly like the web's `<body>${html}</body>`, so the numbering matches. (The
 * summary is a balanced fragment — the server closes its tags — so the article
 * can't end up inside it.)
 */
function prepare(): ParagraphMapEntry[] {
  const chrome = Array.from(
    document.body.querySelectorAll(":scope > .lr-header, :scope > .lr-summary")
  );
  chrome.forEach((el) => el.remove());
  try {
    narrationTargets(document.body).forEach((el, index) =>
      el.setAttribute("data-para-id", `para-${index}`)
    );
    const { narrationText, paragraphMap } = withEndOfArticle(directNarration(document.body));
    window.lionReader?.postMessage(
      JSON.stringify({
        type: "narration",
        paragraphs: splitNarrationParagraphs(narrationText),
      })
    );
    return paragraphMap;
  } finally {
    document.body.prepend(...chrome);
  }
}

let paragraphMap = prepare();

let lastVisible: number | null | undefined;
function reportVisible() {
  const element = firstVisibleElement(document, 0, window.innerHeight);
  const paragraph = element === null ? null : narrationParagraphForElement(paragraphMap, element);
  if (paragraph === lastVisible) return;
  lastVisible = paragraph;
  window.lionReader?.postMessage(JSON.stringify({ type: "visible", paragraph }));
}
// The reader's position is reported once they move through the article (or
// narration takes them through it), never for where the page puts them.
let following = false;
let lastPosition: number | undefined;
function reportPosition() {
  if (!following) return;
  const element = firstVisibleElement(document, 0, window.innerHeight);
  const position = element === null ? null : readingPositionAt(document, element);
  if (!position || position.element === lastPosition) return;
  lastPosition = position.element;
  window.lionReader?.postMessage(JSON.stringify({ type: "position", ...position }));
}
onReaderMoves(() => {
  following = true;
});

reportVisible();
// Content loading above the screen doesn't move what's on it (scroll anchoring).
function onScroll() {
  reportVisible();
  reportPosition();
}
document.addEventListener("scroll", onScroll, { passive: true });
window.addEventListener("resize", onScroll);

window.lionNarration = {
  highlight(paragraph, scroll, smooth = true) {
    document
      .querySelectorAll(`.${HIGHLIGHT_CLASS}`)
      .forEach((el) => el.classList.remove(HIGHLIGHT_CLASS));
    const element = paragraph === null ? undefined : paragraphMap[paragraph]?.o;
    if (element === undefined || element < 0) return;
    const target = document.querySelector(`[data-para-id="para-${element}"]`);
    if (!target) return;
    target.classList.add(HIGHLIGHT_CLASS);
    if (!scroll) return;
    following = true;
    const block = autoScrollBlock(target.getBoundingClientRect(), 0, window.innerHeight);
    if (block) target.scrollIntoView({ block, behavior: smooth ? "smooth" : "instant" });
  },

  selectedParagraph() {
    const element = selectionStartElement(window.getSelection(), document);
    return element === null ? null : narrationParagraphForElement(paragraphMap, element);
  },

  replaceArticle(html, keepPlace = false) {
    // The first of its elements still on screen goes back where it was.
    const anchor = keepPlace
      ? Array.from(document.querySelectorAll("[data-para-id]")).find(
          (el) => el.getBoundingClientRect().bottom > 0
        )
      : undefined;
    const id = anchor?.getAttribute("data-para-id");
    const top = anchor?.getBoundingClientRect().top ?? 0;
    if (!keepPlace) {
      following = false;
      lastPosition = undefined;
    }
    document.body.innerHTML = html;
    paragraphMap = prepare();
    const again = id ? document.querySelector(`[data-para-id="${id}"]`) : null;
    if (again) window.scrollBy(0, again.getBoundingClientRect().top - top);
    // Its paragraphs are another article's, whichever is on screen.
    lastVisible = undefined;
    reportVisible();
  },

  restorePosition(element, fingerprint) {
    return !following && scrollToReadingPosition(document, { element, fingerprint }, window, 0);
  },

  readerMoved() {
    following = true;
    // The app's scroll may have reached the page first.
    reportPosition();
  },
};

// The app takes narration to a tapped paragraph, or marks it as where Listen
// starts while narration is off, with the web's rules for which taps count.
let hadSelectionAtPointerDown = false;
document.addEventListener(
  "pointerdown",
  () => {
    hadSelectionAtPointerDown = window.getSelection()?.isCollapsed === false;
  },
  true
);
document.addEventListener("click", (event) => {
  const element = seekTargetElement(event, hadSelectionAtPointerDown);
  const paragraph = element === null ? null : narrationParagraphForElement(paragraphMap, element);
  if (paragraph !== null) {
    window.lionReader?.postMessage(JSON.stringify({ type: "tap", paragraph }));
  }
});
