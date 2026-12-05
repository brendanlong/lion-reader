/**
 * Paid plans through Stripe. Stripe is the source of truth for what a user
 * pays for: Checkout sells a plan, the customer portal changes or cancels it,
 * and every change reaches us as a webhook that re-reads the customer's
 * subscriptions ({@link syncCustomerBilling}) into `users.billing_plan`. We
 * never derive billing state from an event's payload, so events arriving late,
 * twice or out of order can't leave a wrong plan.
 */

import Stripe from "stripe";
import { and, eq, sql } from "drizzle-orm";
import { higherPlan, isPlanId, type PlanId } from "@/lib/plans";
import { logger } from "@/lib/logger";
import type { DbOrTx, Transaction } from "@/server/db";
import { users } from "@/server/db/schema";
import { billingConfig, readAppUrl } from "@/server/config/env";
import { errors } from "@/server/errors";
import { resetPlanQuotas } from "@/server/services/plans";

export const BILLING_INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

/**
 * The lookup keys of the prices on sale, which must match `terraform/stripe.tf`.
 * They only pick what Checkout sells: changing a price moves its key to the new
 * price, while existing subscribers keep paying the old one.
 */
const SALE_LOOKUP_KEYS: Record<BillingInterval, string> = {
  month: "paid_monthly",
  year: "paid_annual",
};

/**
 * The plan a price pays for, from its `plan` metadata, which (unlike its
 * lookup key) stays on a price that's no longer sold.
 */
function pricePlan(price: Stripe.Price): PlanId | null {
  const plan = price.metadata?.plan;
  return plan && isPlanId(plan) ? plan : null;
}

/**
 * Subscription statuses that keep the plan. `past_due` is included: Stripe
 * retries the payment, then cancels the subscription (another webhook) if it
 * never succeeds.
 */
const PAYING_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  "active",
  "trialing",
  "past_due",
]);

/** Where Checkout and the portal send the user back to: the Plan settings. */
const RETURN_PATH = "/settings?billing=done#plan";

let client: { key: string; baseUrl: string | undefined; stripe: Stripe } | undefined;

function getStripe(): Stripe {
  const key = billingConfig.secretKey;
  if (!billingConfig.enabled || !key) throw errors.billingNotConfigured();
  const baseUrl = billingConfig.apiBaseUrl;
  if (client?.key !== key || client.baseUrl !== baseUrl) {
    const url = baseUrl ? new URL(baseUrl) : undefined;
    client = {
      key,
      baseUrl,
      stripe: new Stripe(key, {
        ...(url && {
          host: url.hostname,
          port: url.port,
          protocol: url.protocol === "http:" ? "http" : "https",
        }),
      }),
    };
  }
  return client.stripe;
}

export interface PlanPrice {
  plan: PlanId;
  interval: BillingInterval;
  /** In the currency's smallest unit (cents). */
  unitAmount: number;
  currency: string;
}

export interface BillingStatus {
  /** Whether this server sells plans. */
  enabled: boolean;
  /** The plan the user pays for, if any. */
  billingPlan: PlanId | null;
  /** Whether the user has a Stripe customer, so the portal can show their invoices. */
  hasBillingAccount: boolean;
}

/** What the user pays for, from our copy; no call to Stripe. */
export async function getBillingStatus(db: DbOrTx, userId: string): Promise<BillingStatus> {
  const row = await getBillingRow(db, userId);
  return {
    enabled: billingConfig.enabled,
    billingPlan: row.billingPlan,
    hasBillingAccount: row.stripeCustomerId !== null,
  };
}

/** The prices on sale. */
export async function listPlanPrices(): Promise<PlanPrice[]> {
  const prices = await getStripe().prices.list({
    lookup_keys: Object.values(SALE_LOOKUP_KEYS),
    active: true,
  });
  return prices.data.flatMap((price) => {
    const interval = BILLING_INTERVALS.find((i) => SALE_LOOKUP_KEYS[i] === price.lookup_key);
    const plan = pricePlan(price);
    if (!interval || !plan || price.unit_amount === null) return [];
    return [{ plan, interval, unitAmount: price.unit_amount, currency: price.currency }];
  });
}

