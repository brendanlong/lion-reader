/**
 * @vitest-environment jsdom
 */

import { describe, expect, it } from "vitest";

import {
  FOOTNOTE_POPOVER_GAP,
  FOOTNOTE_POPOVER_MARGIN,
  cloneFootnote,
  findFootnote,
  placeFootnotePopover,
} from "@/lib/footnotes";

function render(html: string): HTMLElement {
  const container = document.createElement("div");
  container.innerHTML = html;
  document.body.replaceChildren(container);
  return container;
}

function marker(container: Element, selector = "a"): HTMLAnchorElement {
  const anchor = container.querySelector(selector);
  if (!(anchor instanceof HTMLAnchorElement)) throw new Error(`no anchor ${selector}`);
  return anchor;
}

function previewText(container: Element, selector = "a"): string | null {
  const note = findFootnote(marker(container, selector), container);
  if (!note) return null;
  const holder = document.createElement("div");
  holder.append(cloneFootnote(note, container));
  return holder.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

describe("findFootnote", () => {
  it.each([
    [
      "Pandoc / markdown-it",
      `<p>Text<sup class="footnote-ref"><a href="#fn1" id="fnref1">1</a></sup></p>
       <section class="footnotes"><ol><li id="fn1"><p>The note. <a href="#fnref1" class="footnote-backref">↩︎</a></p></li></ol></section>`,
    ],
    [
      "DPUB-ARIA",
      `<p>Text<a href="#n1" id="r1" role="doc-noteref">[1]</a></p>
       <aside id="n1" role="doc-footnote"><p>The note. <a href="#r1" role="doc-backlink">Back</a></p></aside>`,
    ],
    [
      "Substack",
      `<p>Text<a class="footnote-anchor" id="footnote-anchor-1" href="#footnote-1">1</a></p>
       <div class="footnote"><a id="footnote-1" href="#footnote-anchor-1" class="footnote-number">1</a><div class="footnote-content"><p>The note.</p></div></div>`,
    ],
    [
      "Wikipedia",
      `<p>Text<sup id="cite_ref-1" class="reference"><a href="#cite_note-1">[1]</a></sup></p>
       <ol class="references"><li id="cite_note-1"><span class="mw-cite-backlink"><a href="#cite_ref-1">^</a></span> <span class="reference-text">The note.</span></li></ol>`,
    ],
    [
      "LessWrong (CKEditor footnotes)",
      `<p>Text<span class="footnote-reference" role="doc-noteref" id="fnrefabc"><sup><a href="#fnabc">[1]</a></sup></span></p>
       <ol class="footnote-section footnotes"><li class="footnote-item" role="doc-endnote" id="fnabc"><span class="footnote-back-link"><sup><strong><a href="#fnrefabc">^</a></strong></sup></span><div class="footnote-content"><p>The note.</p></div></li></ol>`,
    ],
    [
      "a bare superscript link to an unmarked paragraph",
      `<p>Text<sup><a href="#note-one">1</a></sup></p><hr><p id="note-one">The note.</p>`,
    ],
    [
      "an old-style named anchor",
      `<p>Text<a href="#n1">*</a></p><p><a name="n1"></a>The note.</p>`,
    ],
  ])("previews the note, without its back-link: %s", (_, html) => {
    expect(previewText(render(html))).toBe("The note.");
  });

  it("finds an id needing escaping", () => {
    const container = render(
      `<p>Text<sup><a href="#fn%3A%221%22">1</a></sup></p><ol class="footnotes"><li id='fn:"1"'>The note.</li></ol>`
    );
    expect(previewText(container)).toBe("The note.");
  });

  it.each([
    [
      "a table-of-contents link to a heading",
      `<ul><li><a href="#intro">Introduction</a></li></ul><h2 id="intro">Introduction</h2><p>Body.</p>`,
    ],
    [
      "a table-of-contents link to a section",
      `<a href="#notes">Notes</a><section id="notes" class="footnotes"><ol><li>The note.</li></ol></section>`,
    ],
    [
      "a plain in-page link to an unmarked paragraph",
      `<p>See <a href="#later">the part below</a>.</p><p id="later">Later text.</p>`,
    ],
    [
      "a back-link (points up the page)",
      `<p id="ref">Text</p><ol class="footnotes"><li id="fn1">The note. <sup><a href="#ref">1</a></sup></li></ol>`,
    ],
    ["a missing target", `<p>Text<sup><a href="#nowhere">1</a></sup></p>`],
    ["a link to another page", `<p>Text<sup><a href="/other#fn1">1</a></sup></p><p id="fn1">x</p>`],
  ])("ignores %s", (_, html) => {
    expect(previewText(render(html))).toBeNull();
  });

  it("only looks inside the article, not elsewhere on the page", () => {
    const container = render(`<p>Text<sup><a href="#fn1">1</a></sup></p>`);
    const outside = document.createElement("ol");
    outside.innerHTML = `<li id="fn1" class="footnote">Someone else's note.</li>`;
    document.body.append(outside);
    expect(findFootnote(marker(container), container)).toBeNull();
  });
});

describe("cloneFootnote", () => {
  it("copies the note without ids, leaving the original untouched", () => {
    const container = render(
      `<p>Text<sup><a href="#fn1" id="r1">1</a></sup></p>
       <ol class="footnotes"><li id="fn1"><p id="inner">See <a href="https://example.com">a link</a>. <a href="#r1">↩</a></p></li></ol>`
    );
    const note = findFootnote(marker(container), container)!;
    const holder = document.createElement("div");
    holder.append(cloneFootnote(note, container));

    expect(holder.querySelector("[id]")).toBeNull();
    expect(holder.querySelector("a[href='https://example.com']")).not.toBeNull();
    expect(holder.querySelector("a[href='#r1']")).toBeNull();
    expect(container.querySelector("#fn1 a[href='#r1']")).not.toBeNull();
    expect(container.querySelector("#inner")).not.toBeNull();
  });

  it("keeps links to later notes (a note citing another note)", () => {
    const container = render(
      `<p>Text<sup><a href="#fn1" id="r1">1</a></sup></p>
       <ol class="footnotes"><li id="fn1">See note <a href="#fn2">2</a>.</li><li id="fn2">Second.</li></ol>`
    );
    const note = findFootnote(marker(container), container)!;
    const holder = document.createElement("div");
    holder.append(cloneFootnote(note, container));
    expect(holder.querySelector("a[href='#fn2']")).not.toBeNull();
  });
});

describe("placeFootnotePopover", () => {
  // The article's scroll area: below a 60px header, right of a 100px sidebar.
  const bounds = { top: 60, bottom: 600, left: 100, right: 900 };
  const size = { width: 200, height: 100 };
  const markerAt = (top: number, left: number) => ({
    top,
    bottom: top + 20,
    left,
    right: left + 10,
  });

  it("goes above the marker, over text already read, centered on it", () => {
    expect(placeFootnotePopover(markerAt(300, 500), size, bounds)).toEqual({
      top: 300 - FOOTNOTE_POPOVER_GAP - size.height,
      left: 505 - size.width / 2,
      maxHeight: 300 - FOOTNOTE_POPOVER_GAP - FOOTNOTE_POPOVER_MARGIN - bounds.top,
    });
  });

  it("goes below when it doesn't fit above and there's more room below", () => {
    // Too close to the header for the card to fit above it.
    const marker = markerAt(bounds.top + 50, 500);
    expect(placeFootnotePopover(marker, size, bounds)).toEqual(
      expect.objectContaining({
        top: marker.bottom + FOOTNOTE_POPOVER_GAP,
        maxHeight: bounds.bottom - FOOTNOTE_POPOVER_MARGIN - FOOTNOTE_POPOVER_GAP - marker.bottom,
      })
    );
  });

  it("caps a note too tall for either side to the room on the side it picks, without covering its marker", () => {
    const marker = markerAt(400, 500);
    const placed = placeFootnotePopover(marker, { width: 200, height: 2000 }, bounds);
    expect(placed.top).toBe(bounds.top + FOOTNOTE_POPOVER_MARGIN);
    expect(placed.top + placed.maxHeight).toBe(marker.top - FOOTNOTE_POPOVER_GAP);
  });

  it.each([
    ["left", bounds.left, bounds.left + FOOTNOTE_POPOVER_MARGIN],
    ["right", bounds.right - 5, bounds.right - FOOTNOTE_POPOVER_MARGIN - size.width],
  ])("stays inside the article area near its %s edge", (_, left, expected) => {
    expect(placeFootnotePopover(markerAt(300, left), size, bounds).left).toBe(expected);
  });
});
