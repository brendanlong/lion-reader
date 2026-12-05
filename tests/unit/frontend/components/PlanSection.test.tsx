/**
 * @vitest-environment jsdom
 */

/**
 * The account settings Plan section: usage is shown against the plan's limit,
 * a limit the plan doesn't have isn't shown as one, quotas show their rate, and
 * AI features the plan excludes say only the user's own key can be used. With
 * billing on, a user below the paid plan is offered it, and a user with a
 * Stripe account can manage it.
 */

import { describe, it, expect } from "vitest";
import { screen } from "@testing-library/react";
import { PlanSection } from "@/components/settings/pages/AccountSettingsContent";
import { renderWithTrpc } from "../../../utils/component-test-helpers";

type PlanId = "free" | "paid" | "unlimited";

const PRICES = [
  { plan: "paid", interval: "month", unitAmount: 600, currency: "usd" },
  { plan: "paid", interval: "year", unitAmount: 6000, currency: "usd" },
] as const;

/** Handlers for the billing procedures, with billing on unless `enabled` is false. */
function billing(
  options: {
    enabled?: boolean;
    billingPlan?: PlanId | null;
    hasBillingAccount?: boolean;
  } = {}
) {
  return {
    "billing.status": () => ({
      enabled: options.enabled ?? true,
      billingPlan: options.billingPlan ?? null,
      hasBillingAccount: options.hasBillingAccount ?? false,
    }),
    "billing.prices": () => PRICES,
  };
}

function planResponse(plan: PlanId, gifted = false) {
  return () => ({
    plan,
    gifted,
    limits: {
      maxSubscriptions: null,
      maxIngestAddresses: null,
      serverKeyRouting: "fastest",
      speechPriority: "high",
      quotas: {
        pageFetches: null,
        fileConversions: null,
        summaries: null,
        narrationTextProcessing: null,
        speechCharacters: null,
      },
    },
    serverKeyModels: null,
    usage: { subscriptions: 0, ingestAddresses: 0 },
  });
}

describe("PlanSection", () => {
  it("shows usage against each limit and each quota's rate", async () => {
    renderWithTrpc(<PlanSection />, {
      handlers: {
        ...billing({ enabled: false }),
        "users.me.plan": () => ({
          plan: "free",
          gifted: false,
          limits: {
            maxSubscriptions: 150,
            maxIngestAddresses: null,
            serverKeyRouting: "cheapest",
            speechPriority: "low",
            quotas: {
              pageFetches: { burst: 50, perDay: 200 },
              fileConversions: null,
              summaries: { burst: 3, perDay: 5 },
              narrationTextProcessing: "excluded",
              speechCharacters: null,
            },
          },
          serverKeyModels: null,
          usage: { subscriptions: 12, ingestAddresses: 3 },
        }),
      },
    });

    expect(await screen.findByText("Free")).toBeTruthy();
    expect(screen.getByText("12 of 150")).toBeTruthy();
    expect(screen.getByText("3 (no limit)")).toBeTruthy();
    expect(screen.getByText("200 a day, up to 50 at once")).toBeTruthy();
    expect(screen.getAllByText("No limit")).toHaveLength(2);
    expect(screen.getByText("5 a day, up to 3 at once")).toBeTruthy();
    // A feature the plan excludes works only on the user's own key.
    expect(screen.getByText("With your own API key only")).toBeTruthy();
  });

  it("offers a free user the paid plan, monthly or yearly", async () => {
    renderWithTrpc(<PlanSection />, {
      handlers: {
        ...billing(),
        "users.me.plan": planResponse("free"),
      },
    });

    expect(
      await screen.findByRole("button", { name: /\$60\/year \(2 months free\)/ })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /\$6\/month/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Manage billing" })).toBeNull();
  });

  // Each user has a Stripe account, so "Manage billing" showing proves the
  // billing status has loaded before the upgrade buttons are checked.
  it.each([
    ["a paying user", "paid", "paid"],
    ["a user granted the paid plan", "paid", null],
    ["a user granted the unlimited plan", "unlimited", null],
  ] as const)("doesn't offer %s an upgrade", async (_name, plan, billingPlan) => {
    renderWithTrpc(<PlanSection />, {
      handlers: {
        ...billing({ billingPlan, hasBillingAccount: true }),
        "users.me.plan": planResponse(plan),
      },
    });

    expect(await screen.findByRole("button", { name: "Manage billing" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /\/month/ })).toBeNull();
  });

  it("says when an admin gave the user their plan, and offers no upgrade", async () => {
    renderWithTrpc(<PlanSection />, {
      handlers: {
        ...billing({ hasBillingAccount: true }),
        "users.me.plan": planResponse("paid", true),
      },
    });

    expect(await screen.findByText(/given to you by Lion Reader/)).toBeTruthy();
    expect(await screen.findByRole("button", { name: "Manage billing" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /\/month/ })).toBeNull();
  });

  it("doesn't call a plan the user pays for a gift", async () => {
    renderWithTrpc(<PlanSection />, {
      handlers: {
        ...billing({ billingPlan: "paid", hasBillingAccount: true }),
        "users.me.plan": planResponse("paid"),
      },
    });

    expect(await screen.findByRole("button", { name: "Manage billing" })).toBeTruthy();
    expect(screen.queryByText(/given to you/)).toBeNull();
  });
});
