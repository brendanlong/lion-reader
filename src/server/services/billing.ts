/**
 * Paid plans through Stripe. Stripe is the source of truth for what a user
 * pays for: Checkout sells a plan, the customer portal changes or cancels it,
 * and every change reaches us as a webhook that re-reads the customer's
 * subscriptions ({@link syncCustomerBilling}) into `users.billing_plan`. We
 * never derive billing state from an event's payload, so events arriving late,
 * twice or out of order can't leave a wrong plan.
 */

import Stripe from "stripe";
import { and, eq, isNull, sql } from "drizzle-orm";
import { higherPlan, type PlanId } from "@/lib/plans";
import { logger } from "@/lib/logger";
import type { DbOrTx } from "@/server/db";
import { users } from "@/server/db/schema";
import { billingConfig, readAppUrl } from "@/server/config/env";
import { errors } from "@/server/errors";
import { resetPlanQuotas } from "@/server/services/plans";

export const BILLING_INTERVALS = ["month", "year"] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

/**
 * The Stripe prices we sell, by lookup key, and the plan each pays for. The
 * keys must match `lookup_key` in `terraform/stripe.tf`.
 */
const PRICES: Record<string, { plan: PlanId; interval: BillingInterval }> = {
  paid_monthly: { plan: "paid", interval: "month" },
  paid_annual: { plan: "paid", interval: "year" },
};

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

export interface BillingOptions {
  /** What the user can buy; null when this server doesn't sell plans. */
  prices: PlanPrice[] | null;
  /** The plan the user pays for, if any. */
  billingPlan: PlanId | null;
  /** Whether the user has a Stripe customer, so the portal can show their invoices. */
  hasBillingAccount: boolean;
}

export async function getBillingOptions(db: DbOrTx, userId: string): Promise<BillingOptions> {
  const [prices, row] = await Promise.all([listPlanPrices(), getBillingRow(db, userId)]);
  return {
    prices,
    billingPlan: row.billingPlan,
    hasBillingAccount: row.stripeCustomerId !== null,
  };
}

async function listPlanPrices(): Promise<PlanPrice[] | null> {
  if (!billingConfig.enabled) return null;
  const prices = await getStripe().prices.list({
    lookup_keys: Object.keys(PRICES),
    active: true,
  });
  return prices.data.flatMap((price) => {
    const sold = price.lookup_key ? PRICES[price.lookup_key] : undefined;
    if (!sold || price.unit_amount === null) return [];
    return [{ ...sold, unitAmount: price.unit_amount, currency: price.currency }];
  });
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

/**
 * The user's Stripe customer, created on first use. The idempotency key makes
 * concurrent first uses get the same customer from Stripe.
 */
async function ensureCustomer(
  db: DbOrTx,
  userId: string,
  row: { email: string; stripeCustomerId: string | null }
): Promise<string> {
  if (row.stripeCustomerId) return row.stripeCustomerId;
  const customer = await getStripe().customers.create(
    { email: row.email, metadata: { userId } },
    { idempotencyKey: `create-customer:${userId}` }
  );
  await db
    .update(users)
    .set({ stripeCustomerId: customer.id })
    .where(and(eq(users.id, userId), isNull(users.stripeCustomerId)));
  return customer.id;
}

/**
 * A Stripe Checkout URL for buying the plan at `interval`. Asks Stripe, not our
 * copy, whether the user already pays, and expires their other open Checkout
 * sessions, so two tabs can't sell them two subscriptions.
 */
export async function createCheckoutSession(
  db: DbOrTx,
  userId: string,
  interval: BillingInterval
): Promise<string> {
  const stripe = getStripe();
  const row = await getBillingRow(db, userId);
  if (row.stripeCustomerId) {
    if ((await syncCustomerBilling(db, row.stripeCustomerId)) !== null) {
      throw errors.alreadySubscribed();
    }
    for await (const open of stripe.checkout.sessions.list({
      customer: row.stripeCustomerId,
      status: "open",
    })) {
      await stripe.checkout.sessions.expire(open.id);
    }
  }

  const lookupKey = Object.keys(PRICES).find((key) => PRICES[key].interval === interval);
  const prices = lookupKey
    ? await stripe.prices.list({ lookup_keys: [lookupKey], active: true })
    : undefined;
  const price = prices?.data[0];
  if (!price) throw errors.billingNotConfigured();

  const customer = await ensureCustomer(db, userId, row);
  const session = await stripe.checkout.sessions.create({
    mode: "subscription",
    customer,
    client_reference_id: userId,
    line_items: [{ price: price.id, quantity: 1 }],
    success_url: `${readAppUrl()}${RETURN_PATH}`,
    cancel_url: `${readAppUrl()}${RETURN_PATH}`,
  });
  if (!session.url) throw errors.internal("Stripe returned no Checkout URL");
  return session.url;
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
      const lookupKey = item.price.lookup_key;
      const sold = lookupKey ? PRICES[lookupKey] : undefined;
      if (!sold) {
        logger.warn("Stripe subscription has a price we don't sell", {
          subscriptionId: subscription.id,
          priceId: item.price.id,
        });
        continue;
      }
      plan = higherPlan(sold.plan, plan);
    }
  }
  return plan;
}

/**
 * Sets the plan a Stripe customer pays for from their subscriptions as Stripe
 * has them now, and returns it. Syncs of one customer run one at a time, so the
 * one that read Stripe last writes last: otherwise a slow sync that read an
 * active subscription could overwrite a newer one that saw it cancelled, and
 * no later event would correct it. The lock is advisory rather than on the
 * user's row, which the unread-count triggers also lock.
 */
async function syncCustomerBilling(db: DbOrTx, customerId: string): Promise<PlanId | null> {
  const { plan, changed } = await db.transaction(async (tx) => {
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
    return { plan, changed };
  });
  for (const { id } of changed) {
    logger.info("Billing plan changed", { userId: id, plan });
    await resetPlanQuotas(id);
  }
  return plan;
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
 * Deletes the user's Stripe customer, which cancels their subscriptions at
 * once, so a deleted account is never charged again. Throws, keeping the
 * account, when Stripe can't be reached or billing has been turned off since.
 */
export async function deleteStripeCustomer(db: DbOrTx, userId: string): Promise<void> {
  const { stripeCustomerId } = await getBillingRow(db, userId);
  if (!stripeCustomerId) return;
  try {
    await getStripe().customers.del(stripeCustomerId);
  } catch (error) {
    const alreadyGone =
      error instanceof Stripe.errors.StripeInvalidRequestError && error.statusCode === 404;
    if (!alreadyGone) throw error;
  }
  await db
    .update(users)
    .set({ stripeCustomerId: null, billingPlan: null, updatedAt: new Date() })
    .where(eq(users.id, userId));
}
