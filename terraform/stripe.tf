# Paid plans (src/server/services/billing.ts). Checkout sells the prices whose
# lookup_key is in SALE_LOOKUP_KEYS there, and a subscription gets the plan in
# its price's `plan` metadata. A price's amount can't change in Stripe: to
# change one, add a new price (with the same metadata) and transfer_lookup_key
# = true, which moves the key to it; existing subscribers keep the old price,
# and their plan, until moved.
#
# One setting is dashboard-only: README.md, "Stripe".

resource "stripe_product" "paid" {
  name        = "Lion Reader Paid"
  description = "Higher limits and AI features on Lion Reader's keys."
  # Software as a service for personal use (Stripe Tax).
  tax_code = "txcd_10103000"
}

resource "stripe_price" "paid_monthly" {
  product     = stripe_product.paid.id
  currency    = "usd"
  unit_amount = 600
  lookup_key  = "paid_monthly"
  metadata    = { plan = "paid" }
  # Tax is added on top (Checkout's automatic_tax). Can't change once set.
  tax_behavior = "exclusive"

  recurring {
    interval = "month"
  }
}

resource "stripe_price" "paid_annual" {
  product     = stripe_product.paid.id
  currency    = "usd"
  unit_amount = 6000
  lookup_key  = "paid_annual"
  metadata    = { plan = "paid" }
  # Tax is added on top (Checkout's automatic_tax). Can't change once set.
  tax_behavior = "exclusive"

  recurring {
    interval = "year"
  }
}

# The app re-reads the customer's subscriptions on any of these, so it needs
# no other events.
resource "stripe_webhook_endpoint" "app" {
  url = "https://${var.domain}/api/webhooks/stripe"
  enabled_events = [
    "customer.subscription.created",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "customer.subscription.paused",
    "customer.subscription.resumed",
  ]
}

# The app passes this to every portal session as STRIPE_PORTAL_CONFIGURATION.
resource "stripe_billing_portal_configuration" "app" {
  name               = "Lion Reader"
  default_return_url = "https://${var.domain}/settings?billing=done#plan"

  business_profile = {
    privacy_policy_url   = "https://${var.domain}/privacy"
    terms_of_service_url = "https://${var.domain}/terms"
  }

  features = {
    customer_update = {
      enabled         = true
      allowed_updates = ["email", "address"]
    }
    invoice_history = {
      enabled = true
    }
    payment_method_update = {
      enabled = true
    }
    # Cancelling keeps the plan to the end of the period already paid for.
    subscription_cancel = {
      enabled = true
      mode    = "at_period_end"
    }
    # Switching between monthly and annual billing.
    subscription_update = {
      enabled                 = true
      default_allowed_updates = ["price"]
      proration_behavior      = "create_prorations"
      products = [{
        product = stripe_product.paid.id
        prices  = [stripe_price.paid_monthly.id, stripe_price.paid_annual.id]
      }]
    }
  }
}
