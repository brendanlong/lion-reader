/**
 * @vitest-environment jsdom
 */

/**
 * The subscribe flow's discovery step: entering a site URL that isn't itself a
 * feed lists the feeds found on the page, and picking one must show its preview
 * on the FIRST click (a disabled query's `refetch()` re-runs the key from the
 * previous render, so the click used to be a visible no-op until repeated).
 */

import { PLAN_LIMITS } from "@/lib/plans";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { renderWithTrpc, type ProcedureHandlers } from "../../../utils/component-test-helpers";

// sonner's toast is a side-effecting singleton (renders a portal); stub it so
// tests assert on component behavior, not the toast implementation.
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

let searchParams = new URLSearchParams("");
vi.mock("next/navigation", () => ({
  useSearchParams: () => searchParams,
  usePathname: () => "/subscribe",
}));

const { SubscribeContent } = await import("@/components/subscribe/SubscribeContent");

const SITE_URL = "https://example.com/";
const FEED_URL = "https://example.com/feed.xml";
const OTHER_FEED_URL = "https://example.com/comments.xml";

/** A feed preview shaped like the `feeds.preview` output. */
function preview(url: string, title: string) {
  return {
    feed: {
      url,
      title,
      description: "A feed about things",
      siteUrl: "https://example.com",
      iconUrl: null,
      sampleEntries: [
        {
          guid: "e1",
          link: "https://example.com/1",
          title: "First post",
          author: null,
          summary: "Summary of the first post",
          pubDate: new Date("2024-06-01T00:00:00Z"),
        },
      ],
    },
  };
}

/** `users.me.plan` with `subscriptions` used of a `limit` (null: no limit). */
function planWith(subscriptions: number, limit: number | null) {
  return () => ({
    plan: "free",
    limits: { ...PLAN_LIMITS.free, maxSubscriptions: limit },
    serverKeyModels: null,
    usage: { subscriptions, ingestAddresses: 0 },
  });
}

/**
 * Handlers for the standard flow: the site URL lists two feeds, and previewing
 * either of them succeeds.
 */
function discoveryHandlers(overrides: ProcedureHandlers = {}): ProcedureHandlers {
  return {
    "users.me.plan": planWith(0, null),
    "ingestAddresses.list": () => ({ enabled: false, items: [] }),
    "feeds.preview": (input: never) => {
      const { url } = input as { url: string };
      if (url === FEED_URL) return preview(FEED_URL, "Example Blog");
      if (url === OTHER_FEED_URL) return preview(OTHER_FEED_URL, "Example Comments");
      throw new Error(`Unexpected preview of ${url}`);
    },
    "feeds.discover": () => ({
      feeds: [
        { url: FEED_URL, type: "rss", title: "Example Blog" },
        { url: OTHER_FEED_URL, type: "atom", title: "Example Comments" },
      ],
      feedBuilderUrl: null,
    }),
    ...overrides,
  };
}

/** Runs the input step through to the discovery list. */
async function reachDiscoveryStep(): Promise<void> {
  fireEvent.change(screen.getByLabelText(/feed url/i), { target: { value: SITE_URL } });
  fireEvent.click(screen.getByRole("button", { name: /preview feed/i }));
  await screen.findByRole("heading", { name: /we found 2 feeds on this site/i });
}

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  searchParams = new URLSearchParams("");
});

describe("SubscribeContent discovery step", () => {
  it("shows the feed preview on the first click of a discovered feed", async () => {
    const { callsFor } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers(),
    });

    await reachDiscoveryStep();

    fireEvent.click(screen.getByRole("button", { name: /Example Blog/ }));

    expect(await screen.findByRole("heading", { name: "Example Blog" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^subscribe$/i })).toBeInTheDocument();
    expect(screen.getByText(FEED_URL)).toBeInTheDocument();

    // Only the selected feed is previewed, never the page URL we started from.
    const previewCalls = callsFor("feeds.preview").map(
      (call) => (call.input as { url: string }).url
    );
    expect(previewCalls).toEqual([FEED_URL]);
  });

  it("previews the feed the user actually clicked when several were discovered", async () => {
    renderWithTrpc(<SubscribeContent />, { handlers: discoveryHandlers() });

    await reachDiscoveryStep();
    fireEvent.click(screen.getByRole("button", { name: /Example Comments/ }));

    expect(await screen.findByRole("heading", { name: "Example Comments" })).toBeInTheDocument();
  });

  it("surfaces an error and stays on the discovery list when the preview fails", async () => {
    renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({
        "feeds.preview": (input: never) => {
          const { url } = input as { url: string };
          if (url === FEED_URL) throw new Error("Feed server returned 500");
          throw new Error(`Unexpected preview of ${url}`);
        },
      }),
    });

    await reachDiscoveryStep();
    fireEvent.click(screen.getByRole("button", { name: /Example Blog/ }));

    expect(await screen.findByText("Feed server returned 500")).toBeInTheDocument();
    // Still on discovery, so the user can pick the other feed.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Example Comments/ })).toBeEnabled()
    );
  });
});

/** Enters `value` and presses Preview Feed. */
function submitUrl(value: string): void {
  fireEvent.change(screen.getByLabelText(/feed url/i), { target: { value } });
  fireEvent.click(screen.getByRole("button", { name: /preview feed/i }));
}

/** `feeds.discover` finding exactly `feeds`. */
function discoverFinding(...feeds: { url: string; type: string; title: string }[]) {
  return () => ({ feeds, feedBuilderUrl: null });
}

