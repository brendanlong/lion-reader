// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { processHtmlForHighlighting } from "@/lib/narration/client-paragraph-ids";
import {
  READING_POSITION_FINGERPRINT_LENGTH,
  findReadingPositionElement,
  readingPositionAt,
} from "@/lib/narration/reading-position";

/** An article body as the reader renders it, numbered. */
function article(html: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = processHtmlForHighlighting(html);
  return root;
}

const ARTICLE =
  "<p>Intro paragraph.</p><h2>The middle</h2><p>Where   the reader\nstopped reading.</p>" +
  '<img src="chart.png" alt="A chart of sales"><p>The end.</p>';

describe("reading positions", () => {
  it("records an element's number and the start of its text, whitespace collapsed", () => {
    expect(readingPositionAt(article(ARTICLE), 2)).toEqual({
      element: 2,
      fingerprint: "Where the reader stopped reading.",
    });
  });

  it("keeps at most the fingerprint length of the text", () => {
    const long = "word ".repeat(50);
    const fingerprint = readingPositionAt(article(`<p>${long}</p>`), 0)?.fingerprint ?? "";
    expect(fingerprint).toHaveLength(READING_POSITION_FINGERPRINT_LENGTH);
    expect(long.startsWith(fingerprint)).toBe(true);
  });

  it("doesn't end a fingerprint in half an emoji", () => {
    const text = `${"a".repeat(READING_POSITION_FINGERPRINT_LENGTH - 1)}🦁 roars`;
    expect(readingPositionAt(article(`<p>${text}</p>`), 0)?.fingerprint).toBe(
      "a".repeat(READING_POSITION_FINGERPRINT_LENGTH - 1)
    );
  });

  it("names an image by its alt text", () => {
    expect(readingPositionAt(article(ARTICLE), 3)?.fingerprint).toBe("A chart of sales");
  });

  it("finds the element again in the same content", () => {
    const root = article(ARTICLE);
    const position = readingPositionAt(root, 2);
    expect(position && findReadingPositionElement(root, position)?.textContent).toBe(
      "Where   the reader\nstopped reading."
    );
  });

  it("finds the element by its text when the numbering has shifted", () => {
    const position = readingPositionAt(article(ARTICLE), 2);
    const updated = article(`<p>A new first paragraph.</p><p>Another.</p>${ARTICLE}`);
    const found = position && findReadingPositionElement(updated, position);
    expect(found?.getAttribute("data-para-id")).toBe("para-4");
  });

  it("finds the nearest match when the text repeats", () => {
    const repeated = article(
      "<p>Same.</p><p>Other.</p><p>Other.</p><p>Other.</p><p>Other.</p><p>Same.</p>"
    );
    const found = findReadingPositionElement(repeated, { element: 4, fingerprint: "Same." });
    expect(found?.getAttribute("data-para-id")).toBe("para-5");
  });

  it("finds a match below a number past the end of the content", () => {
    const found = findReadingPositionElement(article(ARTICLE), {
      element: 40,
      fingerprint: "Intro paragraph.",
    });
    expect(found?.getAttribute("data-para-id")).toBe("para-0");
  });

  it("finds nothing when no element's text matches", () => {
    expect(
      findReadingPositionElement(article(ARTICLE), { element: 2, fingerprint: "Gone." })
    ).toBeNull();
  });

  it("matches an element with no text only at its own number", () => {
    const root = article("<p>Text.</p><div></div><p>More.</p><div></div>");
    expect(
      findReadingPositionElement(root, { element: 3, fingerprint: "" })?.getAttribute(
        "data-para-id"
      )
    ).toBe("para-3");
    expect(findReadingPositionElement(root, { element: 2, fingerprint: "" })).toBeNull();
  });
});
