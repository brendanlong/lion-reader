-- Contract step of #2504: per-poll stamps live in entry_sightings (migrations
-- 0203-0205), and the previous release no longer writes these columns.
-- Its own migration: these drops lock entries (migrations/CLAUDE.md).
SET LOCAL lock_timeout = '5s';

DROP TRIGGER entries_copy_sightings_insert_trigger ON public.entries;
DROP TRIGGER entries_copy_sightings_update_trigger ON public.entries;
DROP FUNCTION public.entries_copy_sightings();

ALTER TABLE public.entries
  DROP CONSTRAINT entries_last_seen_only_fetched,
  DROP COLUMN last_seen_at,
  DROP COLUMN pushed_at;
