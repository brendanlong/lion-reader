import { describe, it, expect } from "vitest";
import { autoScrollBlock } from "@/lib/narration/auto-scroll";

describe("autoScrollBlock", () => {
  it.each([
    ["all in view", { top: 100, bottom: 200 }, null],
    ["fitting, below the view", { top: 450, bottom: 550 }, "center"],
    ["fitting, above the view", { top: -50, bottom: 50 }, "center"],
    ["taller than the view, its top above it", { top: -300, bottom: 600 }, "start"],
    ["taller than the view, below it", { top: 400, bottom: 1300 }, "start"],
  ] as const)("%s", (_, box, block) => {
    expect(autoScrollBlock(box, 0, 500)).toBe(block);
  });
});
