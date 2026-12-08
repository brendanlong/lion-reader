-- Access tokens live about an hour and are reaped soon after, taking their
-- last_used_at with them, so a grant records its own. The ALTER holds
-- oauth_token_grants exclusively through the backfill, which only reads the
-- token tables, so this locks one table.
SET LOCAL lock_timeout = '5s';

ALTER TABLE oauth_token_grants ADD COLUMN IF NOT EXISTS last_used_at timestamptz;
--> statement-breakpoint
-- Access tokens recorded only the last day or so of use. A refresh is a use
-- too, and refresh tokens outlive their use by 30 days: a grant's first pair
-- shares its transaction's created_at, so a later one is a refresh.
UPDATE oauth_token_grants g
SET last_used_at = used.at
FROM (
  SELECT grant_id, max(at) AS at
  FROM (
    SELECT grant_id, last_used_at AS at FROM oauth_access_tokens
    UNION ALL
    SELECT r.grant_id, r.created_at
    FROM oauth_refresh_tokens r
    JOIN oauth_token_grants rg ON rg.id = r.grant_id
    WHERE r.created_at > rg.created_at
  ) uses
  WHERE at IS NOT NULL
  GROUP BY grant_id
) used
WHERE used.grant_id = g.id;
