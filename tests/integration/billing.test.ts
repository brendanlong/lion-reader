/**
 * Integration tests for paid plans through Stripe (`services/billing.ts`),
 * against a fake Stripe API: buying a plan, the webhook that syncs what a user
 * pays for, how that combines with an admin's grant, and account deletion.
 */

import { createServer, type Server } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { db } from "../../src/server/db";
import { users } from "../../src/server/db/schema";
import { createCaller } from "../../src/server/trpc/root";
import { getAppErrorCode } from "../../src/server/errors";
import { getUserPlanAccess, setUserPlan } from "../../src/server/services/plans";
import { deleteUser } from "../../src/server/services/users";
import { POST } from "../../src/app/api/webhooks/stripe/route";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { createAuthContext, createTestUser, deleteUsers } from "./helpers";

const WEBHOOK_SECRET = "whsec_test";

interface FakePrice {
  id: string;
  lookup_key: string | null;
  unit_amount: number;
  interval: string;
  /** The price's `plan` metadata. */
  plan?: string;
}

interface FakeSubscription {
  id: string;
  status: Stripe.Subscription.Status;
  price: FakePrice;
  cancelAtPeriodEnd?: boolean;
}

/** What the fake Stripe holds and saw. */
const stripeState = {
  customers: new Map<string, { email: string }>(),
  subscriptions: new Map<string, FakeSubscription[]>(),
  deletedCustomers: [] as string[],
  checkoutRequests: [] as URLSearchParams[],
  /** Open Checkout sessions, by id, with their customer. */
  openCheckouts: new Map<string, string>(),
  expiredCheckouts: [] as string[],
};

const PRICES: FakePrice[] = [
  {
    id: "price_monthly",
    lookup_key: "paid_monthly",
    unit_amount: 600,
    interval: "month",
    plan: "paid",
  },
  {
    id: "price_annual",
    lookup_key: "paid_annual",
    unit_amount: 6000,
    interval: "year",
    plan: "paid",
  },
];

function priceObject(price: FakePrice) {
  return {
    id: price.id,
    object: "price",
    active: true,
    currency: "usd",
    lookup_key: price.lookup_key,
    unit_amount: price.unit_amount,
    recurring: { interval: price.interval },
    metadata: price.plan ? { plan: price.plan } : {},
  };
}

function list(data: unknown[], url: string) {
  return { object: "list", data, has_more: false, url };
}

let server: Server;