/**
 * Serializes a user's billing changes (checkout, account deletion) for the
 * rest of `tx`, and returns their Stripe customer as of then. Without it, two
 * tabs could each open a Checkout session, or an account could be deleted
 * while its first Checkout was creating a customer that would outlive it.
 */
export async function lockUserBilling(tx: Transaction, userId: string): Promise<string | null> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe-user:${userId}`}))`);
  const [row] = await tx
    .select({ stripeCustomerId: users.stripeCustomerId })
    .from(users)
    .where(eq(users.id, userId));
  return row?.stripeCustomerId ?? null;
}

async function getBillingRow(db: DbOrTx, userId: string) {
  const [row] = await db
    .select({
      email: users.email,
      stripeCustomerId: users.stripeCustomerId,
      billingPlan: users.billingPlan,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw errors.notFound("User");
  return row;
}

/** Creates the user's Stripe customer; the caller holds {@link lockUserBilling}. */
async function createCustomer(tx: Transaction, userId: string): Promise<string> {
  const { email } = await getBillingRow(tx, userId);
  const customer = await getStripe().customers.create({ email, metadata: { userId } });
  await tx.update(users).set({ stripeCustomerId: customer.id }).where(eq(users.id, userId));
  return customer.id;
}

/**
 * A Stripe Checkout URL for buying the plan at `interval`. Under the user's
 * billing lock, it asks Stripe (not our copy, which lags the webhook) whether
 * they already pay or have a first payment in progress, and expires their
 * other open Checkout sessions, so they can't be sold two subscriptions.
 * Refusals are thrown after the transaction, so the sync's update commits.
 */
export async function createCheckoutSession(
  db: DbOrTx,
  userId: string,
  interval: BillingInterval
): Promise<string> {
  const stripe = getStripe();
  const result = await db.transaction(async (tx) => {
    const existing = await lockUserBilling(tx, userId);
    if (existing) {
      const { plan, paymentPending } = await syncCustomerBilling(tx, existing);
      if (plan !== null) return { refused: errors.alreadySubscribed() };
      if (paymentPending) return { refused: errors.paymentPending() };
      for await (const open of stripe.checkout.sessions.list({
        customer: existing,
        status: "open",
      })) {
        await stripe.checkout.sessions.expire(open.id);
      }
    }

    const prices = await stripe.prices.list({
      lookup_keys: [SALE_LOOKUP_KEYS[interval]],
      active: true,
    });
    const price = prices.data[0];
    if (!price) throw errors.billingNotConfigured();

    const customer = existing ?? (await createCustomer(tx, userId));
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer,
      client_reference_id: userId,
      line_items: [{ price: price.id, quantity: 1 }],
      // Cards only: a bank debit can take days to fail, and a subscription is
      // active (and its plan granted) while its first payment is processing.
      allowed_payment_method_types: ["card", "link"],
      // Stripe Tax adds sales tax on top of the price (the prices are
      // tax-exclusive), from the billing address the customer enters, which
      // is saved to their customer so renewals are taxed the same way.
      automatic_tax: { enabled: true },
      customer_update: { address: "auto" },
      success_url: `${readAppUrl()}${RETURN_PATH}`,
      cancel_url: `${readAppUrl()}${RETURN_PATH}`,
    });
    if (!session.url) throw errors.internal("Stripe returned no Checkout URL");
    return { url: session.url };
  });
  if ("refused" in result) throw result.refused;
  return result.url;
}

/** A Stripe customer portal URL, where the user manages what they pay for. */
export async function createBillingPortalSession(db: DbOrTx, userId: string): Promise<string> {
  const stripe = getStripe();
  const { stripeCustomerId } = await getBillingRow(db, userId);
  if (!stripeCustomerId) throw errors.notFound("Billing account");
  const session = await stripe.billingPortal.sessions.create({
    customer: stripeCustomerId,
    return_url: `${readAppUrl()}${RETURN_PATH}`,
    ...(billingConfig.portalConfiguration && {
      configuration: billingConfig.portalConfiguration,
    }),
  });
  return session.url;
}

