/**
 * Postgres → search service sync (prototype).
 *
 * Entries are read in `(updated_at, id)` keyset order from a cursor the
 * service stores in its commit payload, committed atomically with the
 * documents it covers. Each pass re-reads the last {@link LOOKBACK_MS}
 * first: `updated_at` is stamped when a row is written, not when its
 * transaction commits, so a long transaction can commit rows behind a cursor
 * that already passed them. Indexing is idempotent (an upsert replaces the
 * document), so the overlap only costs re-indexing.
 *
 * Deletions come from `entry_tombstones`, which only saved-article deletion
 * writes; account deletion's cascades (a user's saved and email entries,
 * orphaned feeds' entries) need the reconciliation pass the PR describes.
 * Until then they stay in the index but never reach a user: the app re-checks
 * every hit's visibility in Postgres.
 */

import { sql } from "drizzle-orm";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import type { DbOrTx } from "@/server/db";
import { parseTimestamptz } from "@/server/db/temporal";
import { createCursorCodec, cursorUuid } from "@/server/services/cursor";
import type { SearchIndexEntry, SearchServiceClient } from "./client";

/** Longer than any transaction that writes entries is expected to stay open. */
const LOOKBACK_MS = 10 * 60 * 1000;

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** `entries.search_vector`'s cap (migration 0105), so both index the same text. */
const MAX_TEXT_CHARS = 300_000;

const syncCursor = createCursorCodec(
  z.object({
    entries: z.object({ ts: z.string(), id: cursorUuid }).nullable(),
    tombstones: z.string().nullable(),
  })
);
type SyncCursor = ReturnType<typeof syncCursor.decode>;

interface EntryRow extends Record<string, unknown> {
  id: string;
  owner_kind: SearchIndexEntry["owner_kind"];
  owner_id: string;
  text: string;
  published_us: string;
  updated_us: string;
  updated_at: string;
}

interface SyncStats {
  upserted: number;
  deleted: number;
  batches: number;
  pgMs: number;
  serviceMs: number;
}

function later(a: Temporal.Instant | null, b: Temporal.Instant): Temporal.Instant {
  return a && Temporal.Instant.compare(a, b) >= 0 ? a : b;
}

/**
 * One sync pass: everything changed since the stored cursor (minus the
 * lookback), then tombstones the same way. Pass `fromScratch` to rebuild
 * into an empty index.
 */
export async function syncSearchIndex(
  db: DbOrTx,
  client: SearchServiceClient,
  options: { batchSize?: number; fromScratch?: boolean; onBatch?: (stats: SyncStats) => void } = {}
): Promise<SyncStats> {
  const batchSize = options.batchSize ?? 500;
  const status = await client.status();
  const cursor: SyncCursor =
    status.payload && !options.fromScratch
      ? syncCursor.decode(status.payload)
      : { entries: null, tombstones: null };
  const stats: SyncStats = { upserted: 0, deleted: 0, batches: 0, pgMs: 0, serviceMs: 0 };

  let high = cursor.entries
    ? { ts: parseTimestamptz(cursor.entries.ts), id: cursor.entries.id }
    : null;
  let after = high
    ? { ts: high.ts.subtract({ milliseconds: LOOKBACK_MS }).toString(), id: NIL_UUID }
    : null;
  for (;;) {
    const started = performance.now();
    const result = await db.execute<EntryRow>(sql`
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
      ${after ? sql`WHERE (e.updated_at, e.id) > (${after.ts}::timestamptz, ${after.id}::uuid)` : sql``}
      ORDER BY e.updated_at, e.id
      LIMIT ${batchSize}`);
    stats.pgMs += performance.now() - started;
    const rows = result.rows;
    if (rows.length === 0) break;

    const last = rows[rows.length - 1];
    const lastTs = parseTimestamptz(last.updated_at);
    // Never move the stored cursor backwards while re-reading the lookback.
    if (!high || Temporal.Instant.compare(lastTs, high.ts) >= 0) {
      high = { ts: lastTs, id: last.id };
    }
    const sent = performance.now();
    await client.upsert(
      rows.map((row) => ({
        id: row.id,
        owner_kind: row.owner_kind,
        owner_id: row.owner_id,
        text: row.text,
        published_or_fetched_at_us: Number(row.published_us),
        updated_at_us: Number(row.updated_us),
      })),
      syncCursor.encode({
        ...cursor,
        entries: { ts: high.ts.toString(), id: high.id },
      })
    );
    stats.serviceMs += performance.now() - sent;
    stats.upserted += rows.length;
    stats.batches += 1;
    options.onBatch?.(stats);
    after = { ts: last.updated_at, id: last.id };
    if (rows.length < batchSize) break;
  }
  cursor.entries = high ? { ts: high.ts.toString(), id: high.id } : null;

  // Tombstones: few, so one statement from the cursor minus the lookback.
  let tombstonesHigh = cursor.tombstones ? parseTimestamptz(cursor.tombstones) : null;
  const tombstones = await db.execute<{ entry_id: string; deleted_at: string }>(sql`
    SELECT entry_id, deleted_at FROM entry_tombstones
    ${
      tombstonesHigh
        ? sql`WHERE deleted_at > ${tombstonesHigh.subtract({ milliseconds: LOOKBACK_MS }).toString()}::timestamptz`
        : sql``
    }`);
  if (tombstones.rows.length > 0) {
    for (const row of tombstones.rows) {
      tombstonesHigh = later(tombstonesHigh, parseTimestamptz(row.deleted_at));
    }
    cursor.tombstones = tombstonesHigh?.toString() ?? null;
    await client.delete(
      tombstones.rows.map((row) => row.entry_id),
      syncCursor.encode(cursor)
    );
    stats.deleted = tombstones.rows.length;
  }
  return stats;
}
