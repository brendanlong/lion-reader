/**
 * @vitest-environment jsdom
 */

/**
 * Component integration tests for EntryContent.
 *
 * EntryContent fetches a single entry via `entries.get` (non-suspending query
 * with an inline fallback) and auto-marks it read as the mark-read setting
 * says. These tests drive the real tRPC wiring through the mock-link harness:
 *   - the entry title/content render from the `entries.get` response,
 *   - the entry is auto-marked read via `entries.markRead` (on open, once
 *     finished, or never),
 *   - a query error surfaces via the ErrorBoundary.
 */

import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import { getLocalDb } from "@/lib/local-db/local-db";
import { patchServerEntryMetadata } from "@/lib/local-db/entries";
import { EntryContent } from "@/components/entries/EntryContent";
import { AppearanceProvider } from "@/lib/appearance/AppearanceProvider";
import { KeyboardShortcutsProvider } from "@/components/keyboard/KeyboardShortcutsProvider";
import { EntryContentOptionsProvider } from "@/components/entries/EntryContentOptions";
import { useKeyboardShortcutsEnabled } from "@/lib/hooks/useKeyboardShortcutsEnabled";
import { useMarkReadOn, type MarkReadOn } from "@/lib/hooks/useMarkReadOn";
import { END_OF_ARTICLE } from "@/lib/narration/paragraph-map";
import {
  renderWithTrpc,
  stubMemoryLocalStorage,
  type ProcedureHandlers,
} from "../../../utils/component-test-helpers";
import { createSubscriptionRow, savedSubscriptionRow } from "../../../utils/cache-test-helpers";
import type { SubscriptionRow } from "@/lib/local-db/subscriptions";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

// EntryContentBody reads text styles from AppearanceProvider and narration
// controls from KeyboardShortcutsProvider; wrap every render in both.
function renderEntryContent(ui: React.ReactElement, handlers: ProcedureHandlers) {
  return renderWithTrpc(ui, {
    handlers,
    wrapper: (children) => (
      <AppearanceProvider>
        <KeyboardShortcutsProvider>{children}</KeyboardShortcutsProvider>
      </AppearanceProvider>
    ),
  });
}

/** A full entry as returned by `entries.get` (only the fields EntryContent reads). */
function createEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: "entry-1",
    subscriptionId: "sub-1",
    subscriptionIds: ["sub-1"],
    type: "web",
    url: "https://example.com/article",
    title: "The Great Article",
    author: "Jane Doe",
    summary: "A short summary.",
    publishedAt: new Date("2024-06-15T10:00:00Z"),
    fetchedAt: new Date("2024-06-15T11:00:00Z"),
    updatedAt: new Date("2024-06-15T11:00:00Z"),
    contentOriginal: "<p>Original body content here.</p>",
    contentCleaned: "<p>Cleaned body content here.</p>",
    read: false,
    starred: false,
    feedTitle: "Example Feed",
    feedUrl: "https://example.com/feed.xml",
    siteName: null,
    unsubscribeUrl: null,
    fetchFullContent: false,
    fullContentCleaned: null,
    fullContentFetchedAt: null,
    fullContentError: null,
    ...overrides,
  };
}

/** Handlers for the queries/mutations EntryContent issues on mount. */
function baseHandlers(overrides: ProcedureHandlers = {}): ProcedureHandlers {
  return {
    "entries.get": (input) => ({ entry: createEntry({ id: (input as { id: string }).id }) }),
    "summarization.isAvailable": () => ({ available: false }),
    "subscriptions.list": () => ({ items: [savedSubscriptionRow("saved-sub")] }),
    "entries.markRead": (input) => {
      const entries = (input as { entries: { id: string }[] }).entries;
      return {
        entries: entries.map((e) => ({
          id: e.id,
          read: true,
          starred: false,
          updatedAt: new Date("2024-06-15T12:00:00Z"),
        })),
        counts: {
          all: { unread: 0 },
          starred: { unread: 0 },
          saved: { unread: 0 },
          subscriptions: [],
          tags: [],
        },
      };
    },
    ...overrides,
  };
}

