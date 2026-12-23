-- Stamps tags.updated_at and created_at from the database clock (migration 0199 says why).
-- Its own migration: creating a trigger locks the table (migrations/CLAUDE.md).
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS tags_stamp_change_times_trigger ON public.tags;
CREATE TRIGGER tags_stamp_change_times_trigger BEFORE INSERT OR UPDATE OF updated_at ON public.tags FOR EACH ROW EXECUTE FUNCTION public.stamp_change_times();
