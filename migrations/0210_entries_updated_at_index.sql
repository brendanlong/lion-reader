-- The search index sync's keyset (services/search-index-sync.ts). Production
-- builds it CONCURRENTLY by hand before this deploys (migrations/CLAUDE.md).
CREATE INDEX IF NOT EXISTS idx_entries_updated_at_id ON entries (updated_at, id);