describe("EntryContent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMemoryLocalStorage();
  });

  it("renders the entry title and content from entries.get", async () => {
    renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());

    expect(await screen.findByRole("link", { name: "The Great Article" })).toBeInTheDocument();
    // The cleaned content is rendered (default when no show-original preference).
    expect(await screen.findByText("Cleaned body content here.")).toBeInTheDocument();
    // Source (feed title) is shown in the meta row.
    expect(screen.getByText("Example Feed")).toBeInTheDocument();
  });

  it("switches an entry with no full content between its cleaned and original versions", async () => {
    renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({ "entries.get": () => ({ entry: createEntry({ url: null }) }) })
    );

    fireEvent.click(await screen.findByRole("button", { name: "Article version: Cleaned up" }));
    fireEvent.click(screen.getByRole("button", { name: "Original", current: false }));
    expect(await screen.findByText("Original body content here.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Article version: Original" }));
    fireEvent.click(screen.getByRole("button", { name: "Cleaned up", current: false }));
    expect(await screen.findByText("Cleaned body content here.")).toBeInTheDocument();
  });

  it("choosing a feed version while full content shows turns the subscription's setting off", async () => {
    const { callsFor } = renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "entries.get": () => ({
          entry: createEntry({
            // Its own subscription: the choice of the original is remembered per subscription.
            subscriptionId: "sub-original",
            subscriptionIds: ["sub-original"],
            fetchFullContent: true,
            fullContentCleaned: "<p>Full body content here.</p>",
            fullContentFetchedAt: new Date("2024-06-15T11:30:00Z"),
          }),
        }),
        "subscriptions.update": (input) =>
          createSubscriptionRow(input as Partial<SubscriptionRow> & { id: string }),
      })
    );

    expect(await screen.findByText("Full body content here.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Article version: Full content" }));
    fireEvent.click(screen.getByRole("button", { name: "Original", current: false }));

    expect(await screen.findByText("Original body content here.")).toBeInTheDocument();
    expect(callsFor("subscriptions.update").map((call) => call.input)).toEqual([
      { id: "sub-original", fetchFullContent: false },
    ]);
  });

  it("choosing the full content again after it failed to fetch retries the fetch", async () => {
    const { callsFor } = renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "entries.get": () => ({
          entry: createEntry({
            contentOriginal: null,
            fetchFullContent: true,
            fullContentFetchedAt: new Date("2024-06-15T11:30:00Z"),
            fullContentError: "The site timed out",
          }),
        }),
        "entries.fetchFullContent": () => ({ success: false, error: "The site timed out" }),
      })
    );

    // Opening the entry tries once by itself.
    const failed = await screen.findByRole("button", {
      name: "Article version: Full content, couldn't be fetched",
    });
    await waitFor(() => expect(callsFor("entries.fetchFullContent")).toHaveLength(1));

    fireEvent.click(failed);
    const option = screen.getByRole("button", { name: "Full content", current: true });
    expect(option).toHaveAccessibleDescription(/The site timed out/);
    // With no original to tell it from, the feed's content goes by that name.
    expect(screen.getByRole("button", { name: "Feed content" })).toBeInTheDocument();
    fireEvent.click(option);

    await waitFor(() => expect(callsFor("entries.fetchFullContent")).toHaveLength(2));
    expect(callsFor("subscriptions.update")).toHaveLength(0);
  });

  it("links to the original from the action bar, and v opens it", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    onTestFinished(() => open.mockRestore());
    renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());

    const link = await screen.findByRole("link", { name: "Open original" });
    expect(link).toHaveAttribute("href", "https://example.com/article");
    expect(link).toHaveAttribute("target", "_blank");

    fireEvent.keyDown(document.body, { key: "v", code: "KeyV" });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][0]).toBe("https://example.com/article");
  });

  it("has no link to an original for an entry without a URL", async () => {
    renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({ "entries.get": () => ({ entry: createEntry({ url: null }) }) })
    );

    await screen.findByText("Cleaned body content here.");
    expect(screen.queryByRole("link", { name: "Open original" })).not.toBeInTheDocument();
  });

  it("requests the entry by the given id", async () => {
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-42" />, baseHandlers());

    await screen.findByRole("link", { name: "The Great Article" });

    const getCalls = callsFor("entries.get");
    expect(getCalls.some((c) => (c.input as { id: string }).id === "entry-42")).toBe(true);
  });

  it("auto-marks the entry as read on mount", async () => {
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());

    await screen.findByRole("link", { name: "The Great Article" });

    await vi.waitFor(() => {
      const markReadCalls = callsFor("entries.markRead");
      expect(markReadCalls).toHaveLength(1);
      expect(markReadCalls[0].input).toMatchObject({
        entries: [{ id: "entry-1" }],
        read: true,
      });
    });
  });

  it("still sends the mark-read for an entry that is already read (moves it up Recently Read)", async () => {
    const { callsFor } = renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "entries.get": (input) => ({
          entry: createEntry({ id: (input as { id: string }).id, read: true }),
        }),
      })
    );

    await screen.findByRole("link", { name: "The Great Article" });
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(1));
  });

  it.each([
    { enabled: true, markReadCalls: 2 },
    { enabled: false, markReadCalls: 1 },
  ])("m toggles read only while shortcuts are enabled ($enabled)", async (c) => {
    const { result: shortcutsSetting } = renderHook(() => useKeyboardShortcutsEnabled());
    act(() => shortcutsSetting.current.setEnabled(c.enabled));
    onTestFinished(() => shortcutsSetting.current.setEnabled(true));
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    await screen.findByRole("link", { name: "The Great Article" });
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(1));

    fireEvent.keyDown(document.body, { key: "m", code: "KeyM" });

    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(c.markReadCalls);
  });

  it("renders metadata from the local entry store, so a live rename shows in the open entry", async () => {
    const { queryClient } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    await screen.findByRole("link", { name: "The Great Article" });

    act(() => {
      patchServerEntryMetadata(
        getLocalDb(queryClient).entries,
        "entry-1",
        {
          title: "Renamed Article",
          author: "Jane Doe",
          summary: null,
          url: "https://example.com/article",
          publishedAt: new Date("2024-06-15T10:00:00Z"),
        },
        new Date("2024-06-15T12:00:00Z")
      );
    });

    expect(await screen.findByRole("link", { name: "Renamed Article" })).toBeInTheDocument();
  });

  it("prefetches the neighbours", async () => {
    const { callsFor } = renderEntryContent(
      <EntryContent entryId="entry-1" nextEntryId="entry-next" previousEntryId="entry-prev" />,
      baseHandlers()
    );

    await screen.findByRole("link", { name: "The Great Article" });

    await vi.waitFor(() => {
      const fetched = callsFor("entries.get").map((c) => (c.input as { id: string }).id);
      expect(fetched.sort()).toEqual(["entry-1", "entry-next", "entry-prev"]);
    });
  });

  it.each([
    ["a feed article", { type: "web", subscriptionId: "sub-1" }, {}, true],
    // Its origin is the saved subscription (#1846), which has no settings.
    ["a saved article", { type: "saved", subscriptionId: "saved-sub" }, {}, false],
    [
      "an entry the mount doesn't offer it for",
      { type: "web", subscriptionId: "sub-1" },
      { offersFullContent: (): boolean => false },
      false,
    ],
    // Or a visitor who turned it on elsewhere couldn't turn it off here.
    [
      "an entry the mount doesn't offer it for, with the setting on",
      {
        type: "web",
        subscriptionId: "sub-1",
        fetchFullContent: true,
        fullContentCleaned: "<p>Full body content here.</p>",
        fullContentFetchedAt: new Date("2024-06-15T11:30:00Z"),
      },
      { offersFullContent: (): boolean => false },
      true,
    ],
  ])("offers the full-content toggle for %s: %s", async (_label, fields, options, offered) => {
    renderEntryContent(
      <EntryContentOptionsProvider value={options}>
        <EntryContent entryId="entry-1" />
      </EntryContentOptionsProvider>,
      {
        ...baseHandlers(),
        "entries.get": () => ({ entry: createEntry(fields) }),
      }
    );
    await screen.findByText("The Great Article");
    fireEvent.click(screen.getByRole("button", { name: /^Article version/ }));
    expect(screen.queryByRole("button", { name: "Full content" }) !== null).toBe(offered);
  });

  it("shows the error fallback when entries.get fails", async () => {
    renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "entries.get": () => {
          throw new Error("Entry not found");
        },
      })
    );

    expect(await screen.findByText("Failed to load entry")).toBeInTheDocument();
  });
});

