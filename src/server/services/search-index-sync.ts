/**
 * Postgres → search service sync (`native/search`).
 *
 * Entries are read in `(updated_at, id)` keyset order from a cursor stored in
 * the index's commit payload, so it commits atomically with the documents it
 * covers, and an index rebuilt on an empty volume starts over. Deletions come
 * from `entry_tombstones` the same way. Every write commits only if the
 * payload is still the one this run read, so a run that overlaps another, or
 * outlives the index it started on, stops instead of moving the cursor past
 * entries it never sent.
 *
 * A row's stamp is taken before its transaction commits, so a row can become
 * visible behind a cursor that has already passed it. The sync reads only
 * rows stamped before every open transaction in this database started
 * ({@link readHorizon}): those transactions' rows are stamped later, so the
 * cursor never needs to re-read anything.
 *
 * Only transactions of roles whose activity this role can see hold the
 * horizon back: an admin's psql transaction that writes entries isn't seen,
 * and a change it commits behind the cursor stays out of the index until the
 * entry next changes.
 *
 * Entries deleted without a tombstone (cascades from account and subscription
 * deletion) stay in the index until a reconciliation removes them. They never
 * reach a user: SECURITY.md §7.
 */

import { sql } from "drizzle-orm";
import { z } from "zod";
import type { DbOrTx } from "@/server/db";
import { parseTimestamptz } from "@/server/db/temporal";
import {
  SearchPayloadConflictError,
  type SearchIndexEntry,
  type SearchServiceClient,
} from "@/server/search/client";

/**
 * The most JSON sent in one upsert: under the service's `MAX_BODY_BYTES`
 * (`native/search/src/main.rs`) with room for the envelope.
 */
const MAX_UPSERT_BYTES = 24 * 1024 * 1024;

/**
 * The most entry text one query reads, so a batch of long entries fits the worker's heap.
 * @testonly
 */
export const MAX_BATCH_TEXT_BYTES = 16 * 1024 * 1024;

/**
 * `entries.search_vector`'s cap (migration 0105), so both index the same text.
 * @testonly
 */
export const MAX_TEXT_CHARS = 300_000;

/** Ids per delete request, far under the service's body limit. */
const DELETE_CHUNK_IDS = 50_000;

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
  /** Rows the query read, before its byte budget cut the batch. */
  read_rows: number;
}

export interface SearchSyncOptions {
  /** The most entries one query reads. */
  batchRows: number;
  /** How long a run keeps starting new batches; the first always runs. */
  budgetMs: number;
}

export interface SearchSyncResult {
  upserted: number;
  deleted: number;
  /** Whether every change before the horizon has been sent. */
  caughtUp: boolean;
  /**
   * How far the horizon was behind the database clock: how long the oldest
   * open transaction had been open. A large value means the sync is stalled.
   */
  horizonLagMs: number;
}

/**
 * The time before which every stamped row has committed: when the oldest open
 * transaction in this database started, or now. Row stamps are at or after
 * their transaction's start (`clock_timestamp()` triggers, `now()`
 * stamps).
 */
async function readHorizon(db: DbOrTx): Promise<{ horizon: string; lagMs: number }> {
  const { rows } = await db.execute<{ horizon: string; lag_ms: number }>(sql`
    SELECT horizon, (extract(epoch FROM now() - horizon) * 1000)::float8 AS lag_ms
    FROM (SELECT LEAST(now(), (
      SELECT min(xact_start) FROM pg_stat_activity
      WHERE datname = current_database()
        AND backend_type = 'client backend'
        AND pid <> pg_backend_pid()
    )) AS horizon) h`);
  return { horizon: parseTimestamptz(rows[0].horizon).toString(), lagMs: rows[0].lag_ms };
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

/** The next entries after `after` in keyset order, within the row and byte budgets. */
function readEntries(
  db: DbOrTx,
  after: { ts: string; id: string },
  horizon: string,
  batchRows: number
) {
  return db.execute<EntryRow>(sql`
    SELECT *
    FROM (
      SELECT *,
             sum(octet_length(text)) OVER (ORDER BY updated_at, id) AS through_bytes,
             count(*) OVER ()::int AS read_rows
      FROM (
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
          AND e.updated_at < ${horizon}::timestamptz
        ORDER BY e.updated_at, e.id
        LIMIT ${batchRows}
      ) batch
    ) sized
    -- The first row always, however long.
    WHERE through_bytes - octet_length(text) < ${MAX_BATCH_TEXT_BYTES}
    ORDER BY updated_at, id`);
}

/**
 * One run: entry changes before the horizon from the stored cursor, then
 * tombstones. Stops early, not caught up, if another writer moved the cursor.
 */
export async function syncSearchIndex(
  db: DbOrTx,
  client: SearchServiceClient,
  options: SearchSyncOptions
): Promise<SearchSyncResult> {
  const deadline = performance.now() + options.budgetMs;
  const { horizon, lagMs } = await readHorizon(db);
  let { payload } = await client.status();
  // A fresh index needs no tombstone older than its first read.
  const cursor: SyncCursor = payload
    ? cursorSchema.parse(JSON.parse(payload))
    : { entries: null, tombstones: horizon };
  const result: SearchSyncResult = {
    upserted: 0,
    deleted: 0,
    caughtUp: false,
    horizonLagMs: lagMs,
  };

  const commit = async (write: (expected: string | null, next: string) => Promise<unknown>) => {
    const next = JSON.stringify(cursor);
    await write(payload, next);
    payload = next;
  };

  try {
    do {
      const { rows } = await readEntries(
        db,
        cursor.entries ?? { ts: "-infinity", id: NO_ENTRY_ID },
        horizon,
        options.batchRows
      );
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
        await commit((expected, next) => client.upsert(group, expected, next));
        result.upserted += group.length;
      }
      const readAll = rows.length === 0 || rows.length === rows[0].read_rows;
      result.caughtUp = readAll && rows.length < options.batchRows;
    } while (!result.caughtUp && performance.now() < deadline);

    const { rows: tombstones } = await db.execute<{ entry_id: string }>(sql`
      SELECT entry_id FROM entry_tombstones
      WHERE deleted_at >= ${cursor.tombstones}::timestamptz
        AND deleted_at < ${horizon}::timestamptz`);
    // The cursor moves past the tombstones with the last chunk.
    for (let start = 0; start < tombstones.length; start += DELETE_CHUNK_IDS) {
      const chunk = tombstones.slice(start, start + DELETE_CHUNK_IDS);
      if (start + DELETE_CHUNK_IDS >= tombstones.length) cursor.tombstones = horizon;
      await commit((expected, next) =>
        client.delete(
          chunk.map((row) => row.entry_id),
          expected,
          next
        )
      );
      result.deleted += chunk.length;
    }
  } catch (error) {
    if (!(error instanceof SearchPayloadConflictError)) throw error;
    result.caughtUp = false;
  }
  return result;
}
