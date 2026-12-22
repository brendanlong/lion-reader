-- Stamps subscriptions.updated_at from the database clock (migration 0199 says why).
-- Its own migration: creating a trigger locks the table (migrations/CLAUDE.md).
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS subscriptions_stamp_updated_at_trigger ON public.subscriptions;
CREATE TRIGGER subscriptions_stamp_updated_at_trigger BEFORE INSERT OR UPDATE OF updated_at ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.stamp_updated_at();