/** Sets the mark-read setting for one test. */
function setMarkReadOn(value: MarkReadOn) {
  const { result } = renderHook(() => useMarkReadOn());
  act(() => result.current[1](value));
  onTestFinished(() => act(() => result.current[1]("opened")));
}

/** IntersectionObservers whose targets the test moves into and out of view. */
function stubIntersectionObservers() {
  const observers = new Set<{ callback: IntersectionObserverCallback; targets: Set<Element> }>();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      private readonly entry: { callback: IntersectionObserverCallback; targets: Set<Element> };
      constructor(callback: IntersectionObserverCallback) {
        this.entry = { callback, targets: new Set() };
        observers.add(this.entry);
      }
      observe(target: Element) {
        this.entry.targets.add(target);
      }
      unobserve(target: Element) {
        this.entry.targets.delete(target);
      }
      disconnect() {
        observers.delete(this.entry);
      }
      takeRecords() {
        return [];
      }
    }
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  /** Every observed element after the article's content comes into view. */
  return function scrollToEnd() {
    const content = document.querySelector(".reader-prose")!;
    act(() => {
      for (const { callback, targets } of observers) {
        const after = [...targets].filter(
          (t) => content.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING
        );
        if (after.length === 0) continue;
        callback(
          after.map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry),
          {} as IntersectionObserver
        );
      }
    });
  };
}

