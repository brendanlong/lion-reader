-- Paid plans through Stripe. `plan` stays the plan an admin (or signup)
-- granted; `billing_plan` is the plan the user's Stripe subscription pays for,
-- written only from Stripe's state. A user gets the higher of the two.
SET LOCAL lock_timeout = '5s';

ALTER TABLE users
  ADD COLUMN stripe_customer_id text CONSTRAINT users_stripe_customer_id_unique UNIQUE,
  ADD COLUMN billing_plan text
    CONSTRAINT users_billing_plan_known CHECK (billing_plan IN ('free', 'paid', 'unlimited'));