describe("SubscribeContent input step", () => {
  it("accepts a bare domain (#2505)", async () => {
    const { callsFor } = renderWithTrpc(<SubscribeContent />, { handlers: discoveryHandlers() });

    submitUrl("example.com");

    await screen.findByRole("heading", { name: /we found 2 feeds on this site/i });
    expect(callsFor("feeds.discover")).toHaveLength(1);
  });

  it("goes straight to the preview when the URL leads to one feed", async () => {
    const { callsFor } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({
        "feeds.discover": discoverFinding({ url: FEED_URL, type: "rss", title: "Example Blog" }),
      }),
    });

    submitUrl(SITE_URL);

    expect(await screen.findByRole("heading", { name: "Example Blog" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^subscribe$/i })).toBeInTheDocument();
    expect(callsFor("feeds.discover")).toHaveLength(1);
  });

  it("goes Back from a single feed's preview to the URL input, not an empty chooser", async () => {
    renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({
        "feeds.discover": discoverFinding({ url: FEED_URL, type: "rss", title: "Example Blog" }),
      }),
    });
    submitUrl(SITE_URL);
    await screen.findByRole("heading", { name: "Example Blog" });

    fireEvent.click(screen.getByRole("button", { name: /^back$/i }));

    expect(await screen.findByLabelText(/feed url/i)).toBeInTheDocument();
  });

  it("says so when the URL leads to no feed", async () => {
    const { callsFor } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({ "feeds.discover": discoverFinding() }),
    });

    submitUrl(SITE_URL);

    expect(await screen.findByText(/couldn't find any feeds/i)).toBeInTheDocument();
    expect(callsFor("feeds.preview")).toEqual([]);
  });

  it("shows a failed preview's error without discovering again", async () => {
    const { callsFor } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({
        "feeds.discover": discoverFinding({ url: FEED_URL, type: "rss", title: "Example Blog" }),
        "feeds.preview": () => {
          throw new Error("Failed to parse feed");
        },
      }),
    });

    submitUrl(SITE_URL);

    expect(await screen.findByText("Failed to parse feed")).toBeInTheDocument();
    expect(callsFor("feeds.discover")).toHaveLength(1);
  });
});

describe("SubscribeContent at the plan's subscription limit", () => {
  it("says so and disables the form before anything is entered", async () => {
    const { callsFor } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({ "users.me.plan": planWith(3, 3) }),
    });

    expect(await screen.findByText(/reached your plan's limit of 3/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/feed url/i)).toBeDisabled();
    expect(screen.getByRole("button", { name: /preview feed/i })).toBeDisabled();
    expect(callsFor("feeds.preview")).toEqual([]);
  });

  it("leaves the form enabled under the limit", async () => {
    renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({ "users.me.plan": planWith(2, 3) }),
    });

    // A shared URL previews only once the plan is known, so this waits for it.
    await reachDiscoveryStep();
    expect(screen.queryByText(/reached your plan's limit/i)).not.toBeInTheDocument();
  });

  it("doesn't preview a shared URL at the limit, saying why instead", async () => {
    searchParams = new URLSearchParams({ url: SITE_URL });
    const { callsFor } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({ "users.me.plan": planWith(3, 3) }),
    });

    expect(await screen.findByText(/reached your plan's limit of 3/i)).toBeInTheDocument();
    expect(callsFor("feeds.preview")).toEqual([]);
  });

  it("previews a shared URL under the limit", async () => {
    searchParams = new URLSearchParams({ url: SITE_URL });
    renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({ "users.me.plan": planWith(2, 3) }),
    });

    await screen.findByRole("heading", { name: /we found 2 feeds on this site/i });
  });
});

/** An `ingestAddresses.list` item for `token`. */
function ingestAddress(token: string, createdAt: string) {
  return {
    id: `id-${token}`,
    token,
    email: `${token}@ingest.example.com`,
    label: null,
    createdAt: new Date(createdAt),
  };
}

describe("SubscribeContent email address card", () => {
  it("shows the oldest address with a copy button", async () => {
    renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({
        // Newest first, as the server returns them.
        "ingestAddresses.list": () => ({
          enabled: true,
          items: [
            ingestAddress("newer", "2024-06-01T00:00:00Z"),
            ingestAddress("older", "2024-01-01T00:00:00Z"),
          ],
        }),
      }),
    });

    expect(await screen.findByText("older@ingest.example.com")).toBeInTheDocument();
    expect(screen.queryByText("newer@ingest.example.com")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /copy/i })).toBeInTheDocument();
  });

  it("creates an address when the user has none", async () => {
    let items: ReturnType<typeof ingestAddress>[] = [];
    const { callsFor } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers({
        "ingestAddresses.list": () => ({ enabled: true, items }),
        "ingestAddresses.create": () => {
          const address = ingestAddress("fresh", "2024-06-01T00:00:00Z");
          items = [address];
          return { address };
        },
      }),
    });

    fireEvent.click(await screen.findByRole("button", { name: /create an email address/i }));

    expect(await screen.findByText("fresh@ingest.example.com")).toBeInTheDocument();
    expect(callsFor("ingestAddresses.create")).toHaveLength(1);
  });

  it("is hidden when newsletters aren't set up on the server", async () => {
    const { callsFor, queryClient } = renderWithTrpc(<SubscribeContent />, {
      handlers: discoveryHandlers(),
    });

    await waitFor(() => {
      expect(callsFor("ingestAddresses.list")).toHaveLength(1);
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(screen.queryByText(/subscribe by email/i)).not.toBeInTheDocument();
  });
});
