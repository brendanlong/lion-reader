-- Backfills entry_sightings from entries without locking it: a row 0204's
-- triggers already copied is at least as new as this snapshot, so it's kept.
INSERT INTO entry_sightings (entry_id, feed_id, last_seen_at, pushed_at)
SELECT id, owner_feed_id, last_seen_at, pushed_at FROM entries
WHERE type = 'web' AND (last_seen_at IS NOT NULL OR pushed_at IS NOT NULL)
ON CONFLICT (entry_id) DO NOTHING;
