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
import { annualSaving, formatPrice, PLAN_IDS, PLAN_NAMES, type PlanId } from "@/lib/plans";
import { PageLink } from "@/components/ui/page-link";
import { Button } from "@/components/ui/button";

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
  const saving = monthly && annual ? annualSaving(monthly.unitAmount, annual.unitAmount) : null;
  const busy = checkout.isPending || portal.isPending;

  return (
    <div className="mt-4 space-y-3">
      {canUpgrade && (monthly || annual) && (
        <div className="space-y-2">
          <p className="ui-text-sm text-body">
            Upgrade to {PLAN_NAMES.paid} for higher limits and AI features on Lion Reader&apos;s
            keys. Prices are before sales tax, which is added at checkout where it applies.{" "}
            <PageLink href="/pricing" className="text-accent hover:text-accent-hover font-medium">
              Compare plans
            </PageLink>
          </p>
          <div className="flex flex-wrap gap-2">
            {annual && (
              <Button
                disabled={busy}
                loading={checkout.isPending && checkout.variables.interval === "year"}
                onClick={() => checkout.mutate({ interval: "year" })}
              >
                {formatPrice(annual.unitAmount, annual.currency)}/year
                {saving && ` (${saving})`}
              </Button>
            )}
            {monthly && (
              <Button
                variant="secondary"
                disabled={busy}
                loading={checkout.isPending && checkout.variables.interval === "month"}
                onClick={() => checkout.mutate({ interval: "month" })}
              >
                {formatPrice(monthly.unitAmount, monthly.currency)}/month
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
