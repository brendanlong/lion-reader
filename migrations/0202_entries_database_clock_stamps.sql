-- Stamps entries.updated_at and created_at from the database clock (migration 0199 says why).
-- It slows every UPDATE of entries, including each poll's last_seen_at update,
-- which it doesn't stamp (write.fanout_one measured about 2x); #2504 looks into moving those off.
-- Its own migration: creating a trigger locks the table (migrations/CLAUDE.md).
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS entries_stamp_change_times_trigger ON public.entries;
CREATE TRIGGER entries_stamp_change_times_trigger BEFORE INSERT OR UPDATE OF updated_at ON public.entries FOR EACH ROW EXECUTE FUNCTION public.stamp_change_times();
