-- Stamp tombstones when they're written, not when their transaction began:
-- the search index sync reads tombstones older than every open transaction's
-- start (services/search-index-sync.ts), and a transaction appears in
-- pg_stat_activity just after its now() is taken.
SET LOCAL lock_timeout = '5s';

ALTER TABLE entry_tombstones ALTER COLUMN deleted_at SET DEFAULT clock_timestamp();
