// @vitest-environment jsdom
import { describe, it, expect, onTestFinished, vi } from "vitest";
import { firstVisibleElement } from "@/lib/narration/seek-target";

/** Lays out `boxes` ([top, bottom] each, null for not rendered) as numbered elements. */
function layOut(boxes: ([number, number] | null)[]): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = boxes.map((_, i) => `<p data-para-id="para-${i}"></p>`).join("");
  const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element
  ) {
    const box = boxes[Number(this.getAttribute("data-para-id")?.slice("para-".length))];
    return (
      box
        ? { top: box[0], bottom: box[1], width: 600, height: box[1] - box[0] }
        : { top: 0, bottom: 0, width: 0, height: 0 }
    ) as DOMRect;
  });
  onTestFinished(() => rect.mockRestore());
  return root;
}

describe("firstVisibleElement", () => {
  it("skips elements that aren't rendered", () => {
    expect(firstVisibleElement(layOut([null, [50, 80]]), 0, 500)).toBe(1);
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