function handle(method: string, path: string, params: URLSearchParams) {
  if (method === "GET" && path === "/v1/prices") {
    const keys = [...params.entries()]
      .filter(([key]) => key.startsWith("lookup_keys"))
      .map(([, value]) => value);
    return list(
      PRICES.filter((price) => price.lookup_key && keys.includes(price.lookup_key)).map(
        priceObject
      ),
      path
    );
  }
  if (method === "POST" && path === "/v1/customers") {
    const id = `cus_${generateUuidv7()}`;
    stripeState.customers.set(id, { email: params.get("email") ?? "" });
    return { id, object: "customer" };
  }
  const deleted = method === "DELETE" && path.match(/^\/v1\/customers\/(.+)$/);
  if (deleted) {
    const id = deleted[1];
    if (!stripeState.customers.delete(id)) return null;
    stripeState.deletedCustomers.push(id);
    return { id, object: "customer", deleted: true };
  }
  if (method === "POST" && path === "/v1/checkout/sessions") {
    stripeState.checkoutRequests.push(params);
    const id = `cs_${stripeState.checkoutRequests.length}`;
    stripeState.openCheckouts.set(id, params.get("customer") ?? "");
    return { id, object: "checkout.session", url: `https://checkout.test/${id}` };
  }
  if (method === "GET" && path === "/v1/checkout/sessions") {
    const open = [...stripeState.openCheckouts]
      .filter(([, customer]) => customer === params.get("customer"))
      .map(([id]) => ({ id, object: "checkout.session", status: "open" }));
    return list(open, path);
  }
  const expired = method === "POST" && path.match(/^\/v1\/checkout\/sessions\/(.+)\/expire$/);
  if (expired) {
    stripeState.openCheckouts.delete(expired[1]);
    stripeState.expiredCheckouts.push(expired[1]);
    return { id: expired[1], object: "checkout.session", status: "expired" };
  }
  if (method === "POST" && path === "/v1/billing_portal/sessions") {
    return {
      id: "bps_test",
      object: "billing_portal.session",
      url: `https://portal.test/${params.get("customer")}`,
    };
  }
  if (method === "GET" && path === "/v1/subscriptions") {
    const subscriptions = stripeState.subscriptions.get(params.get("customer") ?? "") ?? [];
    return list(
      subscriptions.map((subscription) => ({
        id: subscription.id,
        object: "subscription",
        status: subscription.status,
        cancel_at_period_end: subscription.cancelAtPeriodEnd ?? false,
        customer: params.get("customer"),
        items: list(
          [
            {
              id: `si_${subscription.id}`,
              object: "subscription_item",
              price: priceObject(subscription.price),
            },
          ],
          "/v1/subscription_items"
        ),
      })),
      path
    );
  }
  return null;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const params = new URLSearchParams(req.method === "GET" ? url.search : body);
      const result = handle(req.method ?? "GET", url.pathname, params);
      res.setHeader("content-type", "application/json");
      if (result === null) {
        res.statusCode = 404;
        res.end(
          JSON.stringify({
            error: { type: "invalid_request_error", code: "resource_missing", message: "No such" },
          })
        );
        return;
      }
      res.end(JSON.stringify(result));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function enableBilling(): void {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fake Stripe isn't listening");
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_fake");
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
  vi.stubEnv("STRIPE_API_BASE_URL", `http://127.0.0.1:${address.port}`);
}

beforeEach(() => {
  enableBilling();
  stripeState.customers.clear();
  stripeState.subscriptions.clear();
  stripeState.deletedCustomers.length = 0;
  stripeState.checkoutRequests.length = 0;
  stripeState.openCheckouts.clear();
  stripeState.expiredCheckouts.length = 0;
});

// Delete this file's users while the fake Stripe still answers: a user left
// with a Stripe customer can't be deleted with billing off, which is how other
// files on this worker clean up.
afterEach(async () => {
  enableBilling();
  await deleteUsers();
  vi.unstubAllEnvs();
});

async function callerFor(userId: string) {
  return createCaller(await createAuthContext(userId));
}

async function customerOf(userId: string): Promise<string> {
  const [row] = await db
    .select({ customer: users.stripeCustomerId })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.customer) throw new Error("User has no Stripe customer");
  return row.customer;
}

/** Sends the webhook Stripe sends when one of `customer`'s subscriptions changes. */
function sendSubscriptionWebhook(
  customer: string,
  options: { type?: string; secret?: string; object?: string } = {}
): Promise<Response> {
  const payload = JSON.stringify({
    id: "evt_test",
    object: "event",
    type: options.type ?? "customer.subscription.updated",
    // What the subscription looked like when the event was sent; the handler
    // must read its state from Stripe instead.
    data: {
      object: {
        id: "sub_test",
        object: options.object ?? "subscription",
        customer,
        status: "active",
        items: { data: [{ price: { lookup_key: "paid_monthly" } }] },
      },
    },
  });
  const signature = Stripe.webhooks.generateTestHeaderString({
    payload,
    secret: options.secret ?? WEBHOOK_SECRET,
  });
  return POST(
    new Request("http://localhost/api/webhooks/stripe", {
      method: "POST",
      headers: { "stripe-signature": signature },
      body: payload,
    })
  );
}

/** A user who went through Checkout and now has the given subscriptions. */
async function payingUser(
  subscriptions: FakeSubscription[],
  plan: "free" | "paid" | "unlimited" = "free"
): Promise<{ userId: string; customer: string }> {
  const userId = await createTestUser({ plan });
  await (await callerFor(userId)).billing.checkout({ interval: "month" });
  const customer = await customerOf(userId);
  stripeState.subscriptions.set(customer, subscriptions);
  return { userId, customer };
}

const active: FakeSubscription = { id: "sub_1", status: "active", price: PRICES[0] };

