/**
 * POST /api/webhooks/stripe: Stripe tells us a customer's subscriptions
 * changed (`handleStripeWebhook`).
 *
 * - 200: handled, or an event we don't need
 * - 400: bad signature (Stripe retries, but it won't verify later either)
 * - 404: billing isn't set up on this server
 * - 500: syncing failed; Stripe retries with backoff
 */

import Stripe from "stripe";
import { db } from "@/server/db";
import { billingConfig } from "@/server/config/env";
import { handleStripeWebhook } from "@/server/services/billing";
import { logger } from "@/lib/logger";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  if (!billingConfig.enabled) return new Response("Not Found", { status: 404 });

  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Missing Signature", { status: 400 });

  try {
    await handleStripeWebhook(db, await request.text(), signature);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeSignatureVerificationError) {
      logger.warn("Stripe webhook with a bad signature", { error: error.message });
      return new Response("Invalid Signature", { status: 400 });
    }
    logger.error("Stripe webhook failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return new Response("Internal Error", { status: 500 });
  }
  return new Response("OK", { status: 200 });
}
