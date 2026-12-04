"use client";

/**
 * Buying and managing a paid plan, in Settings → Plan. Checkout and the
 * customer portal are Stripe's pages; both send the user back with
 * `?billing=done`, which re-reads their plan from Stripe in case its webhook
 * hasn't arrived yet.
 */

import { useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { trpc } from "@/lib/trpc/client";
import { clientReplace } from "@/lib/navigation";
import { PLAN_IDS, PLAN_NAMES, type PlanId } from "@/lib/plans";
import { Button } from "@/components/ui/button";

type Interval = "month" | "year";

interface Price {
  plan: PlanId;
  interval: Interval;
  unitAmount: number;
  currency: string;
}

function formatAmount(price: Price): string {
  const amount = price.unitAmount / 100;
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: price.currency,
    minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  }).format(amount);
}

/** "2 months free" when a year costs that many months less than paying monthly. */
function annualSaving(monthly: Price | undefined, annual: Price): string | null {
  if (!monthly) return null;
  const months = Math.round(12 - annual.unitAmount / monthly.unitAmount);
  if (months <= 0) return null;
  return months === 1 ? "1 month free" : `${months} months free`;
}

function redirectTo(url: string): void {
  window.location.href = url;
}

/** Re-reads the plan from Stripe when the user comes back from it. */
export function BillingReturnSync() {
  const searchParams = useSearchParams();
  const returned = searchParams.get("billing") === "done";
  const utils = trpc.useUtils();
  const sync = trpc.billing.sync.useMutation({
    onSettled: () => {
      utils.users["me.plan"].invalidate();
      utils.billing.status.invalidate();
    },
    // Stripe's webhook still updates the plan; this only says it may lag.
    onError: (error) =>
      toast.error("Failed to update your plan from Stripe", {
        description: `${error.message} It should update within a few minutes.`,
      }),
  });
  const { mutate } = sync;

  useEffect(() => {
    if (!returned) return;
    mutate();
    clientReplace("/settings");
  }, [returned, mutate]);

  return null;
}

/** Upgrade buttons, or a link to manage billing; nothing when billing is off. */
export function BillingControls({ plan }: { plan: PlanId }) {
  const status = trpc.billing.status.useQuery();
  const canUpgrade =
    status.data?.enabled === true &&
    status.data.billingPlan === null &&
    PLAN_IDS.indexOf(plan) < PLAN_IDS.indexOf("paid");
  const prices = trpc.billing.prices.useQuery(undefined, { enabled: canUpgrade });
  const checkout = trpc.billing.checkout.useMutation({
    onSuccess: ({ url }) => redirectTo(url),
    onError: (error) => toast.error("Failed to start checkout", { description: error.message }),
  });
  const portal = trpc.billing.portal.useMutation({
    onSuccess: ({ url }) => redirectTo(url),
    onError: (error) => toast.error("Failed to open billing", { description: error.message }),
  });

  if (!status.data?.enabled) return null;

  const paidPrices = prices.data?.filter((price) => price.plan === "paid") ?? [];
  const monthly = paidPrices.find((price) => price.interval === "month");
  const annual = paidPrices.find((price) => price.interval === "year");
  const busy = checkout.isPending || portal.isPending;

  return (
    <div className="mt-4 space-y-3">
      {canUpgrade && (monthly || annual) && (
        <div className="space-y-2">
          <p className="ui-text-sm text-body">
            Upgrade to {PLAN_NAMES.paid} for higher limits and AI features on Lion Reader&apos;s
            keys.
          </p>
          <div className="flex flex-wrap gap-2">
            {annual && (
              <Button
                disabled={busy}
                loading={checkout.isPending && checkout.variables.interval === "year"}
                onClick={() => checkout.mutate({ interval: "year" })}
              >
                {formatAmount(annual)} a year
                {annualSaving(monthly, annual) && ` (${annualSaving(monthly, annual)})`}
              </Button>
            )}
            {monthly && (
              <Button
                variant="secondary"
                disabled={busy}
                loading={checkout.isPending && checkout.variables.interval === "month"}
                onClick={() => checkout.mutate({ interval: "month" })}
              >
                {formatAmount(monthly)} a month
              </Button>
            )}
          </div>
        </div>
      )}
      {canUpgrade && prices.error && (
        <p className="ui-text-sm text-danger">Failed to load prices: {prices.error.message}</p>
      )}
      {status.data.hasBillingAccount && (
        <Button
          variant="secondary"
          disabled={busy}
          loading={portal.isPending}
          onClick={() => portal.mutate()}
        >
          Manage billing
        </Button>
      )}
    </div>
  );
}
