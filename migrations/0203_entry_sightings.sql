-- Per-poll bookkeeping for web entries, off the wide entries rows (#2504):
-- stamping last_seen_at on entries rewrote every row a poll saw and every one
-- of its indexes. feed_id lets currentEntryIdsSql range-scan without a join;
-- its FK to feeds (not entries) makes a feed delete one set-based cascade.
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.entry_sightings (
    entry_id uuid PRIMARY KEY,
    feed_id uuid NOT NULL REFERENCES public.feeds(id) ON DELETE CASCADE,
    last_seen_at timestamp with time zone,
    pushed_at timestamp with time zone
);

CREATE INDEX idx_entry_sightings_feed_last_seen ON public.entry_sightings (feed_id, last_seen_at);
CREATE INDEX idx_entry_sightings_feed_pushed ON public.entry_sightings (feed_id, pushed_at) WHERE pushed_at IS NOT NULL;
