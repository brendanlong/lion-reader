// @vitest-environment jsdom
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { firstVisibleElement } from "@/lib/narration/seek-target";

/** Lays out `boxes` ([top, bottom] each, null for not rendered) as numbered elements. */
function layOut(boxes: ([number, number] | null)[]): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = boxes.map((_, i) => `<p data-para-id="para-${i}"></p>`).join("");
  const boxOf = (el: Element) => boxes[Number(el.getAttribute("data-para-id")?.slice(5))];
  const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element
  ) {
    const box = boxOf(this) ?? [0, 0];
    return { top: box[0], bottom: box[1] } as DOMRect;
  });
  const rects = vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function (
    this: Element
  ) {
    return (boxOf(this) ? [this.getBoundingClientRect()] : []) as unknown as DOMRectList;
  });
  onTestFinished(() => {
    rect.mockRestore();
    rects.mockRestore();
  });
  return root;
}

describe("firstVisibleElement", () => {
  it("skips elements that aren't rendered, but not an image yet to load", () => {
    expect(firstVisibleElement(layOut([null, [50, 80]]), 0, 500)).toBe(1);
    expect(
      firstVisibleElement(
        layOut([
          [20, 20],
          [50, 80],
        ]),
        0,
        500
      )
    ).toBe(0);
  });

  it("is the element filling the screen when none starts on it", () => {
    expect(
      firstVisibleElement(
        layOut([
          [-900, -100],
          [-80, 2000],
          [2010, 2040],
        ]),
        0,
        500
      )
    ).toBe(1);
  });

  it("is null with nothing on screen", () => {
    expect(firstVisibleElement(layOut([[600, 700]]), 0, 500)).toBeNull();
  });
});
