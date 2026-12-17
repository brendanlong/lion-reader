// @vitest-environment jsdom
import { describe, it, expect, beforeAll, onTestFinished, vi } from "vitest";
import {
  htmlToClientNarration,
  processHtmlForHighlighting,
} from "@/lib/narration/client-paragraph-ids";
import {
  narrationParagraphForElement,
  splitNarrationParagraphs,
  withEndOfArticle,
} from "@/lib/narration/paragraph-map";

const ARTICLE =
  "<p>First paragraph.</p><h2>A heading</h2><ul><li>One</li><li>Two</li></ul>" +
  '<figure><img src="x.png" alt="A chart"><figcaption>Caption</figcaption></figure>' +
  "<p>Last <b>paragraph</b>.</p>";

const messages: { type: string; paragraphs?: string[]; paragraph?: number }[] = [];
/** The document as the app reader left it, before any test interacts with it. */
let prepared: HTMLElement;

beforeAll(async () => {
  // The app's reader document: its header and summary ahead of the article.
  document.body.innerHTML =
    '<header class="lr-header"><h1>Title</h1><p class="lr-byline">Feed</p></header>' +
    '<aside class="lr-summary"><p>Summary</p></aside>' +
    ARTICLE;
  window.lionReader = { postMessage: (message) => messages.push(JSON.parse(message)) };
  await import("@/lib/narration/app-reader");
  prepared = document.body.cloneNode(true) as HTMLElement;
});

