/**
 * Billing Router: buying and managing a paid plan through Stripe
 * (`services/billing.ts`). Session-only: these hand back Stripe URLs to send
 * the browser to.
 */

import { z } from "zod";
import { PLAN_IDS } from "@/lib/plans";
import {
  BILLING_INTERVALS,
  createBillingPortalSession,
  createCheckoutSession,
  getBillingStatus,
  listPlanPrices,
  syncUserBilling,
} from "@/server/services/billing";
import {
  confirmedProtectedProcedure,
  createTRPCRouter,
  expensiveConfirmedProtectedProcedure,
} from "../trpc";

const urlOutput = z.object({ url: z.string() });

export const billingRouter = createTRPCRouter({
  /** Whether this server sells plans, and what the user pays for now. */
  status: confirmedProtectedProcedure
    .output(
      z.object({
        enabled: z.boolean(),
        billingPlan: z.enum(PLAN_IDS).nullable(),
        hasBillingAccount: z.boolean(),
      })
    )
    .query(({ ctx }) => getBillingStatus(ctx.db, ctx.session.user.id)),

  /** The prices on sale, read from Stripe (rate-limited, as each call is one to Stripe). */
  prices: expensiveConfirmedProtectedProcedure
    .output(
      z.array(
        z.object({
          plan: z.enum(PLAN_IDS),
          interval: z.enum(BILLING_INTERVALS),
          unitAmount: z.number(),
          currency: z.string(),
        })
      )
    )
    .query(() => listPlanPrices()),

  /** A Stripe Checkout URL for buying the paid plan, billed every `interval`. */
  checkout: expensiveConfirmedProtectedProcedure
    .input(z.object({ interval: z.enum(BILLING_INTERVALS) }))
    .output(urlOutput)
    .mutation(async ({ ctx, input }) => ({
      url: await createCheckoutSession(ctx.db, ctx.session.user.id, input.interval),
    })),

  /** A Stripe customer portal URL, to change, cancel or see invoices. */
  portal: expensiveConfirmedProtectedProcedure.output(urlOutput).mutation(async ({ ctx }) => ({
    url: await createBillingPortalSession(ctx.db, ctx.session.user.id),
  })),

  /**
   * Re-reads what the user pays for from Stripe, for when they come back from
   * Checkout or the portal before Stripe's webhook has arrived.
   */
  sync: expensiveConfirmedProtectedProcedure.mutation(async ({ ctx }) => {
    await syncUserBilling(ctx.db, ctx.session.user.id);
  }),
});