describe("EntryContent mark-read setting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMemoryLocalStorage();
  });

  it("never marks the entry read by itself with Never", async () => {
    setMarkReadOn("never");
    const scrollToEnd = stubIntersectionObservers();
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    await screen.findByText("Cleaned body content here.");

    scrollToEnd();

    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(0);
  });

  it("marks the entry read once its end is on screen with Finished, and only once", async () => {
    setMarkReadOn("finished");
    const scrollToEnd = stubIntersectionObservers();
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    await screen.findByText("Cleaned body content here.");
    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(0);

    scrollToEnd();
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(1));
    expect(callsFor("entries.markRead")[0].input).toMatchObject({
      entries: [{ id: "entry-1" }],
      read: true,
    });

    // Marked unread, it stays unread when the end comes into view again.
    fireEvent.click(screen.getAllByRole("button", { name: "Mark as unread" })[0]);
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(2));
    scrollToEnd();
    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(2);
  });

  it("with Finished, marks nothing after the user sets the read state themselves", async () => {
    setMarkReadOn("finished");
    const scrollToEnd = stubIntersectionObservers();
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    await screen.findByText("Cleaned body content here.");
    fireEvent.click(screen.getAllByRole("button", { name: "Mark as read" })[0]);
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(1));
    fireEvent.click(screen.getAllByRole("button", { name: "Mark as unread" })[0]);
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(2));

    scrollToEnd();

    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(2);
  });

  it("with Finished, waits for an image in view to load before counting the end", async () => {
    setMarkReadOn("finished");
    const scrollToEnd = stubIntersectionObservers();
    const { callsFor } = renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "entries.get": () => ({
          entry: createEntry({
            contentCleaned:
              '<p>Cleaned body content here.</p><img src="https://example.com/a.png">',
          }),
        }),
      })
    );
    await screen.findByText("Cleaned body content here.");
    const image = document.querySelector(".reader-prose img")!;
    let complete = false;
    Object.defineProperty(image, "complete", { get: () => complete });

    scrollToEnd();
    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(0);

    complete = true;
    act(() => {
      image.dispatchEvent(new Event("load"));
    });
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(1));
  });

  it("doesn't count the end as seen while the tab is in the background", async () => {
    setMarkReadOn("finished");
    const scrollToEnd = stubIntersectionObservers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    onTestFinished(() => visibility.mockRestore());
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    await screen.findByText("Cleaned body content here.");

    scrollToEnd();
    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(0);

    visibility.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(1));
  });
});

