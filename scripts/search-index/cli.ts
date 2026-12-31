/**
 * Prototype CLI for the Tantivy search service. Uses `DATABASE_URL` and
 * `SEARCH_SERVICE_URL` / `SEARCH_SERVICE_TOKEN`.
 *
 *   tsx scripts/search-index/cli.ts rebuild [--create-index]   # index everything into an empty index
 *   tsx scripts/search-index/cli.ts sync                       # one incremental pass
 *   tsx scripts/search-index/cli.ts query --user-idx 0 --q "…" [--strategy wand] [--evict]
 *   tsx scripts/search-index/cli.ts pg-search --user-idx 0 --q "…" [--evict]
 *
 * `--evict` drops the app's relations from shared buffers first (Postgres 18,
 * pg_buffercache), as `pnpm bench:db` does for its cold reads, and both
 * report the pages Postgres had to read (pg_stat_statements).
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { db, pool } from "@/server/db";
import { listEntries } from "@/server/services/entries";
import { userId as benchUserId } from "../bench/dataset";
import { SearchServiceClient } from "./client";
import { searchEntriesWithIndex } from "./query";
import { syncSearchIndex } from "./sync";

/** pg_class oids below this are the system catalogs' (`FirstNormalObjectId`). */
const FIRST_NORMAL_OBJECT_ID = 16384;

async function evictAppRelations(): Promise<void> {
  await db.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_buffercache`);
  await db.execute(sql`CREATE EXTENSION IF NOT EXISTS pg_stat_statements`);
  await db.execute(
    sql.raw(`SELECT pg_buffercache_evict_relation(c.oid) FROM pg_class c
     WHERE c.relkind IN ('r', 'i', 't', 'm') AND c.relpersistence = 'p'
       AND c.oid >= ${FIRST_NORMAL_OBJECT_ID}`)
  );
}

async function pagesRead(): Promise<{ read: number; hit: number }> {
  const result = await db.execute<{ read: string; hit: string }>(sql`
    SELECT coalesce(sum(shared_blks_read), 0)::text AS read,
           coalesce(sum(shared_blks_hit), 0)::text AS hit
    FROM pg_stat_statements(false) WHERE toplevel`);
  return { read: Number(result.rows[0].read), hit: Number(result.rows[0].hit) };
}

/** Runs `fn` and reports the shared-buffer pages it read and hit. */
async function measured<T>(fn: () => Promise<T>) {
  const before = await pagesRead();
  const started = performance.now();
  const value = await fn();
  const ms = performance.now() - started;
  const after = await pagesRead();
  // Subtract the bookkeeping query's own (pg_stat_statements reads no buffers).
  return { value, ms, pgRead: after.read - before.read, pgHit: after.hit - before.hit };
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "user-idx": { type: "string" },
      user: { type: "string" },
      q: { type: "string" },
      limit: { type: "string", default: "10" },
      strategy: { type: "string" },
      evict: { type: "boolean", default: false },
      "no-floors": { type: "boolean", default: false },
      "create-index": { type: "boolean", default: false },
      "batch-size": { type: "string", default: "500" },
    },
  });
  const command = positionals[0];
  const userId =
    values.user ?? (values["user-idx"] ? benchUserId(Number(values["user-idx"])) : null);
  const limit = Number(values.limit);

  switch (command) {
    case "rebuild":
    case "sync": {
      if (values["create-index"]) {
        // Prototype only: production would add this in a migration.
        await db.execute(
          sql`CREATE INDEX IF NOT EXISTS idx_entries_updated_at_id ON entries (updated_at, id)`
        );
      }
      const client = SearchServiceClient.fromEnv();
      const started = performance.now();
      let lastLog = 0;
      const stats = await syncSearchIndex(db, client, {
        fromScratch: command === "rebuild",
        batchSize: Number(values["batch-size"]),
        onBatch: (s) => {
          if (s.upserted - lastLog >= 50_000) {
            lastLog = s.upserted;
            const seconds = (performance.now() - started) / 1000;
            console.error(`${s.upserted} entries, ${seconds.toFixed(0)} s`);
          }
        },
      });
      console.log(
        JSON.stringify({
          ...stats,
          totalMs: performance.now() - started,
          status: await client.status(),
        })
      );
      break;
    }
    case "query": {
      if (!userId || !values.q) throw new Error("query needs --user(-idx) and --q");
      const client = SearchServiceClient.fromEnv();
      if (values.evict) await evictAppRelations();
      const strategy = values.strategy as "auto" | "wand" | "filter_driven" | undefined;
      const run = await measured(() =>
        searchEntriesWithIndex(db, client, {
          userId,
          query: values.q!,
          limit,
          strategy,
          noFloors: values["no-floors"],
        })
      );
      const { service, timings, items } = run.value;
      console.log(
        JSON.stringify({
          strategy: service.strategy,
          serviceHits: service.hits.length,
          visibleItems: items.length,
          candidates: service.candidates,
          accepted: service.accepted,
          ownerDocs: service.owner_docs,
          rarestTermDocs: service.rarest_term_docs,
          serviceSearchMicros: service.micros,
          ...timings,
          totalMs: run.ms,
          pgPagesRead: run.pgRead,
          pgPagesHit: run.pgHit,
          topIds: items.slice(0, 5).map((item) => item.id),
        })
      );
      break;
    }
    case "pg-search": {
      if (!userId || !values.q) throw new Error("pg-search needs --user(-idx) and --q");
      if (values.evict) await evictAppRelations();
      const run = await measured(() =>
        listEntries(db, { userId, query: values.q!, limit, unreadOnly: false, showSpam: false })
      );
      console.log(
        JSON.stringify({
          items: run.value.items.length,
          ms: run.ms,
          pgPagesRead: run.pgRead,
          pgPagesHit: run.pgHit,
          topIds: run.value.items.slice(0, 5).map((item) => item.id),
        })
      );
      break;
    }
    default:
      throw new Error(`unknown command ${command}`);
  }
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
