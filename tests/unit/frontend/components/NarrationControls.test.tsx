/**
 * @vitest-environment jsdom
 */

/**
 * Narration playback controls, driven through the real `useNarration` engine.
 *
 * Narration spans two index spaces and the controls are where they meet:
 * `state.currentParagraph` is a **DOM element** index (translated through the
 * paragraph map so highlighting lands on the right element), while
 * `state.totalParagraphs` counts **narration paragraphs** — the segments the
 * player actually speaks. The map is not the identity (one element can narrate
 * as several paragraphs, and an element can narrate as none), so the skip
 * bounds and the "X of Y" readout must use `state.currentNarrationParagraph`.
 *
 * These tests use the real hook, the real `ArticleNarrator`, and real HTML with
 * a deliberately non-identity paragraph map; the only stand-ins are the browser
 * primitives jsdom lacks (`speechSynthesis`, `SpeechSynthesisUtterance`).
 *
 * The player narrates one paragraph more than the article: the closing
 * "End of article.", which highlights no element.
 */

import { useRef, type ReactElement } from "react";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Mock } from "vitest";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { KeyboardShortcutsProvider } from "@/components/keyboard/KeyboardShortcutsProvider";
import { NarrationControlsImpl } from "@/components/narration/NarrationControls";
import { useNarration } from "@/components/narration/useNarration";
import { useEntryNarration } from "@/components/narration/useEntryNarration";
import { useNumberedHtml } from "@/components/entries/reader-paragraphs";
import { htmlToClientNarration } from "@/lib/narration/client-paragraph-ids";
import { END_OF_ARTICLE } from "@/lib/narration/paragraph-map";
import { renderWithTrpc, stubMemoryLocalStorage } from "../../../utils/component-test-helpers";

/**
 * Two `<p>` elements that each narrate as several paragraphs (`<br><br>` splits
 * one element's text) and two that narrate as none (they are still numbered as
 * highlight targets), so the map is `o = [0, 0, 2, 3, 3, 3, 5]` over 7 narration
 * paragraphs — the DOM index runs behind the narration index throughout.
 */
const SKEWED_HTML =
  "<p>Alpha<br><br>Beta</p>" +
  "<p></p>" +
  "<p>Gamma</p>" +
  "<p>Delta<br><br>Epsilon<br><br>Zeta</p>" +
  "<p></p>" +
  "<p>Eta</p>";

/**
 * The opposite skew: silent elements between spoken ones push the DOM index
 * *ahead* of the narration index (`o = [0, 3, 6]` over 3 narration paragraphs).
 */
const SPARSE_HTML = "<p>One</p><p></p><p></p><p>Two</p><p></p><p></p><p>Three</p>";

interface SpeechStub {
  speak: Mock;
  cancel: Mock;
  pause: Mock;
  resume: Mock;
  getVoices: Mock;
  onvoiceschanged: (() => void) | null;
}

let speech: SpeechStub;

