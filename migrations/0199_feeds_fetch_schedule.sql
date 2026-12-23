-- The feed row becomes its own fetch schedule (#2510): the worker claims due
-- feeds from `feeds` instead of from their `fetch_feed` jobs. The ALTER holds
-- feeds exclusively through the backfill, which only reads jobs and
-- subscriptions, so this locks one table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE feeds
  ADD COLUMN IF NOT EXISTS fetch_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS refresh_requested_at timestamptz;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_feeds_next_fetch_at ON feeds (next_fetch_at);
--> statement-breakpoint
-- The job was the authoritative schedule, and its failure count also counted
-- runs that threw, which the feed's missed.
UPDATE feeds f
SET
  next_fetch_at = j.next_run_at,
  consecutive_failures = j.consecutive_failures,
  last_error = j.last_error,
  refresh_requested_at = (j.payload->>'forceReprocessRequestedAt')::timestamptz
FROM jobs j
WHERE j.type = 'fetch_feed'
  AND j.payload->>'feedId' = f.id::text;
--> statement-breakpoint
-- A feed without a job wasn't scheduled: retention had deleted the job of a
-- feed nobody subscribes to.
UPDATE feeds f
SET next_fetch_at = CASE
  WHEN EXISTS (
    SELECT 1 FROM subscriptions s WHERE s.feed_id = f.id AND s.unsubscribed_at IS NULL
  ) THEN COALESCE(f.next_fetch_at, now())
END
WHERE NOT EXISTS (
  SELECT 1 FROM jobs j WHERE j.type = 'fetch_feed' AND j.payload->>'feedId' = f.id::text
);
