-- Feeds are their own fetch schedule (#2510, migration 0199), and the previous
-- release no longer reads fetch_feed jobs. The release before it did, and ran
-- alongside it during that deploy: its subscribes scheduled only the job and
-- kept a forced refresh only in the job's payload. Carry those over to the feed
-- before 0201 deletes the jobs.
SET LOCAL lock_timeout = '5s';

-- A request no fetch has run since: 0199 copied the older ones, which the
-- worker has since satisfied.
UPDATE feeds f
SET
  refresh_requested_at = (j.payload->>'forceReprocessRequestedAt')::timestamptz,
  next_fetch_at = LEAST(f.next_fetch_at, now())
FROM jobs j
WHERE j.type = 'fetch_feed'
  AND j.payload->>'feedId' = f.id::text
  AND f.refresh_requested_at IS NULL
  AND (j.payload->>'forceReprocessRequestedAt')::timestamptz
    > COALESCE(f.last_fetched_at, '-infinity');
--> statement-breakpoint
-- A subscribed feed is always scheduled.
UPDATE feeds f
SET next_fetch_at = now()
WHERE f.next_fetch_at IS NULL
  AND EXISTS (
    SELECT 1 FROM subscriptions s WHERE s.feed_id = f.id AND s.unsubscribed_at IS NULL
  );
