/**
 * Postgres → search service sync (`native/search`).
 *
 * Entries are read in `(updated_at, id)` keyset order from a cursor stored in
 * the index's commit payload, so it commits atomically with the documents it
 * covers, and an index rebuilt on an empty volume starts over. Deletions come
 * from `entry_tombstones` the same way.
 *
 * The database stamps `updated_at` and `deleted_at` before the writing
 * transaction commits, so a row can become visible behind a cursor that has
 * already passed it. The sync only reads rows stamped at least
 * {@link SEARCH_SYNC_SETTLE_MS} before the database clock, by which time their
 * transactions have committed, so the cursor never needs to re-read anything.
 *
 * Entries deleted without a tombstone (cascades from account and subscription
 * deletion) stay in the index until a reconciliation removes them. They never
 * reach a user: SECURITY.md §7.
 */

import { sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "@/server/db";
import { databaseNow, parseTimestamptz } from "@/server/db/temporal";
import type { SearchIndexEntry, SearchServiceClient } from "@/server/search/client";

/** How long after its stamp a row's transaction is assumed to have committed. */
const SEARCH_SYNC_SETTLE_MS = 60 * 1000;

/**
 * The most JSON sent in one upsert: under the service's `MAX_BODY_BYTES`
 * (`native/search/src/main.rs`) with room for the envelope.
 */
const MAX_UPSERT_BYTES = 24 * 1024 * 1024;

/** `entries.search_vector`'s cap (migration 0105), so both index the same text. */
const MAX_TEXT_CHARS = 300_000;

const NO_ENTRY_ID = "00000000-0000-0000-0000-000000000000";

const cursorSchema = z.object({
  entries: z.object({ ts: z.string(), id: z.uuid() }).nullable(),
  tombstones: z.string(),
});
type SyncCursor = z.infer<typeof cursorSchema>;

interface EntryRow extends Record<string, unknown> {
  id: string;
  owner_kind: SearchIndexEntry["owner_kind"];
  owner_id: string;
  text: string;
  published_us: string;
  updated_us: string;
  updated_at: string;
}

export interface SearchSyncOptions {
  /** Entries read per query. */
  batchRows: number;
  /** Queries per run; a run that reaches it returns with `caughtUp` false. */
  maxBatches: number;
  /** Overrides {@link SEARCH_SYNC_SETTLE_MS}. @testonly */
  settleMs?: number;
}

export interface SearchSyncResult {
  upserted: number;
  deleted: number;
  /** Whether every settled change has been sent. */
  caughtUp: boolean;
}

/** Splits `entries` into consecutive groups of at most {@link MAX_UPSERT_BYTES} of JSON. */
function bySize(entries: SearchIndexEntry[]): SearchIndexEntry[][] {
  const groups: SearchIndexEntry[][] = [];
  let group: SearchIndexEntry[] = [];
  let bytes = 0;
  for (const entry of entries) {
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (group.length > 0 && bytes + size > MAX_UPSERT_BYTES) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(entry);
    bytes += size + 1;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/** One run: settled entry changes from the stored cursor, then tombstones. */
export async function syncSearchIndex(
  db: DbOrTx,
  client: SearchServiceClient,
  options: SearchSyncOptions
): Promise<SearchSyncResult> {
  const settled = (await databaseNow(db))
    .subtract({ milliseconds: options.settleMs ?? SEARCH_SYNC_SETTLE_MS })
    .toString();
  const { payload } = await client.status();
  // A fresh index needs no tombstone older than its first read.
  const cursor: SyncCursor = payload
    ? cursorSchema.parse(JSON.parse(payload))
    : { entries: null, tombstones: settled };
  const result: SearchSyncResult = { upserted: 0, deleted: 0, caughtUp: false };

  for (let batch = 0; batch < options.maxBatches; batch++) {
    const after = cursor.entries ?? { ts: "-infinity", id: NO_ENTRY_ID };
    const { rows } = await db.execute<EntryRow>(sql`
      SELECT e.id,
             CASE WHEN e.owner_feed_id IS NOT NULL THEN 'feed'
                  WHEN e.owner_subscription_id IS NOT NULL THEN 'subscription'
                  ELSE 'user' END AS owner_kind,
             COALESCE(e.owner_feed_id, e.owner_subscription_id, e.owner_user_id) AS owner_id,
             left(COALESCE(e.title, '') || ' '
                  || COALESCE(NULLIF(e.content_cleaned, ''), e.content_original, ''),
                  ${MAX_TEXT_CHARS}) AS text,
             (extract(epoch FROM COALESCE(e.published_at, e.fetched_at)) * 1000000)::bigint::text
               AS published_us,
             (extract(epoch FROM e.updated_at) * 1000000)::bigint::text AS updated_us,
             e.updated_at
      FROM entries e
      WHERE (e.updated_at, e.id) > (${after.ts}::timestamptz, ${after.id}::uuid)
        AND e.updated_at < ${settled}::timestamptz
      ORDER BY e.updated_at, e.id
      LIMIT ${options.batchRows}`);

    // Each group carries the cursor at its own last row, so a failure
    // part-way resumes after what was committed.
    let sent = 0;
    for (const group of bySize(
      rows.map((row) => ({
        id: row.id,
        owner_kind: row.owner_kind,
        owner_id: row.owner_id,
        text: row.text,
        published_or_fetched_at_us: Number(row.published_us),
        updated_at_us: Number(row.updated_us),
      }))
    )) {
      sent += group.length;
      const last = rows[sent - 1];
      cursor.entries = { ts: parseTimestamptz(last.updated_at).toString(), id: last.id };
      await client.upsert(group, JSON.stringify(cursor));
      result.upserted += group.length;
    }
    if (rows.length < options.batchRows) {
      result.caughtUp = true;
      break;
    }
  }

  const { rows: tombstones } = await db.execute<{ entry_id: string }>(sql`
    SELECT entry_id FROM entry_tombstones
    WHERE deleted_at >= ${cursor.tombstones}::timestamptz
      AND deleted_at < ${settled}::timestamptz`);
  if (tombstones.length > 0) {
    cursor.tombstones = settled;
    await client.delete(
      tombstones.map((row) => row.entry_id),
      JSON.stringify(cursor)
    );
    result.deleted = tombstones.length;
  }
  return result;
}
