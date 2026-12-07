/**
 * @vitest-environment jsdom
 */

import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ListenFromSelection } from "@/components/narration/ListenFromSelection";

// jsdom lays nothing out, and has no layout methods on Range.
beforeEach(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
});
afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

function setup() {
  const onListen = vi.fn();
  const contentRef = createRef<HTMLDivElement>();
  render(
    <>
      <p id="outside">Not the article.</p>
      <div ref={contentRef}>
        <p data-para-id="para-0">First paragraph.</p>
        <p data-para-id="para-1">
          Second <b>paragraph</b>.
        </p>
      </div>
      <ListenFromSelection contentRef={contentRef} onListen={onListen} />
    </>
  );
  return onListen;
}

function select(node: Node, start: number, end: number) {
  const range = document.createRange();
  range.setStart(node, start);
  range.setEnd(node, end);
  act(() => {
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
}

describe("ListenFromSelection", () => {
  it("narrates from the paragraph a selection in the article starts in", () => {
    const onListen = setup();
    expect(screen.queryByRole("button", { name: "Listen" })).toBeNull();

    select(document.querySelector("b")!.firstChild!, 1, 4);
    fireEvent.click(screen.getByRole("button", { name: "Listen" }));

    expect(onListen).toHaveBeenCalledWith(1);
    // The selection it acted on is done with, and the button with it.
    act(() => {
      document.dispatchEvent(new Event("selectionchange"));
    });
    expect(window.getSelection()?.isCollapsed).toBe(true);
    expect(screen.queryByRole("button", { name: "Listen" })).toBeNull();
  });

  it("offers nothing for a selection outside the article", () => {
    setup();
    select(document.getElementById("outside")!.firstChild!, 0, 3);
    expect(screen.queryByRole("button", { name: "Listen" })).toBeNull();
  });
});
