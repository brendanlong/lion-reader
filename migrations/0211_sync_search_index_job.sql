-- Registers the sync_search_index singleton job.
SET LOCAL lock_timeout = '5s';

DROP INDEX jobs_singleton_type_unique;
CREATE UNIQUE INDEX jobs_singleton_type_unique ON jobs (type)
  WHERE type IN ('renew_websub', 'monitor_feed_health', 'cleanup',
                 'reconcile_membership_counters', 'backfill_getting_started',
                 'sync_search_index');
