/**
 * @vitest-environment jsdom
 *
 * /extension/connect's Connect click for an extension before 1.1.0, which
 * never retries the save that sent it here (#2210): the click saves that page,
 * then mints the token. A failed save is shown and hands nothing off, since
 * those extensions close the callback tab at once. The page load, the redirect
 * and a successful save end to end are `tests/e2e/extension-connect.spec.ts`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { TRPCClientError } from "@trpc/client";
import { ExtensionConnectClient } from "@/app/(spa)/extension/connect/client";
import { renderWithTrpc } from "../../../utils/component-test-helpers";

const PENDING = { url: "https://example.com/a", title: "A" };
const TOKEN_INFO = {
  id: "token-1",
  name: "Browser Extension",
  scopes: ["saved:write"],
  createdAt: new Date(),
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
};

const failingSave = (message: string) => () => {
  throw new TRPCClientError<never>(message);
};

let replace: ReturnType<typeof vi.fn>;
let originalLocation: Location;
beforeEach(() => {
  originalLocation = window.location;
  replace = vi.fn();
  Object.defineProperty(window, "location", { configurable: true, value: { replace } });
});
afterEach(() => {
  Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
});

function render(save: () => unknown) {
  return renderWithTrpc(
    <ExtensionConnectClient state="s1" email="me@example.com" pendingSave={PENDING} />,
    {
      handlers: {
        "saved.save": save,
        "apiTokens.create": () => ({ token: "tok", tokenInfo: TOKEN_INFO }),
      },
    }
  );
}

describe("ExtensionConnectClient with a pending save", () => {
  it("saves the page, then hands off the token saying what was saved", async () => {
    const { callsFor } = render(() => ({ article: { id: "entry-1", title: "Saved A" } }));
    expect(screen.getByText(PENDING.url)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(callsFor("saved.save")[0].input).toEqual({ url: PENDING.url, title: PENDING.title });
    expect(callsFor("apiTokens.create")).toHaveLength(1);
    const callback = new URL(replace.mock.calls[0][0] as string, "https://x");
    expect(callback.pathname).toBe("/extension/callback");
    expect(Object.fromEntries(callback.searchParams)).toEqual({
      status: "success",
      token: "tok",
      state: "s1",
      title: "Saved A",
    });
  });

  it("shows a failed save and mints nothing until the user chooses", async () => {
    const { callsFor } = render(failingSave("Page not found"));

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByText(/Couldn't save this page: Page not found/)).toBeInTheDocument();
    expect(callsFor("apiTokens.create")).toHaveLength(0);
    expect(replace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Connect without saving" }));

    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    const callback = new URL(replace.mock.calls[0][0] as string, "https://x");
    expect(callback.searchParams.get("token")).toBe("tok");
    expect(callback.searchParams.has("title")).toBe(false);
  });

  it("retries the save on Try again", async () => {
    let attempts = 0;
    const { callsFor } = render(() => {
      attempts += 1;
      if (attempts === 1) throw new TRPCClientError<never>("timeout");
      return { article: { id: "entry-1", title: "Saved A" } };
    });

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
    expect(callsFor("saved.save")).toHaveLength(2);
    expect(callsFor("apiTokens.create")).toHaveLength(1);
  });

  it("sends a private Google Doc to the save page, which handles the Google step", async () => {
    render(failingSave("NEEDS_DOCS_PERMISSION"));

    fireEvent.click(screen.getByRole("button", { name: "Connect" }));

    const link = await screen.findByRole("link", { name: "Save it on the save page" });
    expect(link).toHaveAttribute("href", `/save?url=${encodeURIComponent(PENDING.url)}`);
    expect(replace).not.toHaveBeenCalled();
  });
});