/** The highest plan among subscriptions that are still being paid for. */
function planFromSubscriptions(subscriptions: Stripe.Subscription[]): PlanId | null {
  let plan: PlanId | null = null;
  for (const subscription of subscriptions) {
    if (!PAYING_STATUSES.has(subscription.status)) continue;
    for (const item of subscription.items.data) {
      const itemPlan = pricePlan(item.price);
      if (!itemPlan) {
        logger.warn("Stripe subscription has a price with no plan", {
          subscriptionId: subscription.id,
          priceId: item.price.id,
        });
        continue;
      }
      plan = higherPlan(itemPlan, plan);
    }
  }
  return plan;
}

/**
 * Sets the plan a Stripe customer pays for from their subscriptions as Stripe
 * has them now, and returns it, and whether a subscription is waiting on its
 * first payment (`incomplete`, e.g. on 3D Secure). Syncs of one customer run one at a time, so the
 * one that read Stripe last writes last: otherwise a slow sync that read an
 * active subscription could overwrite a newer one that saw it cancelled, and
 * no later event would correct it. The lock is advisory rather than on the
 * user's row, which the unread-count triggers also lock.
 */
async function syncCustomerBilling(
  db: DbOrTx,
  customerId: string
): Promise<{ plan: PlanId | null; paymentPending: boolean }> {
  const { plan, paymentPending, changed } = await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe-customer:${customerId}`}))`
    );
    const subscriptions: Stripe.Subscription[] = [];
    for await (const subscription of getStripe().subscriptions.list({
      customer: customerId,
      status: "all",
    })) {
      subscriptions.push(subscription);
    }
    const plan = planFromSubscriptions(subscriptions);
    const paymentPending = subscriptions.some((s) => s.status === "incomplete");
    const changed = await tx
      .update(users)
      .set({ billingPlan: plan, updatedAt: new Date() })
      .where(
        and(
          eq(users.stripeCustomerId, customerId),
          sql`${users.billingPlan} IS DISTINCT FROM ${plan}`
        )
      )
      .returning({ id: users.id });
    return { plan, paymentPending, changed };
  });
  for (const { id } of changed) {
    logger.info("Billing plan changed", { userId: id, plan });
    await resetPlanQuotas(id);
  }
  return { plan, paymentPending };
}

/** {@link syncCustomerBilling} for a user, e.g. when they return from Checkout. */
export async function syncUserBilling(db: DbOrTx, userId: string): Promise<void> {
  const { stripeCustomerId } = await getBillingRow(db, userId);
  if (stripeCustomerId) await syncCustomerBilling(db, stripeCustomerId);
}

/**
 * Verifies a Stripe webhook and syncs the customer it's about. Throws on a bad
 * signature. Events about anything but a subscription are ignored.
 */
export async function handleStripeWebhook(
  db: DbOrTx,
  payload: string,
  signature: string
): Promise<void> {
  const secret = billingConfig.webhookSecret;
  if (!secret) throw errors.billingNotConfigured();
  const event = getStripe().webhooks.constructEvent(payload, signature, secret);
  const subscription = event.data.object;
  if (subscription.object !== "subscription") return;
  const customer =
    typeof subscription.customer === "string" ? subscription.customer : subscription.customer.id;
  await syncCustomerBilling(db, customer);
}

/**
 * Deletes a Stripe customer, which cancels their subscriptions at once, so a
 * deleted account is never charged again. Throws when Stripe can't be reached
 * or billing has been turned off since, so the caller can keep the account.
 */
export async function deleteStripeCustomer(customerId: string): Promise<void> {
  try {
    await getStripe().customers.del(customerId);
  } catch (error) {
    const alreadyGone =
      error instanceof Stripe.errors.StripeInvalidRequestError && error.statusCode === 404;
    if (!alreadyGone) throw error;
  }
}
