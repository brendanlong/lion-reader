-- Feeds are their own fetch schedule (#2510); 0200 carried over what the jobs
-- still held.
SET LOCAL lock_timeout = '5s';

DELETE FROM jobs WHERE type = 'fetch_feed';
