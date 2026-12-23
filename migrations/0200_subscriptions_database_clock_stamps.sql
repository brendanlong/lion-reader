-- Stamps subscriptions.updated_at, created_at and subscribed_at from the database clock (migration 0199 says why).
-- Its own migration: creating a trigger locks the table (migrations/CLAUDE.md).
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS subscriptions_stamp_change_times_trigger ON public.subscriptions;
CREATE TRIGGER subscriptions_stamp_change_times_trigger BEFORE INSERT OR UPDATE OF updated_at, subscribed_at ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.stamp_subscription_times();
