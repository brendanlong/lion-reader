-- Prototype for #2504 (benchmark only): move per-poll bookkeeping off entries.
CREATE TABLE entry_sightings (
  entry_id uuid PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE,
  feed_id uuid NOT NULL,
  last_seen_at timestamptz,
  pushed_at timestamptz
);
--> statement-breakpoint
INSERT INTO entry_sightings (entry_id, feed_id, last_seen_at, pushed_at)
SELECT id, owner_feed_id, last_seen_at, pushed_at FROM entries
WHERE type = 'web' AND (last_seen_at IS NOT NULL OR pushed_at IS NOT NULL);
--> statement-breakpoint
CREATE INDEX idx_entry_sightings_feed_last_seen ON entry_sightings (feed_id, last_seen_at);
--> statement-breakpoint
CREATE INDEX idx_entry_sightings_feed_pushed ON entry_sightings (feed_id, pushed_at) WHERE pushed_at IS NOT NULL;
--> statement-breakpoint
DROP VIEW visible_entries;
--> statement-breakpoint
ALTER TABLE entries DROP COLUMN last_seen_at, DROP COLUMN pushed_at;
--> statement-breakpoint
CREATE VIEW public.visible_entries AS
 SELECT ue.user_id,
    ue.entry_id AS id,
    e.owner_feed_id,
    e.type,
    e.guid,
    e.url,
    e.title,
    e.author,
    e.content_original,
    e.content_cleaned,
    e.summary,
    e.site_name,
    e.image_url,
    e.published_at,
    e.fetched_at,
    e.content_hash,
    e.full_content_hash,
    e.spam_score,
    ue.is_spam,
    e.list_unsubscribe_mailto,
    e.list_unsubscribe_https,
    e.list_unsubscribe_post,
    e.created_at,
    ue.changed_at AS updated_at,
    e.full_content_cleaned,
    e.full_content_fetched_at,
    e.full_content_error,
    ue.read,
    ue.starred,
    e.unsubscribe_url,
    ue.read_changed_at,
    ue.published_or_fetched_at,
    e.greader_item_id,
    e.search_vector,
    e.updated_at AS entry_updated_at,
    ue.score,
    ue.starred_changed_at
   FROM (public.user_entries ue
     LEFT JOIN public.entries e ON ((e.id = ue.entry_id)))
  WHERE (ue.starred OR (ue.active_memberships > 0));
