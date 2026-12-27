/**
 * Handler for `sync_search_index` jobs (singleton).
 *
 * See src/server/services/search-index-sync.ts for the sync itself.
 */

import { db } from "../../db";
import { getSearchServiceClient } from "../../search/client";
import { syncSearchIndex } from "../../services/search-index-sync";
import type { JobHandlerResult } from "./types";

/**
 * Work per run, well inside the worker's handler timeout: 100 queries of 500
 * entries. An initial fill takes many runs.
 */
const SYNC_OPTIONS = { batchRows: 500, maxBatches: 100 };

/** Gap between runs while a backlog remains. */
const BACKLOG_INTERVAL_MS = 5 * 1000;

/** Gap once caught up: how stale search results may be, on top of the settle delay. */
const IDLE_INTERVAL_MS = 60 * 1000;

/** Gap while search is off (no service configured); the config only changes on restart. */
const DISABLED_INTERVAL_MS = 60 * 60 * 1000;

export async function handleSyncSearchIndex(): Promise<JobHandlerResult> {
  const client = getSearchServiceClient();
  if (!client) {
    return {
      success: true,
      nextRunAt: new Date(Date.now() + DISABLED_INTERVAL_MS),
      metadata: { disabled: true },
    };
  }
  const result = await syncSearchIndex(db, client, SYNC_OPTIONS);
  return {
    success: true,
    nextRunAt: new Date(Date.now() + (result.caughtUp ? IDLE_INTERVAL_MS : BACKLOG_INTERVAL_MS)),
    metadata: { ...result },
  };
}
