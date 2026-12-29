-- Copies what the previous release still writes to entries.last_seen_at and
-- pushed_at into entry_sightings while it runs during the deploy. The next
-- release drops these triggers with the columns. 0205 backfills the rest.
-- Its own migration: creating a trigger locks entries (migrations/CLAUDE.md).
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.entries_copy_sightings() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  -- Copy only the column this write changed: the other one in entries is stale
  -- once the new release writes entry_sightings directly.
  INSERT INTO entry_sightings AS s (entry_id, feed_id, last_seen_at, pushed_at)
  VALUES (NEW.id, NEW.owner_feed_id, NEW.last_seen_at, NEW.pushed_at)
  ON CONFLICT (entry_id) DO UPDATE SET
    last_seen_at = CASE WHEN TG_OP = 'INSERT' OR OLD.last_seen_at IS DISTINCT FROM NEW.last_seen_at
                        THEN NEW.last_seen_at ELSE s.last_seen_at END,
    pushed_at = CASE WHEN TG_OP = 'INSERT' OR OLD.pushed_at IS DISTINCT FROM NEW.pushed_at
                     THEN NEW.pushed_at ELSE s.pushed_at END;
  RETURN NULL;
END;
$$;

CREATE TRIGGER entries_copy_sightings_insert_trigger AFTER INSERT ON public.entries
  FOR EACH ROW WHEN (NEW.last_seen_at IS NOT NULL OR NEW.pushed_at IS NOT NULL)
  EXECUTE FUNCTION public.entries_copy_sightings();

CREATE TRIGGER entries_copy_sightings_update_trigger AFTER UPDATE OF last_seen_at, pushed_at ON public.entries
  FOR EACH ROW WHEN (OLD.last_seen_at IS DISTINCT FROM NEW.last_seen_at OR OLD.pushed_at IS DISTINCT FROM NEW.pushed_at)
  EXECUTE FUNCTION public.entries_copy_sightings();