beforeEach(() => {
  stubMemoryLocalStorage();
  localStorage.setItem("lion-reader-narration-settings", JSON.stringify({ provider: "browser" }));

  const voice = {
    voiceURI: "test-voice",
    name: "Test Voice",
    lang: "en-US",
    default: true,
    localService: true,
  };

  speech = {
    speak: vi.fn(),
    cancel: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    getVoices: vi.fn(() => [voice]),
    onvoiceschanged: null,
  };
  vi.stubGlobal("speechSynthesis", speech);
  vi.stubGlobal(
    "SpeechSynthesisUtterance",
    class {
      text: string;
      voice: unknown = null;
      rate = 1;
      pitch = 1;
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(text: string) {
        this.text = text;
      }
    }
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * The real wiring: the owner holds `useNarration` (it needs the DOM index for
 * highlighting) and hands the whole engine to the controls.
 */
function NarrationHarness({
  content,
  showFullContent = false,
}: {
  content: string;
  showFullContent?: boolean;
}) {
  const narration = useNarration({
    id: "entry-1",
    title: "Test article",
    feedTitle: "Test feed",
    content,
    showFullContent,
  });
  return <NarrationControlsImpl narration={narration} />;
}

function renderHarnessWith(harness: ReactElement) {
  return renderWithTrpc(harness, {
    wrapper: (children) => <KeyboardShortcutsProvider>{children}</KeyboardShortcutsProvider>,
  });
}

function renderHarness(content: string, showFullContent = false) {
  return renderHarnessWith(
    <NarrationHarness content={content} showFullContent={showFullContent} />
  );
}

/** Clicks "Listen" and waits for the first paragraph to be speaking. */
async function startNarration() {
  fireEvent.click(screen.getByRole("button", { name: "Listen" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument());
}

const nextButton = () => screen.getByRole("button", { name: "Next paragraph" });
const previousButton = () => screen.getByRole("button", { name: "Previous paragraph" });

describe("narration paragraph fixtures", () => {
  it("SKEWED_HTML narrates 7 paragraphs over a non-identity map", () => {
    const { narrationText, paragraphMap } = htmlToClientNarration(SKEWED_HTML);

    expect(narrationText.split("\n\n")).toEqual([
      "Alpha",
      "Beta",
      "Gamma",
      "Delta",
      "Epsilon",
      "Zeta",
      "Eta",
    ]);
    expect(paragraphMap.map((entry) => entry.o)).toEqual([0, 0, 2, 3, 3, 3, 5]);
  });

  it("SPARSE_HTML narrates 3 paragraphs whose DOM indices run ahead", () => {
    const { narrationText, paragraphMap } = htmlToClientNarration(SPARSE_HTML);

    expect(narrationText.split("\n\n")).toEqual(["One", "Two", "Three"]);
    expect(paragraphMap.map((entry) => entry.o)).toEqual([0, 3, 6]);
  });
});

describe("NarrationControls paragraph position", () => {
  it("counts narration paragraphs, not the DOM elements they highlight", async () => {
    renderHarness(SKEWED_HTML);
    await startNarration();

    // Narration paragraph 0 ("Alpha") — nothing before it.
    expect(screen.getByText("1/8")).toBeInTheDocument();
    expect(previousButton()).toBeDisabled();
    expect(nextButton()).toBeEnabled();

    // Narration paragraph 1 ("Beta") still highlights DOM element 0, so a
    // DOM-index comparison would call this the very first paragraph.
    fireEvent.click(nextButton());
    await waitFor(() => expect(screen.getByText("2/8")).toBeInTheDocument());
    expect(previousButton()).toBeEnabled();
  });

  it("keeps Next live until the end of the article", async () => {
    renderHarness(SKEWED_HTML);
    await startNarration();

    // Through narration paragraph 6 ("Eta"), the article's last, which
    // highlights DOM element 5.
    for (let i = 1; i < 7; i++) {
      fireEvent.click(nextButton());
      await waitFor(() => expect(screen.getByText(`${i + 1}/8`)).toBeInTheDocument());
      expect(nextButton()).toBeEnabled();
    }

    fireEvent.click(nextButton());
    await waitFor(() => expect(screen.getByText("8/8")).toBeInTheDocument());
    expect(nextButton()).toBeDisabled();
    expect(previousButton()).toBeEnabled();
    expect((speech.speak.mock.lastCall?.[0] as { text: string }).text).toBe(END_OF_ARTICLE);
  });

  it("does not disable Next early when DOM indices run ahead of narration ones", async () => {
    renderHarness(SPARSE_HTML);
    await startNarration();

    // Narration paragraph 1 ("Two") highlights DOM element 3, which is already
    // past the article's last narration index (2) — but "Three" is still to come.
    fireEvent.click(nextButton());
    await waitFor(() => expect(screen.getByText("2/4")).toBeInTheDocument());
    expect(nextButton()).toBeEnabled();

    fireEvent.click(nextButton());
    await waitFor(() => expect(screen.getByText("3/4")).toBeInTheDocument());
    expect(nextButton()).toBeEnabled();
  });

  it("enables [ once a narration paragraph has been played", async () => {
    renderHarness(SKEWED_HTML);
    await startNarration();

    fireEvent.keyDown(document, { key: "]", code: "BracketRight" });
    await waitFor(() => expect(screen.getByText("2/8")).toBeInTheDocument());

    // The DOM index is still 0 here, which would leave [ disabled.
    fireEvent.keyDown(document, { key: "[", code: "BracketLeft" });
    await waitFor(() => expect(screen.getByText("1/8")).toBeInTheDocument());
  });

  it("leaves the keyboard to an open dialog", async () => {
    renderHarness(SKEWED_HTML);
    await startNarration();
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);

    fireEvent.keyDown(document, { key: "]", code: "BracketRight" });
    fireEvent.keyDown(document, { key: "p", code: "KeyP" });
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.getByText("1/8")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    dialog.remove();
  });
});

describe("NarrationControls content variant switching", () => {
  it("stops speaking the old variant when the displayed variant changes", async () => {
    const { rerender } = renderHarness(SKEWED_HTML);
    await startNarration();
    expect(speech.speak).toHaveBeenCalledTimes(1);

    const cancelsBefore = speech.cancel.mock.calls.length;

    // Choosing the full content does not remount the entry (EntryContent is keyed
    // only by the entry id), so the hook has to stop the utterance itself.
    rerender(<NarrationHarness content={SKEWED_HTML} showFullContent={true} />);

    await waitFor(() => expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument());
    expect(speech.cancel.mock.calls.length).toBeGreaterThan(cancelsBefore);
    expect(speech.speak).toHaveBeenCalledTimes(1);
  });
});

describe("playFromElement", () => {
  function SeekHarness({ content, elementIndex }: { content: string; elementIndex: number }) {
    const narration = useNarration({
      id: "entry-1",
      title: "Test article",
      feedTitle: "Test feed",
      content,
    });
    return (
      <>
        <NarrationControlsImpl narration={narration} />
        <button onClick={() => narration.playFromElement(elementIndex)}>Seek</button>
      </>
    );
  }

  function renderSeekHarness(elementIndex: number) {
    return renderWithTrpc(<SeekHarness content={SKEWED_HTML} elementIndex={elementIndex} />, {
      wrapper: (children) => <KeyboardShortcutsProvider>{children}</KeyboardShortcutsProvider>,
    });
  }

  const lastSpoken = () => (speech.speak.mock.lastCall?.[0] as { text: string }).text;

  it("speaks from the first narration paragraph of the chosen element", async () => {
    renderSeekHarness(3);
    await startNarration();

    fireEvent.click(screen.getByRole("button", { name: "Seek" }));

    await waitFor(() => expect(screen.getByText("4/8")).toBeInTheDocument());
    expect(lastSpoken()).toBe("Delta");
  });

  it("skips ahead to the next narrated element when the chosen one is silent", async () => {
    renderSeekHarness(1);
    await startNarration();

    fireEvent.click(screen.getByRole("button", { name: "Seek" }));

    await waitFor(() => expect(screen.getByText("3/8")).toBeInTheDocument());
    expect(lastSpoken()).toBe("Gamma");
  });

  it("moves while paused, staying paused, and resumes from there", async () => {
    renderSeekHarness(5);
    await startNarration();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Seek" }));

    await waitFor(() => expect(screen.getByText("7/8")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Resume" })).toBeInTheDocument();
    expect(speech.speak).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument());
    expect(lastSpoken()).toBe("Eta");
  });
});

describe("the narrated article's HTML", () => {
  // jsdom has no layout; the view scrolls to the spoken paragraph.
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {};
  });
  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  function EntryHarness() {
    const contentRef = useRef<HTMLDivElement>(null);
    const contentHtml = useNumberedHtml(SPARSE_HTML);
    const narration = useEntryNarration({
      contentRef,
      articleId: "entry-1",
      title: "Test article",
      feedTitle: "Test feed",
      content: SPARSE_HTML,
      showFullContent: false,
      showOriginal: false,
    });
    return (
      <>
        {narration.engine}
        {narration.controls}
        <div
          ref={contentRef}
          data-testid="article"
          dangerouslySetInnerHTML={{ __html: contentHtml ?? "" }}
        />
      </>
    );
  }

  it("is marked for highlighting and stays the same as narration starts and stops", async () => {
    renderHarnessWith(<EntryHarness />);
    const first = () => screen.getByTestId("article").firstElementChild;
    const before = first();
    expect(before?.getAttribute("data-para-id")).toBe("para-0");

    await waitFor(() => expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument());
    await startNarration();
    expect(first()).toBe(before);

    // Played to the end, which stops it.
    for (let i = 0; i < 10 && !screen.queryByRole("button", { name: "Listen" }); i++) {
      const utterance = speech.speak.mock.lastCall?.[0] as { onend: (() => void) | null };
      await act(async () => utterance.onend?.());
    }
    expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument();
    expect(first()).toBe(before);
  });
});

describe("playback-started telemetry", () => {
  function StopHarness() {
    const narration = useNarration({
      id: "entry-1",
      title: "Test article",
      feedTitle: "Test feed",
      content: SPARSE_HTML,
    });
    return (
      <>
        <NarrationControlsImpl narration={narration} />
        <button onClick={() => narration.stop()}>Stop</button>
      </>
    );
  }

  it("counts an article once, however often it's started again", async () => {
    const telemetry = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(() =>
      Promise.resolve(new Response(null, { status: 204 }))
    );
    vi.stubGlobal("fetch", telemetry);
    renderWithTrpc(<StopHarness />, {
      wrapper: (children) => <KeyboardShortcutsProvider>{children}</KeyboardShortcutsProvider>,
    });

    await startNarration();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument());
    await startNarration();

    const started = telemetry.mock.calls.filter(([, init]) =>
      String(init?.body).includes("narration_playback_started")
    );
    expect(started).toHaveLength(1);
  });
});

describe("ArticleNarrator at the ends of the article", () => {
  it("does nothing on previous at the first paragraph, or next at the last", async () => {
    const { ArticleNarrator } = await import("@/lib/narration/ArticleNarrator");
    const narrator = new ArticleNarrator();
    narrator.loadArticle("First.\n\nLast.");
    narrator.play();
    narrator.skipBackward();
    expect(narrator.getState()).toMatchObject({ status: "playing", currentParagraph: 0 });
    narrator.skipForward();
    narrator.skipForward();
    expect(narrator.getState()).toMatchObject({ status: "playing", currentParagraph: 1 });
    expect(speech.speak.mock.calls.map(([utterance]) => utterance.text)).toEqual([
      "First.",
      "Last.",
    ]);
  });
});

describe("cloud voice availability", () => {
  it("reads with built-in voices when the server lists no cloud voices", async () => {
    localStorage.setItem("lion-reader-narration-settings", JSON.stringify({ provider: "cloud" }));
    // So the browser could play cloud voices, and only the empty list rules them out.
    vi.stubGlobal(
      "MediaSource",
      class extends EventTarget {
        static isTypeSupported = () => true;
      }
    );
    const { callsFor } = renderWithTrpc(<NarrationHarness content={SKEWED_HTML} />, {
      handlers: {
        "narration.listVoiceModels": () => ({ models: [], defaultModelId: "" }),
      },
      wrapper: (children) => <KeyboardShortcutsProvider>{children}</KeyboardShortcutsProvider>,
    });
    await waitFor(() => expect(callsFor("narration.listVoiceModels")).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Listen" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Listen" }));
    await waitFor(() => expect(speech.speak).toHaveBeenCalledTimes(1));
  });

  it("holds Listen until it knows whether cloud voices are available", async () => {
    localStorage.setItem("lion-reader-narration-settings", JSON.stringify({ provider: "cloud" }));
    vi.stubGlobal(
      "MediaSource",
      class extends EventTarget {
        static isTypeSupported = () => true;
      }
    );
    let answer: (value: unknown) => void = () => {};
    const { callsFor } = renderWithTrpc(<NarrationHarness content={SKEWED_HTML} />, {
      handlers: {
        "narration.listVoiceModels": () => new Promise((resolve) => (answer = resolve)),
      },
      wrapper: (children) => <KeyboardShortcutsProvider>{children}</KeyboardShortcutsProvider>,
    });

    await waitFor(() => expect(callsFor("narration.listVoiceModels")).toHaveLength(1));
    expect(screen.getByRole("button", { name: "Listen" })).toBeDisabled();
    await act(async () => answer({ models: [], defaultModelId: "" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Listen" })).toBeEnabled());
  });
});

describe("a play the user moved on from", () => {
  it("doesn't start speaking once the browser's voices load after the entry closed", async () => {
    // No voices yet, so play waits for them.
    const listeners = new Set<() => void>();
    const voices = speech.getVoices();
    speech.getVoices.mockReturnValue([]);
    vi.stubGlobal("speechSynthesis", {
      ...speech,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    });
    const { unmount } = renderHarness(SKEWED_HTML);
    fireEvent.click(screen.getByRole("button", { name: "Listen" }));
    await waitFor(() => expect(listeners.size).toBeGreaterThan(0));

    unmount();
    speech.getVoices.mockReturnValue(voices);
    await act(async () => {
      for (const listener of [...listeners]) listener();
    });

    expect(speech.speak).not.toHaveBeenCalled();
  });
});
