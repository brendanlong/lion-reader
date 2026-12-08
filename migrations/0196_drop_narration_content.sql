-- Narration text cleanup is gone (#2431); the previous release neither reads
-- nor writes this table (#2430).
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS narration_content;