describe("EntryContent summaries", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMemoryLocalStorage();
  });

  /** An entry whose full content is fetched, so the toggle switches versions at once. */
  function summaryHandlers() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handlers = baseHandlers({
      "entries.get": () => ({
        entry: createEntry({
          fullContentCleaned: "<p>Full body content here.</p>",
          fullContentFetchedAt: new Date("2024-06-15T11:30:00Z"),
        }),
      }),
      "summarization.isAvailable": () => ({ available: true }),
      "summarization.generate": async (input) => {
        await gate;
        const full = (input as { useFullContent?: boolean }).useFullContent;
        return {
          summary: `<p>${full ? "Full" : "Feed"} summary.</p>`,
          modelId: "test-model",
          generatedAt: null,
          settingsChanged: false,
        };
      },
      "subscriptions.update": (input) =>
        createSubscriptionRow(input as Partial<SubscriptionRow> & { id: string }),
    });
    return { handlers, release };
  }

  it("files a summary under the version it was requested for, not the one now shown", async () => {
    const { handlers, release } = summaryHandlers();
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, handlers);

    fireEvent.click(await screen.findByRole("button", { name: "Summarize" }));
    await waitFor(() => expect(callsFor("summarization.generate")).toHaveLength(1));
    expect(callsFor("summarization.generate")[0].input).toMatchObject({ useFullContent: false });

    fireEvent.click(screen.getByRole("button", { name: "Article version: Cleaned up" }));
    fireEvent.click(screen.getByRole("button", { name: "Full content", current: false }));
    expect(await screen.findByText("Full body content here.")).toBeInTheDocument();

    await act(async () => {
      release();
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Summarize" })).toBeEnabled());
    expect(screen.queryByText("Feed summary.")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Article version: Full content" }));
    fireEvent.click(screen.getByRole("button", { name: "Cleaned up", current: false }));
    expect(await screen.findByText("Feed summary.")).toBeInTheDocument();
  });
});

describe("EntryContent summary shortcut", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stubMemoryLocalStorage();
  });

  const pressShiftS = () =>
    fireEvent.keyDown(document.body, { key: "S", code: "KeyS", shiftKey: true });

  it("Shift+S summarizes, then hides and shows the summary, without starring", async () => {
    const { callsFor } = renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "summarization.isAvailable": () => ({ available: true }),
        "summarization.generate": () => ({
          summary: "<p>The summary.</p>",
          modelId: "test-model",
          generatedAt: null,
          settingsChanged: false,
        }),
      })
    );
    await screen.findByRole("button", { name: "Summarize" });

    pressShiftS();
    expect(await screen.findByText("The summary.")).toBeInTheDocument();

    pressShiftS();
    expect(screen.queryByText("The summary.")).not.toBeInTheDocument();
    pressShiftS();
    expect(screen.getByText("The summary.")).toBeInTheDocument();

    expect(callsFor("summarization.generate")).toHaveLength(1);
    expect(callsFor("entries.setStarred")).toHaveLength(0);
  });

  it("Shift+S does nothing where summaries aren't available", async () => {
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    await screen.findByText("Cleaned body content here.");

    pressShiftS();
    await act(async () => {});
    expect(callsFor("summarization.generate")).toHaveLength(0);
  });
});

