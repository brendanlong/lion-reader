/**
 * Plans and prices: what Free and Paid include, from `PLAN_LIMITS` (the limits
 * the server enforces), and the prices on sale in Stripe.
 *
 * Static, like every `(public)` page, and re-rendered in the background at
 * most every {@link revalidate} seconds, so a price change in Stripe shows
 * within minutes without a Stripe call per visitor. The startup re-render
 * (`api/internal/revalidate-public`) replaces the build's copy, which has no
 * prices because the build has no Stripe key.
 */

import type { Metadata } from "next";
import {
  AI_PLAN_QUOTAS,
  annualSaving,
  formatPrice,
  formatQuotaLimit,
  PLAN_LIMITS,
  PLAN_NAMES,
  PLAN_QUOTAS,
  PLAN_QUOTA_NAMES,
  type PlanId,
  type PlanQuota,
} from "@/lib/plans";
import { billingConfig } from "@/server/config/env";
import { listPlanPrices } from "@/server/services/billing";
import { planServerKeyModels } from "@/server/services/server-key-models";
import { PageLink } from "@/components/ui/page-link";

export const revalidate = 300;

export const metadata: Metadata = {
  title: "Plans and Pricing - Lion Reader",
  description: "What Lion Reader's free and paid plans include, and what Paid costs.",
};

/** The plans anyone can have; Unlimited is only granted by an admin. */
const SHOWN_PLANS = ["free", "paid"] as const satisfies readonly PlanId[];

function formatLimit(limit: number | null): string {
  return limit === null ? "No limit" : limit.toLocaleString("en-US");
}

function quotaCell(plan: PlanId, quota: PlanQuota): string {
  const limit = PLAN_LIMITS[plan].quotas[quota];
  if (
    AI_PLAN_QUOTAS.has(quota) &&
    (limit === "excluded" || planServerKeyModels(plan)?.length === 0)
  ) {
    return "With your own API key";
  }
  return formatQuotaLimit(limit);
}

interface Row {
  label: string;
  cells: Record<(typeof SHOWN_PLANS)[number], string>;
}

function rows(): Row[] {
  const row = (label: string, cell: (plan: PlanId) => string): Row => ({
    label,
    cells: { free: cell("free"), paid: cell("paid") },
  });
  return [
    row("Subscriptions and collections", (plan) => formatLimit(PLAN_LIMITS[plan].maxSubscriptions)),
    row("Newsletter email addresses", (plan) => formatLimit(PLAN_LIMITS[plan].maxIngestAddresses)),
    ...PLAN_QUOTAS.map((quota) => row(PLAN_QUOTA_NAMES[quota], (plan) => quotaCell(plan, quota))),
    row("AI speed", (plan) =>
      PLAN_LIMITS[plan].serverKeyRouting === "fastest" ? "Fastest hosts" : "Standard"
    ),
    row("Cloud voices when busy", (plan) =>
      PLAN_LIMITS[plan].speechPriority === "high" ? "Priority" : "Standard"
    ),
  ];
}

async function paidPrice(): Promise<string | null> {
  if (!billingConfig.enabled) return null;
  const prices = (await listPlanPrices()).filter((price) => price.plan === "paid");
  const monthly = prices.find((price) => price.interval === "month");
  const annual = prices.find((price) => price.interval === "year");
  const parts = [
    monthly && `${formatPrice(monthly.unitAmount, monthly.currency)}/month`,
    annual &&
      `${formatPrice(annual.unitAmount, annual.currency)}/year` +
        (monthly && annualSaving(monthly.unitAmount, annual.unitAmount)
          ? ` (${annualSaving(monthly.unitAmount, annual.unitAmount)})`
          : ""),
  ].filter(Boolean);
  return parts.length > 0 ? `${parts.join(" or ")}, plus tax` : null;
}

export default async function PricingPage() {
  const price = await paidPrice();

  return (
    <div className="bg-canvas min-h-screen px-4 py-12">
      <main className="mx-auto max-w-3xl">
        <PageLink href="/" className="ui-text-sm text-muted hover:text-body">
          &larr; Back to Lion Reader
        </PageLink>
        <h1 className="text-body mt-4 text-3xl font-bold tracking-tight">Plans and pricing</h1>
        <p className="ui-text-base text-muted mt-2">
          Lion Reader is free to use. {PLAN_NAMES.paid} raises the limits and adds faster AI
          features on Lion Reader&apos;s keys.
        </p>

        <div className="border-edge mt-8 overflow-x-auto rounded-lg border">
          <table className="ui-text-sm w-full text-left">
            <thead className="bg-surface-muted">
              <tr>
                <th scope="col" className="text-muted px-4 py-3 font-medium">
                  <span className="sr-only">Feature</span>
                </th>
                {SHOWN_PLANS.map((plan) => (
                  <th key={plan} scope="col" className="text-body px-4 py-3 font-semibold">
                    {PLAN_NAMES[plan]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-edge divide-y">
              <tr>
                <th scope="row" className="text-muted px-4 py-3 font-medium">
                  Price
                </th>
                <td className="text-body px-4 py-3">Free</td>
                <td className="text-body px-4 py-3">{price ?? "See Settings"}</td>
              </tr>
              {rows().map(({ label, cells }) => (
                <tr key={label}>
                  <th scope="row" className="text-muted px-4 py-3 font-medium">
                    {label}
                  </th>
                  {SHOWN_PLANS.map((plan) => (
                    <td key={plan} className="text-body px-4 py-3 tabular-nums">
                      {cells[plan]}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="ui-text-sm text-muted mt-6 space-y-2">
          <p>
            Sales tax is added at checkout where it applies. Quotas refill through the day, so
            running out means a short wait, not a lockout until tomorrow. AI limits count only what
            runs on Lion Reader&apos;s keys; your own API keys aren&apos;t limited.
          </p>
          <p>
            Upgrade, change or cancel under{" "}
            <PageLink
              href="/settings#plan"
              className="text-accent hover:text-accent-hover font-medium"
            >
              Settings → Account → Plan
            </PageLink>
            . Billing terms are in the{" "}
            <PageLink
              href="/terms#paid-plans"
              className="text-accent hover:text-accent-hover font-medium"
            >
              Terms of Service
            </PageLink>
            .
          </p>
        </div>
      </main>
    </div>
  );
}
