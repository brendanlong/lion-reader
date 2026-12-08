-- Access tokens live about an hour and are reaped soon after, taking their
-- last_used_at with them, so a grant records its own. The ALTER holds
-- oauth_token_grants exclusively through the backfill, which only reads
-- oauth_access_tokens, so this locks one table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE oauth_token_grants ADD COLUMN IF NOT EXISTS last_used_at timestamptz;
--> statement-breakpoint
UPDATE oauth_token_grants g
SET last_used_at = t.last_used_at
FROM (
  SELECT grant_id, max(last_used_at) AS last_used_at
  FROM oauth_access_tokens
  WHERE last_used_at IS NOT NULL
  GROUP BY grant_id
) t
WHERE t.grant_id = g.id;