describe("billing", () => {
  it("offers the paid plan's prices, or nothing when billing is off", async () => {
    const caller = await callerFor(await createTestUser({ plan: "free" }));

    expect(await caller.billing.prices()).toEqual(
      expect.arrayContaining([
        { plan: "paid", interval: "month", unitAmount: 600, currency: "usd" },
        { plan: "paid", interval: "year", unitAmount: 6000, currency: "usd" },
      ])
    );
    expect((await caller.billing.status()).enabled).toBe(true);

    vi.stubEnv("STRIPE_SECRET_KEY", "");
    expect((await caller.billing.status()).enabled).toBe(false);
    await expect(caller.billing.checkout({ interval: "month" })).rejects.toSatisfy(
      (error) => getAppErrorCode(error) === "BILLING_NOT_CONFIGURED"
    );
  });

  it("checks out the chosen price for the user's one Stripe customer", async () => {
    const userId = await createTestUser({ plan: "free" });
    const caller = await callerFor(userId);

    expect((await caller.billing.checkout({ interval: "year" })).url).toBe(
      "https://checkout.test/cs_1"
    );
    // A second checkout (another tab) expires the first, so only one can be paid.
    await caller.billing.checkout({ interval: "month" });
    expect(stripeState.expiredCheckouts).toEqual(["cs_1"]);

    const customer = await customerOf(userId);
    expect([...stripeState.customers.keys()]).toEqual([customer]);
    const sessions = stripeState.checkoutRequests;
    expect(sessions.map((params) => params.get("customer"))).toEqual([customer, customer]);
    expect(sessions.map((params) => params.get("line_items[0][price]"))).toEqual([
      "price_annual",
      "price_monthly",
    ]);
    expect(sessions[0].get("client_reference_id")).toBe(userId);
    // Only payment methods that succeed or fail at once (no multi-day bank debits).
    const methods = [...sessions[0].entries()]
      .filter(([key]) => key.startsWith("allowed_payment_method_types"))
      .map(([, value]) => value);
    expect(methods.sort()).toEqual(["card", "link"]);
    // Sales tax added on top, from the billing address saved to the customer.
    expect(sessions[0].get("automatic_tax[enabled]")).toBe("true");
    expect(sessions[0].get("customer_update[address]")).toBe("auto");
  });

  it("leaves one customer and one open checkout when two start at once", async () => {
    const userId = await createTestUser({ plan: "free" });
    const caller = await callerFor(userId);

    await Promise.all([
      caller.billing.checkout({ interval: "year" }),
      caller.billing.checkout({ interval: "month" }),
    ]);

    expect([...stripeState.customers.keys()]).toEqual([await customerOf(userId)]);
    expect(stripeState.openCheckouts.size).toBe(1);
  });

  it("leaves no Stripe customer behind when the account is deleted during a first checkout", async () => {
    const userId = await createTestUser({ plan: "free" });
    const caller = await callerFor(userId);

    await Promise.allSettled([
      caller.billing.checkout({ interval: "month" }),
      deleteUser(db, userId),
    ]);

    expect(await db.select().from(users).where(eq(users.id, userId))).toEqual([]);
    expect(stripeState.customers.size).toBe(0);
  });

  it("gives the paid plan while a subscription is paid for, and takes it back when it ends", async () => {
    const { userId, customer } = await payingUser([active]);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("free");

    expect((await sendSubscriptionWebhook(customer)).status).toBe(200);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");
    expect(await (await callerFor(userId)).billing.status()).toMatchObject({
      billingPlan: "paid",
      hasBillingAccount: true,
    });

    // Stripe still retrying a failed renewal keeps the plan.
    stripeState.subscriptions.set(customer, [{ ...active, status: "past_due" }]);
    await sendSubscriptionWebhook(customer);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");

    stripeState.subscriptions.set(customer, [{ ...active, status: "canceled" }]);
    await sendSubscriptionWebhook(customer, { type: "customer.subscription.deleted" });
    expect((await getUserPlanAccess(db, userId)).plan).toBe("free");
  });

  it("reads the plan from Stripe, not the event, so a replayed event can't restore it", async () => {
    const { userId, customer } = await payingUser([active]);
    await sendSubscriptionWebhook(customer);
    stripeState.subscriptions.set(customer, [{ ...active, status: "canceled" }]);
    await sendSubscriptionWebhook(customer, { type: "customer.subscription.deleted" });

    await sendSubscriptionWebhook(customer, { type: "customer.subscription.created" });
    expect((await getUserPlanAccess(db, userId)).plan).toBe("free");
  });

  it("ignores subscriptions to prices with no plan", async () => {
    const { userId, customer } = await payingUser([
      {
        ...active,
        price: { ...PRICES[0], id: "price_other", lookup_key: "other", plan: undefined },
      },
    ]);
    await sendSubscriptionWebhook(customer);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("free");
  });

  it("keeps the plan for subscribers to a price that's no longer on sale", async () => {
    // Changing a price moves its lookup key to the new one; the old keeps its metadata.
    const { userId, customer } = await payingUser([
      { ...active, price: { ...PRICES[0], id: "price_old", lookup_key: null } },
    ]);
    await sendSubscriptionWebhook(customer);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");
  });

  it("keeps an admin's grant and billing apart: the user gets the higher", async () => {
    const { userId, customer } = await payingUser([active], "unlimited");
    await sendSubscriptionWebhook(customer);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("unlimited");

    await setUserPlan(db, userId, "free");
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");

    // Ending the subscription falls back to the grant, not past it.
    await setUserPlan(db, userId, "paid");
    stripeState.subscriptions.set(customer, []);
    await sendSubscriptionWebhook(customer);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");
  });

  it("won't sell a second subscription to someone already paying, even before the webhook", async () => {
    const { userId, customer } = await payingUser([active]);

    await expect(
      (await callerFor(userId)).billing.checkout({ interval: "year" })
    ).rejects.toSatisfy((error) => getAppErrorCode(error) === "ALREADY_SUBSCRIBED");
    // The check's sync is kept, so the plan shows without waiting for the webhook.
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");
    expect((await (await callerFor(userId)).billing.portal()).url).toBe(
      `https://portal.test/${customer}`
    );
  });

  it("won't start another checkout while a first payment is still in progress", async () => {
    const { userId } = await payingUser([{ ...active, status: "incomplete" }]);

    await expect(
      (await callerFor(userId)).billing.checkout({ interval: "year" })
    ).rejects.toSatisfy((error) => getAppErrorCode(error) === "PAYMENT_PENDING");
    expect((await getUserPlanAccess(db, userId)).plan).toBe("free");
  });

  it.each([
    ["active", "paid"],
    ["trialing", "paid"],
    // Stripe is still retrying a failed renewal.
    ["past_due", "paid"],
    ["incomplete", "free"],
    ["incomplete_expired", "free"],
    ["unpaid", "free"],
    ["paused", "free"],
    ["canceled", "free"],
  ] as const)("a %s subscription gives the %s plan", async (status, plan) => {
    const { userId, customer } = await payingUser([{ ...active, status }]);
    await sendSubscriptionWebhook(customer);
    expect((await getUserPlanAccess(db, userId)).plan).toBe(plan);
  });

  it("keeps the plan to the end of a period after cancelling", async () => {
    const { userId, customer } = await payingUser([{ ...active, cancelAtPeriodEnd: true }]);
    await sendSubscriptionWebhook(customer);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");
  });

  it("syncs when the user comes back from Stripe, before the webhook", async () => {
    const { userId } = await payingUser([active]);
    await (await callerFor(userId)).billing.sync();
    expect((await getUserPlanAccess(db, userId)).plan).toBe("paid");
  });

  it("rejects a webhook with a bad signature, and ignores events about anything else", async () => {
    const { userId, customer } = await payingUser([active]);

    expect((await sendSubscriptionWebhook(customer, { secret: "whsec_wrong" })).status).toBe(400);
    expect(
      (await sendSubscriptionWebhook(customer, { type: "invoice.paid", object: "invoice" })).status
    ).toBe(200);
    expect((await getUserPlanAccess(db, userId)).plan).toBe("free");

    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
    expect((await sendSubscriptionWebhook(customer)).status).toBe(404);
  });

  it("deletes the Stripe customer with the account, so it's never charged again", async () => {
    const { userId, customer } = await payingUser([active]);
    await deleteUser(db, userId);
    expect(stripeState.deletedCustomers).toEqual([customer]);

    // With billing turned off, the account stays rather than being deleted
    // while Stripe still bills it.
    const kept = await payingUser([active]);
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    await expect(deleteUser(db, kept.userId)).rejects.toSatisfy(
      (error) => getAppErrorCode(error) === "BILLING_NOT_CONFIGURED"
    );
    expect(await db.select().from(users).where(eq(users.id, kept.userId))).toHaveLength(1);
    enableBilling();

    // A customer already gone from Stripe doesn't block deleting the account.
    const other = await payingUser([active]);
    stripeState.customers.delete(other.customer);
    await deleteUser(db, other.userId);
    expect(await db.select().from(users).where(eq(users.id, other.userId))).toEqual([]);
  });
});
