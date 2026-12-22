/**
 * Search through the Tantivy service (prototype): the service ranks
 * candidates among the entries the user's owners hold, and Postgres decides
 * which of them the user may see, reading only those rows.
 *
 * The owner filter is a superset check for most of what a user sees, not the
 * visibility rule, which stays in Postgres (`visible_entries`):
 * - Feeds the user is subscribed to: entries from the first one the user
 *   holds from the subscription onwards (`feedFloors`; ids are UUIDv7, and
 *   every later entry is fanned out to subscribers). Without the floor every
 *   entry of the feed is a candidate, and the re-check drops the history
 *   from before they subscribed, so a page comes back short. With it, only
 *   entries that left the feed before the user subscribed but were created
 *   after the first one they hold slip through, and the re-check drops them.
 * - Not covered: entries visible only by being starred or in a collection
 *   whose source the user has unsubscribed from (owner feed or email
 *   subscription no longer active). See the PR for options.
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import type { db as dbType } from "@/server/db";
import { feeds, subscriptions, visibleEntries } from "@/server/db/schema";
import {
  entryFeedTitleSql,
  entryOriginOn,
  VISIBLE_MEMBERSHIPS,
  VISIBLE_ROW,
} from "@/server/services/entry-filters";
import { withTagLists } from "@/server/services/entry-tag-lists";
import type { SearchServiceClient, SearchServiceResponse } from "./client";

interface SearchOwners {
  feedIds: string[];
  /** Feed id → the lowest entry id the user holds from their subscription to it. */
  feedFloors: Record<string, string>;
  subscriptionIds: string[];
}

/**
 * The owners of the entries a user's active subscriptions show, with each
 * feed's floor: one probe of the memberships' primary key
 * (`subscription_id, entry_id`) per web subscription.
 */
async function getSearchOwners(db: typeof dbType, userId: string): Promise<SearchOwners> {
  const result = await db.execute<{
    feed_id: string | null;
    id: string;
    type: string;
    floor: string | null;
  }>(sql`
    SELECT s.feed_id, s.id, s.type, first.entry_id AS floor
    FROM subscriptions s
    LEFT JOIN LATERAL (
      SELECT se.entry_id FROM subscription_entries se
      WHERE se.subscription_id = s.id AND s.type = 'web'
      ORDER BY se.entry_id LIMIT 1
    ) first ON true
    WHERE s.user_id = ${userId} AND s.unsubscribed_at IS NULL AND s.type IN ('web', 'email')`);
  const web = result.rows.filter((row) => row.type === "web" && row.feed_id);
  return {
    feedIds: web.map((row) => row.feed_id!),
    feedFloors: Object.fromEntries(
      web.flatMap((row) => (row.floor ? [[row.feed_id!, row.floor]] : []))
    ),
    subscriptionIds: result.rows.flatMap((row) => (row.type === "email" ? [row.id] : [])),
  };
}

interface IndexedSearchResult {
  items: Awaited<ReturnType<typeof decorate>>;
  service: SearchServiceResponse;
  timings: { ownersMs: number; serviceMs: number; recheckMs: number };
}

export async function searchEntriesWithIndex(
  db: typeof dbType,
  client: SearchServiceClient,
  params: {
    userId: string;
    query: string;
    limit: number;
    offset?: number;
    strategy?: "auto" | "wand" | "filter_driven";
    /** Leave out the feed floors (to measure what they save). */
    noFloors?: boolean;
  }
): Promise<IndexedSearchResult> {
  let t = performance.now();
  const owners = await getSearchOwners(db, params.userId);
  const ownersMs = performance.now() - t;

  t = performance.now();
  const service = await client.search({
    query: params.query,
    feed_ids: owners.feedIds,
    feed_floors: params.noFloors ? {} : owners.feedFloors,
    subscription_ids: owners.subscriptionIds,
    user_id: params.userId,
    limit: params.limit,
    offset: params.offset ?? 0,
    strategy: params.strategy,
  });
  const serviceMs = performance.now() - t;

  t = performance.now();
  const items = await decorate(
    db,
    params.userId,
    service.hits.map((hit) => hit.id)
  );
  const recheckMs = performance.now() - t;
  return { items, service, timings: { ownersMs, serviceMs, recheckMs } };
}

/**
 * The visible, non-spam entries among `ids`, in `ids`' order, decorated as
 * `searchEntries` decorates a page. Reads only these rows: `visible_entries`
 * by `(user_id, id)`, then each row's memberships and tags.
 */
async function decorate(db: typeof dbType, userId: string, ids: string[]) {
  if (ids.length === 0) return [];
  const rows = await db
    .select({
      id: visibleEntries.id,
      type: visibleEntries.type,
      url: visibleEntries.url,
      title: visibleEntries.title,
      author: visibleEntries.author,
      summary: visibleEntries.summary,
      publishedAt: visibleEntries.publishedAt,
      fetchedAt: visibleEntries.fetchedAt,
      read: visibleEntries.read,
      starred: visibleEntries.starred,
      score: visibleEntries.score,
      subscriptionId: subscriptions.id,
      subscriptionIds: VISIBLE_MEMBERSHIPS.subscriptionIds,
      feedTitle: entryFeedTitleSql(),
    })
    .from(visibleEntries)
    .leftJoin(feeds, eq(visibleEntries.ownerFeedId, feeds.id))
    .leftJoinLateral(VISIBLE_MEMBERSHIPS, sql`true`)
    .leftJoin(subscriptions, entryOriginOn(VISIBLE_MEMBERSHIPS, VISIBLE_ROW))
    .where(
      and(
        eq(visibleEntries.userId, userId),
        inArray(visibleEntries.id, ids),
        eq(visibleEntries.isSpam, false)
      )
    );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  return withTagLists(
    db,
    userId,
    ordered.map((row) => row.id),
    ordered
  );
}
