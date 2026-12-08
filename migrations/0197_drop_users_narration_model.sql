-- Narration text cleanup is gone (#2431); the previous release neither reads
-- nor writes this column (#2430). Separate from 0196 so each migration locks
-- one table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE users DROP COLUMN IF EXISTS narration_model;
