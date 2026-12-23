-- Indexed the fetch_feed jobs 0201 deleted. In its own migration so the
-- delete's lock on jobs isn't upgraded to the drop's in one transaction.
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS idx_jobs_feed_id;
