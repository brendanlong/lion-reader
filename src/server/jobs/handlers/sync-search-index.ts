/**
 * Handler for `sync_search_index` jobs (singleton).
 *
 * See src/server/services/search-index-sync.ts for the sync itself.
 */

import { db } from "../../db";
import { DEFAULT_JOB_TIMEOUT_MS } from "../queue";
import { getSearchServiceClient } from "../../search/client";
import { syncSearchIndex } from "../../services/search-index-sync";
import type { JobHandlerResult } from "./types";

/**
 * Each run starts batches for half the worker's handler timeout, leaving the
 * rest for the last batch. An initial fill takes many runs.
 */
const SYNC_OPTIONS = { batchRows: 500, budgetMs: DEFAULT_JOB_TIMEOUT_MS / 2 };

/** Gap between runs while a backlog remains. */
const BACKLOG_INTERVAL_MS = 5 * 1000;

/** Gap once caught up (or while search is off): about how stale search results get. */
const IDLE_INTERVAL_MS = 60 * 1000;

export async function handleSyncSearchIndex(): Promise<JobHandlerResult> {
  const client = getSearchServiceClient();
  if (!client) {
    return {
      success: true,
      nextRunAt: new Date(Date.now() + IDLE_INTERVAL_MS),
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