describe("EntryContent click-to-seek narration", () => {
  let speak: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    stubMemoryLocalStorage();
    localStorage.setItem("lion-reader-narration-settings", JSON.stringify({ provider: "browser" }));
    speak = vi.fn();
    vi.stubGlobal("speechSynthesis", {
      speak,
      cancel: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      getVoices: vi.fn(() => [{ voiceURI: "v", name: "V", lang: "en-US", default: true }]),
      onvoiceschanged: null,
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class {
        text: string;
        constructor(text: string) {
          this.text = text;
        }
      }
    );
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.getSelection()?.removeAllRanges();
  });

  const lastSpoken = () => (speak.mock.lastCall?.[0] as { text: string }).text;

  async function renderArticle() {
    const handlers = baseHandlers({
      "entries.get": () => ({
        entry: createEntry({
          contentCleaned: '<p>First</p><p>Second has <a href="#x">a link</a></p><p>Third</p>',
        }),
      }),
    });
    renderEntryContent(<EntryContent entryId="entry-1" />, handlers);
    const listen = await screen.findByRole("button", { name: "Listen" });
    await waitFor(() => expect(listen).toBeEnabled());
    return within(document.querySelector(".reader-prose") as HTMLElement);
  }

  async function renderAndStartNarration() {
    const content = await renderArticle();
    fireEvent.click(screen.getByRole("button", { name: "Listen" }));
    await waitFor(() => expect(lastSpoken()).toBe("First"));
    return content;
  }

  /** The `data-para-id`s the highlight's styles pick out. */
  const highlighted = () =>
    Array.from(document.querySelectorAll("[data-para-id]"))
      .map((el) => el.getAttribute("data-para-id")!)
      .filter((id) =>
        Array.from(document.querySelectorAll("style")).some((style) =>
          style.innerHTML.includes(`"${id}"`)
        )
      );

  it("marks the entry read with Finished once narration has said all of its text", async () => {
    setMarkReadOn("finished");
    const { callsFor } = renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "entries.get": () => ({
          entry: createEntry({ contentCleaned: "<p>First</p><p>Last</p>" }),
        }),
      })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Listen" }));
    await waitFor(() => expect(lastSpoken()).toBe("First"));
    const finishUtterance = () =>
      act(() => (speak.mock.lastCall?.[0] as { onend: () => void }).onend());

    finishUtterance();
    await waitFor(() => expect(lastSpoken()).toBe("Last"));
    expect(callsFor("entries.markRead")).toHaveLength(0);

    finishUtterance();
    await waitFor(() => expect(lastSpoken()).toBe(END_OF_ARTICLE));
    await vi.waitFor(() => expect(callsFor("entries.markRead")).toHaveLength(1));
  });

  it("with Finished, doesn't count the end on screen while narration plays", async () => {
    setMarkReadOn("finished");
    const scrollToEnd = stubIntersectionObservers();
    const { callsFor } = renderEntryContent(<EntryContent entryId="entry-1" />, baseHandlers());
    fireEvent.click(await screen.findByRole("button", { name: "Listen" }));
    await waitFor(() => expect(speak).toHaveBeenCalled());

    scrollToEnd();
    await act(async () => {});
    expect(callsFor("entries.markRead")).toHaveLength(0);
  });

  it("turning the summary on goes to the top and pauses narration; off stays put", async () => {
    const scrollTo = vi.spyOn(Element.prototype, "scrollTo");
    onTestFinished(() => scrollTo.mockRestore());
    renderEntryContent(
      <EntryContent entryId="entry-1" />,
      baseHandlers({
        "entries.get": () => ({
          entry: createEntry({ contentCleaned: "<p>First</p><p>Second</p><p>Third</p>" }),
        }),
        "summarization.isAvailable": () => ({ available: true }),
        "summarization.generate": () => ({
          summary: "<p>The summary.</p>",
          modelId: "test-model",
          generatedAt: null,
          settingsChanged: false,
        }),
      })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Listen" }));
    await waitFor(() => expect(lastSpoken()).toBe("First"));
    act(() => (speak.mock.lastCall?.[0] as { onend: () => void }).onend());
    await waitFor(() => expect(lastSpoken()).toBe("Second"));

    fireEvent.click(screen.getByRole("button", { name: "Summarize" }));
    expect(await screen.findByText("The summary.")).toBeInTheDocument();
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }));
    const resume = screen.getByRole("button", { name: "Resume" });

    scrollTo.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Hide Summary" }));
    expect(screen.queryByText("The summary.")).not.toBeInTheDocument();
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Show Summary" }));
    expect(scrollTo).toHaveBeenCalledTimes(1);

    const spoken = speak.mock.calls.length;
    fireEvent.click(resume);
    await waitFor(() => expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument());
    expect(speechSynthesis.resume).toHaveBeenCalled();
    expect(speak.mock.calls.length).toBe(spoken);
  });

  it("narrates from the clicked paragraph", async () => {
    const content = await renderAndStartNarration();

    fireEvent.click(content.getByText("Third"));

    await waitFor(() => expect(lastSpoken()).toBe("Third"));
  });

  it("highlights a paragraph clicked before narration, and Listen starts there", async () => {
    const content = await renderArticle();
    const third = content.getByText("Third");

    fireEvent.click(third);
    expect(highlighted()).toEqual([third.getAttribute("data-para-id")]);
    expect(speak).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^Listen from/ }));
    await waitFor(() => expect(lastSpoken()).toBe("Third"));
    expect(speak).toHaveBeenCalledTimes(1);
  });

  it("clicking the highlighted paragraph again clears it, and Listen starts at the top", async () => {
    const content = await renderArticle();
    const third = content.getByText("Third");

    fireEvent.click(third);
    fireEvent.click(third);
    expect(highlighted()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Listen" }));
    await waitFor(() => expect(lastSpoken()).toBe("First"));
  });

  it("a double-click, as to select a word, leaves the highlight as it was", async () => {
    const content = await renderArticle();
    const first = content.getByText("First");
    const third = content.getByText("Third");
    // As a browser sends it: a single click, then the double.
    const doubleClick = (element: HTMLElement) => {
      fireEvent.click(element, { detail: 1 });
      fireEvent.click(element, { detail: 2 });
    };

    doubleClick(third);
    expect(highlighted()).toEqual([]);

    fireEvent.click(first);
    doubleClick(third);
    doubleClick(first);
    expect(highlighted()).toEqual([first.getAttribute("data-para-id")]);
  });

  it("the highlight is gone once narration has started from it and stopped", async () => {
    const content = await renderArticle();
    fireEvent.click(content.getByText("Third"));
    fireEvent.click(screen.getByRole("button", { name: /^Listen from/ }));
    await waitFor(() => expect(lastSpoken()).toBe("Third"));

    // Each utterance ends in turn, through the closing ones, until narration is over.
    await waitFor(() => {
      act(() => (speak.mock.lastCall?.[0] as { onend: () => void }).onend());
      expect(screen.getByRole("button", { name: "Listen" })).toBeInTheDocument();
    });
    expect(highlighted()).toEqual([]);
  });

  it("with highlighting turned off, a click before narration means nothing", async () => {
    localStorage.setItem(
      "lion-reader-narration-settings",
      JSON.stringify({ provider: "browser", highlightEnabled: false })
    );
    const content = await renderArticle();

    fireEvent.click(content.getByText("Third"));
    fireEvent.click(screen.getByRole("button", { name: "Listen" }));

    await waitFor(() => expect(lastSpoken()).toBe("First"));
  });

  it("does not seek when following a link", async () => {
    const content = await renderAndStartNarration();
    const calls = speak.mock.calls.length;

    fireEvent.click(content.getByText("a link"));

    expect(speak.mock.calls.length).toBe(calls);
  });

  it("does not seek on a multi-click or when dismissing a selection", async () => {
    const content = await renderAndStartNarration();
    const calls = speak.mock.calls.length;
    const third = content.getByText("Third");

    fireEvent.click(third, { detail: 2 });

    window.getSelection()?.selectAllChildren(content.getByText("First"));
    fireEvent.pointerDown(third);
    // The browser collapses the selection between pointerdown and click.
    window.getSelection()?.removeAllRanges();
    fireEvent.click(third);

    expect(speak.mock.calls.length).toBe(calls);
  });
});