describe("the app reader's narration", () => {
  const web = withEndOfArticle(htmlToClientNarration(ARTICLE));

  it("narrates the article as the web does, without the header or summary", () => {
    expect(messages[0]).toEqual({
      type: "narration",
      paragraphs: splitNarrationParagraphs(web.narrationText),
    });
  });

  it("numbers the article's elements as the web does, and leaves the rest alone", () => {
    expect(prepared.querySelector(".lr-header [data-para-id]")).toBeNull();
    expect(prepared.firstElementChild?.className).toBe("lr-header");
    const article = prepared.cloneNode(true) as HTMLElement;
    article.querySelectorAll(".lr-header, .lr-summary").forEach((el) => el.remove());
    expect(article.innerHTML).toBe(processHtmlForHighlighting(ARTICLE));
  });

  it("highlights a paragraph's element", () => {
    window.lionNarration?.highlight(1, false);
    const element = web.paragraphMap[1].o;
    const highlighted = document.querySelectorAll(".lr-narrating");
    expect(highlighted).toHaveLength(1);
    expect(highlighted[0].getAttribute("data-para-id")).toBe(`para-${element}`);

    window.lionNarration?.highlight(null, false);
    expect(document.querySelectorAll(".lr-narrating")).toHaveLength(0);
  });

  it("highlights nothing for the end of the article", () => {
    window.lionNarration?.highlight(1, false);
    window.lionNarration?.highlight(web.paragraphMap.length - 1, false);
    expect(document.querySelectorAll(".lr-narrating")).toHaveLength(0);
  });

  it("doesn't seek from a tap on a control, or a double tap", () => {
    const before = messages.length;
    const button = document.createElement("button");
    document.querySelectorAll("li")[0].append(button);
    button.click();
    document
      .querySelectorAll("li")[0]
      .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
    expect(messages).toHaveLength(before);
    button.remove();
  });

  it("finds the paragraph a selection starts in", () => {
    const bold = document.querySelector("b")!;
    const range = document.createRange();
    range.setStart(bold.firstChild!, 2);
    range.setEnd(bold.firstChild!, 5);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);

    const element = Number(bold.closest("[data-para-id]")?.getAttribute("data-para-id")?.slice(5));
    expect(window.lionNarration?.selectedParagraph()).toBe(
      narrationParagraphForElement(web.paragraphMap, element)
    );

    // Starting outside the article's text: the first paragraph it covers.
    const first = narrationParagraphForElement(web.paragraphMap, 0);
    range.selectNodeContents(document.body); // Select all
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(window.lionNarration?.selectedParagraph()).toBe(first);
    range.setStart(document.querySelector(".lr-summary p")!.firstChild!, 2);
    range.setEnd(document.querySelector("[data-para-id]")!.firstChild!, 3);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(window.lionNarration?.selectedParagraph()).toBe(first);
    // At an element boundary: the element after it.
    const h2 = document.querySelector("h2")!;
    range.setStart(document.body, Array.from(document.body.childNodes).indexOf(h2));
    range.setEnd(h2.firstChild!, 3);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(window.lionNarration?.selectedParagraph()).toBe(
      narrationParagraphForElement(
        web.paragraphMap,
        Number(h2.getAttribute("data-para-id")?.slice(5))
      )
    );

    // Only in the title, or nothing selected: no paragraph.
    range.selectNodeContents(document.querySelector(".lr-header h1")!);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    expect(window.lionNarration?.selectedParagraph()).toBeNull();
    window.getSelection()!.removeAllRanges();
    expect(window.lionNarration?.selectedParagraph()).toBeNull();
  });

  it("reports the paragraph a tap lands on", () => {
    const item = document.querySelectorAll("li")[1];
    item.click();
    const element = Number(item.getAttribute("data-para-id")?.slice("para-".length));
    expect(messages.at(-1)).toEqual({
      type: "tap",
      paragraph: narrationParagraphForElement(web.paragraphMap, element),
    });
  });

  it("reports the first paragraph on screen as the page scrolls", () => {
    // jsdom lays nothing out: each element is 100px tall, under a 350px header and summary.
    let scrollY = 0;
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element
    ) {
      const index = Number(this.getAttribute("data-para-id")?.slice("para-".length));
      const top = 350 + index * 100 - scrollY;
      return { top, bottom: top + 100 } as DOMRect;
    });
    const rects = vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (
      this: Element
    ) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });
    onTestFinished(() => {
      rect.mockRestore();
      rects.mockRestore();
    });
    const scrollTo = (y: number) => {
      scrollY = y;
      document.dispatchEvent(new Event("scroll"));
    };
    const visible = () => messages.filter((m) => m.type === "visible").at(-1)?.paragraph;

    scrollTo(0);
    expect(visible()).toBe(narrationParagraphForElement(web.paragraphMap, 0));
    // Element 2 starts at the top of the screen; element 1 is above it.
    scrollTo(550);
    expect(visible()).toBe(narrationParagraphForElement(web.paragraphMap, 2));
    // Partway through element 2, with element 3 starting on screen.
    scrollTo(560);
    expect(visible()).toBe(narrationParagraphForElement(web.paragraphMap, 3));

    // Nothing reported while it's unchanged.
    const before = messages.length;
    scrollTo(565);
    expect(messages).toHaveLength(before);
  });

  it("narrates, numbers and highlights an article that replaces this one", () => {
    const next = "<p>Another article.</p><p>Its <i>second</i> paragraph.</p>";
    const before = messages.length;
    window.lionNarration?.replaceArticle('<header class="lr-header"><h1>Next</h1></header>' + next);

    const nextWeb = withEndOfArticle(htmlToClientNarration(next));
    expect(messages.slice(before)).toEqual([
      { type: "narration", paragraphs: splitNarrationParagraphs(nextWeb.narrationText) },
      // jsdom lays nothing out, so nothing is on screen.
      { type: "visible", paragraph: null },
    ]);
    const article = document.body.cloneNode(true) as HTMLElement;
    article.querySelector(".lr-header")?.remove();
    expect(article.innerHTML).toBe(processHtmlForHighlighting(next));

    window.lionNarration?.highlight(1, false);
    expect(document.querySelector(".lr-narrating")?.getAttribute("data-para-id")).toBe(
      `para-${nextWeb.paragraphMap[1].o}`
    );
  });

  it("keeps the article's text in place when its summary goes off", () => {
    const header = '<header class="lr-header"><h1>Title</h1></header>';
    const summary = '<aside class="lr-summary"><p>Summary</p></aside>';
    window.lionNarration?.replaceArticle(header + summary + ARTICLE);
    // jsdom lays nothing out: each element is 100px tall, under a 50px header and a 300px summary.
    let scrollY = 1000;
    const scrollBy = vi.spyOn(window, "scrollBy").mockImplementation(((_x: number, y: number) => {
      scrollY += y;
    }) as typeof window.scrollBy);
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element
    ) {
      const index = Number(this.getAttribute("data-para-id")?.slice("para-".length));
      const above = 50 + (document.querySelector(".lr-summary") ? 300 : 0);
      const top = above + index * 100 - scrollY;
      return { top, bottom: top + 100 } as DOMRect;
    });
    onTestFinished(() => {
      scrollBy.mockRestore();
      rect.mockRestore();
    });
    const onScreen = () =>
      Array.from(document.querySelectorAll("[data-para-id]")).map(
        (el) => el.getBoundingClientRect().top
      );
    const before = onScreen();

    window.lionNarration?.replaceArticle(header + ARTICLE, true);

    expect(onScreen()).toEqual(before);
  });

  it("reports the reader's position once the app says they moved, not for its own scrolling", () => {
    window.lionNarration?.replaceArticle(
      '<header class="lr-header"><h1>Title</h1></header>' + ARTICLE
    );
    // jsdom lays nothing out: each element is 100px tall, under a 50px header.
    let scrollY = 0;
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element
    ) {
      const index = Number(this.getAttribute("data-para-id")?.slice("para-".length));
      const top = 50 + index * 100 - scrollY;
      return { top, bottom: top + 100 } as DOMRect;
    });
    const rects = vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (
      this: Element
    ) {
      return [this.getBoundingClientRect()] as unknown as DOMRectList;
    });
    onTestFinished(() => {
      rect.mockRestore();
      rects.mockRestore();
    });
    const scrollTo = (y: number) => {
      scrollY = y;
      document.dispatchEvent(new Event("scroll"));
    };
    const positions = () => messages.filter((m) => m.type === "position");
    // Each element's fingerprint is its text (all short here).
    const at = (element: number) => ({
      type: "position",
      element,
      fingerprint: document.querySelector(`[data-para-id="para-${element}"]`)?.textContent,
    });
    const before = positions().length;

    // The app moving the page (a volume-button page turn) is invisible to the page...
    scrollTo(250);
    expect(positions()).toHaveLength(before);

    // ...until it says the reader moved: element 2 is now first on screen.
    window.lionNarration?.readerMoved();
    expect(positions().slice(before)).toEqual([at(2)]);
    scrollTo(350);
    expect(positions().at(-1)).toEqual(at(3));
    // A saved position no longer moves a reader who has moved.
    expect(window.lionNarration?.restorePosition(0, "First paragraph.")).toBe(false);
  });
});
