/**
 * Background worker for processing jobs from the queue.
 *
 * Features:
 * - Event-driven job processing with Promise.race for efficient slot management
 * - Immediately fills slots when jobs complete (no polling delay)
 * - Falls back to polling when queue is empty
 * - Supports concurrent job processing up to configurable limit
 * - Stale job recovery (handled automatically in claim query)
 *
 * See src/server/jobs/CLAUDE.md for the overall architecture.
 */

import {
  calculateExceptionRetryDelayMs,
  claimJob as claimRegularJob,
  claimSingletonJob,
  claimFullContentJob,
  DEFAULT_JOB_TIMEOUT_MS,
  finishJob,
  getJobIntervalMs,
  getJobPayload,
  isFixedIntervalJobType,
  isJobType,
  seedSingletonJobs,
  SINGLETON_JOB_TYPES,
  type FinishJobOptions,
  type FixedIntervalJobType,
  type JobPayloads,
  type JobType,
} from "./queue";
import { handleFetchFeed } from "./handlers/fetch-feed";
import { claimDueFeed, finishThrownFeedFetch } from "../feed/fetch-schedule";
import { handleRenewWebsub } from "./handlers/renew-websub";
import { handleProcessOpmlImport } from "./handlers/process-opml-import";
import { handleDeleteFullContentArchives } from "./handlers/delete-full-content-archives";
import { handleDeleteStoredObjects } from "./handlers/delete-stored-objects";
import { handleFetchFullContent } from "./handlers/fetch-full-content";
import { handleMonitorFeedHealth } from "./handlers/monitor-feed-health";
import { handleCleanup } from "./handlers/cleanup";
import { handleReconcileCounters } from "./handlers/reconcile-counters";
import { handleBackfillGettingStarted } from "./handlers/backfill-getting-started";
import type { JobHandlerResult, JobMetadata, OneTimeJobHandlerResult } from "./handlers/types";
import type { Feed, Job } from "../db/schema";
import { logger as appLogger } from "@/lib/logger";
import * as Sentry from "@sentry/nextjs";
import { trackJobProcessed } from "../metrics/metrics";
import { getMaintenance } from "../services/site-status";
import { createWorkerCore, type WorkerLogger, type Worker, type WorkItem } from "./worker-core";

export type { WorkerLogger, Worker } from "./worker-core";

/**
 * How often the claim loop checks singleton jobs *before* feeds. Feeds
 * normally win the race for throughput, but a large feed-fetch backlog (after
 * downtime or an OPML import) would otherwise starve the singleton maintenance
 * jobs (`SINGLETON_JOB_TYPES` in queue.ts — renew_websub, monitor_feed_health,
 * cleanup) forever. Every Nth claim we look at
 * singletons first so an overdue one is picked up within a handful of rapid
 * claim cycles regardless of backlog depth.
 */
export const SINGLETON_PRIORITY_INTERVAL = 4;

export const DEFAULT_POLL_INTERVAL_MS = 5000;

/** Production sets `WORKER_CONCURRENCY` in fly.toml; this is the local default. */
export const DEFAULT_CONCURRENCY = 3;

/**
 * Worker configuration options.
 */
export interface WorkerConfig {
  /** Polling interval in milliseconds (default: {@link DEFAULT_POLL_INTERVAL_MS}) */
  pollIntervalMs?: number;
  /** Maximum concurrent jobs to process (default: {@link DEFAULT_CONCURRENCY}) */
  concurrency?: number;
  /** Maximum time a single job can run before being timed out (default: {@link DEFAULT_JOB_TIMEOUT_MS}) */
  jobTimeoutMs?: number;
  /** Logger function for worker events */
  logger?: WorkerLogger;
  /**
   * Called if the main run loop ever exits unexpectedly (see
   * {@link InternalWorkerConfig.onLoopExit} in worker-core). The standalone
   * process wires this to a process exit so Fly restarts the machine rather than
   * leaving a live process with a dead loop.
   */
  onLoopExit?: (error: unknown) => void;
}

/**
 * The claim primitives the worker's claim strategy composes. Injected so the
 * round-robin ordering below is unit-testable without touching the database
 * (production passes the real queue functions).
 */
export interface WorkerClaimDeps<T> {
  /** Due-job claim for one-time jobs other than full-content ones. */
  claimRegular: () => Promise<T | null>;
  /** A due feed's fetch (`claimDueFeed`). */
  claimFeed: () => Promise<T | null>;
  /** Due-gated singleton claim. */
  claimSingleton: (type: JobType) => Promise<T | null>;
  /** Concurrency-capped fetch_full_content claim (see `claimFullContentJob`). */
  claimFullContent: () => Promise<T | null>;
}

/**
 * The cycle, within each SINGLETON_PRIORITY_INTERVAL, on which
 * `fetch_full_content` jobs are checked first. Cycle 0 is the singletons'.
 */
export const FULL_CONTENT_PRIORITY_CYCLE = 2;

/**
 * Builds the worker's claim function. Priority order:
 *
 * 1. Regular jobs (`process_opml_import`) — user-triggered, always first.
 * 2. Feed fetches, singleton and `fetch_full_content` jobs — round-robined. On most
 *    cycles feeds go first (throughput). Every SINGLETON_PRIORITY_INTERVAL-th
 *    cycle singletons go first, so an overdue maintenance job is claimed within
 *    a few cycles even under a deep feed-fetch backlog; and one other cycle per
 *    interval (FULL_CONTENT_PRIORITY_CYCLE) puts full-content jobs first, so
 *    pushed entries get their turn under a feed backlog too. Whichever category
 *    goes first, the others are still tried if it has nothing to claim — none
 *    is ever skipped on a given cycle, and a full-content job still runs
 *    whenever nothing else is due.
 *
 * Full-content jobs are created by third-party hub pushes and can each hold a
 * slot for minutes, so they deliberately don't get priority over feed polls:
 * on a single-slot worker (production runs one), that would let a steady push
 * stream starve polls and maintenance outright. What the rotation guarantees is
 * a bounded share of *claims* — under a backlog in every category, one in
 * SINGLETON_PRIORITY_INTERVAL — so a feed poll or an overdue singleton waits at
 * most a few claims, one of which may be a long full-content job. It doesn't
 * bound their share of wall-clock time. `claimFullContentJob`'s running cap
 * adds a slot bound on multi-slot workers.
 *
 * Exported for unit tests (which inject fake claim deps to verify the
 * ordering); production calls it only from `createWorker` below.
 */
export function createWorkerClaimJob<T>(deps: WorkerClaimDeps<T>): () => Promise<T | null> {
  // Try singleton jobs. claimSingleton only returns a due job, so checking these
  // ahead of feeds costs a few indexed no-op lookups when nothing is due.
  async function tryClaimSingletonJob(): Promise<T | null> {
    for (const singletonType of SINGLETON_JOB_TYPES) {
      const singletonJob = await deps.claimSingleton(singletonType);
      if (singletonJob) {
        return singletonJob;
      }
    }
    return null;
  }

  async function firstClaimed(claims: Array<() => Promise<T | null>>): Promise<T | null> {
    for (const claim of claims) {
      const job = await claim();
      if (job) {
        return job;
      }
    }
    return null;
  }

  // Round-robin counter deciding which category is checked first.
  let claimCounter = 0;

  return async function claimJob(): Promise<T | null> {
    // First try to claim a regular job (OPML imports). Feeds and full-content
    // jobs have their own claims in the rotation below.
    const regularJob = await deps.claimRegular();
    if (regularJob) {
      return regularJob;
    }

    const cycle = claimCounter++ % SINGLETON_PRIORITY_INTERVAL;

    if (cycle === 0) {
      return firstClaimed([tryClaimSingletonJob, deps.claimFeed, deps.claimFullContent]);
    }
    if (cycle === FULL_CONTENT_PRIORITY_CYCLE) {
      return firstClaimed([deps.claimFullContent, deps.claimFeed, tryClaimSingletonJob]);
    }
    return firstClaimed([deps.claimFeed, tryClaimSingletonJob, deps.claimFullContent]);
  };
}

type WorkerJobResult = Omit<JobHandlerResult, "nextRunAt"> & Pick<FinishJobOptions, "nextRunAt">;

function finishOneTime(result: OneTimeJobHandlerResult): WorkerJobResult {
  return { ...result, nextRunAt: null };
}

type SelfSchedulingJobType = Exclude<JobType, FixedIntervalJobType>;

/**
 * Runs each job type. Together with {@link FIXED_INTERVAL_JOB_HANDLERS},
 * exhaustive, so a new `JobType` without a handler doesn't compile.
 */
const JOB_HANDLERS: {
  [K in SelfSchedulingJobType]: (payload: JobPayloads[K], job: Job) => Promise<WorkerJobResult>;
} = {
  backfill_getting_started: handleBackfillGettingStarted,
  process_opml_import: async (payload) => finishOneTime(await handleProcessOpmlImport(payload)),
  delete_stored_objects: async (payload) => finishOneTime(await handleDeleteStoredObjects(payload)),
  delete_full_content_archives: async (payload) =>
    finishOneTime(await handleDeleteFullContentArchives(payload)),
  fetch_full_content: async (payload, job) =>
    finishOneTime(await handleFetchFullContent(payload, job.consecutiveFailures)),
};

/** Handlers of the jobs the worker schedules (`intervalMs` in queue.ts). */
const FIXED_INTERVAL_JOB_HANDLERS: { [K in FixedIntervalJobType]: () => Promise<JobMetadata> } = {
  renew_websub: handleRenewWebsub,
  monitor_feed_health: handleMonitorFeedHealth,
  cleanup: handleCleanup,
  reconcile_membership_counters: handleReconcileCounters,
};

/**
 * Runs `job`'s handler and resolves when to run it next.
 *
 * @testonly
 */
export async function runJobHandler(
  job: Job,
  type: JobType,
  startedAt: number
): Promise<WorkerJobResult> {
  if (isFixedIntervalJobType(type)) {
    const metadata = await FIXED_INTERVAL_JOB_HANDLERS[type]();
    return { success: true, nextRunAt: new Date(startedAt + getJobIntervalMs(type)), metadata };
  }
  return runSelfSchedulingHandler(job, type);
}

function runSelfSchedulingHandler<K extends SelfSchedulingJobType>(
  job: Job,
  type: K
): Promise<WorkerJobResult> {
  return JOB_HANDLERS[type](getJobPayload(job, type), job);
}

/** How feed fetches are labeled in logs and metrics. */
const FEED_FETCH_TYPE = "fetch_feed";

/** What the worker runs: a job, or a feed due for a fetch. */
type Work = WorkItem & { consecutiveFailures: number } & (
    { kind: "job"; job: Job } | { kind: "feed"; feed: Feed }
  );

function workFields(
  item: WorkItem & { consecutiveFailures: number }
): Omit<Work, "kind" | "job" | "feed"> {
  return { id: item.id, type: item.type, consecutiveFailures: item.consecutiveFailures };
}

/**
 * Default structured logger.
 */
const defaultLogger: WorkerLogger = {
  info: (message, meta) => appLogger.info(message, { component: "worker", ...meta }),
  warn: (message, meta) => appLogger.warn(message, { component: "worker", ...meta }),
  error: (message, meta) => appLogger.error(message, { component: "worker", ...meta }),
};

/**
 * Creates a new background worker.
 *
 * @param config - Worker configuration
 * @returns Worker instance
 */
export function createWorker(config: WorkerConfig = {}): Worker {
  const {
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    concurrency = DEFAULT_CONCURRENCY,
    jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS,
    logger = defaultLogger,
    onLoopExit,
  } = config;

  // Default claim function - tries different job types in priority order:
  // 1. Regular jobs (process_opml_import) - user-triggered, highest priority
  // 2. Feed fetches, singleton jobs (renew_websub, etc.) and
  //    fetch_full_content jobs - round-robined so none can starve the others
  //    (see createWorkerClaimJob).
  const asJobWork = (job: Job | null): Work | null =>
    job && { kind: "job", ...workFields(job), job };
  const claimJob = createWorkerClaimJob<Work>({
    claimRegular: async () => asJobWork(await claimRegularJob()),
    claimFeed: async () => {
      const feed = await claimDueFeed();
      return feed && { kind: "feed", ...workFields({ ...feed, type: FEED_FETCH_TYPE }), feed };
    },
    claimSingleton: async (type) => asJobWork(await claimSingletonJob(type)),
    claimFullContent: async () => asJobWork(await claimFullContentJob()),
  });

  // Maintenance-mode guard: while maintenance is on, claim nothing so the worker
  // never touches Postgres (maintenance is used during DB migrations). Returning
  // null makes the core loop simply sleep(pollIntervalMs) and poll again; the
  // process stays alive and resumes automatically when the flag clears. The
  // maintenance read is cached in-process, so this adds no per-claim Redis load.
  let maintenancePaused = false;
  // Seeded before the first claim rather than at start, so it waits out
  // maintenance too, and again after maintenance, whose migrations may have
  // touched the rows. A failure surfaces as a claim error and is retried.
  let singletonsSeeded = false;
  const guardedClaimJob = async (): Promise<Work | null> => {
    const { enabled } = await getMaintenance();
    if (enabled) {
      if (!maintenancePaused) {
        maintenancePaused = true;
        logger.warn("Maintenance mode active — worker paused, not claiming jobs");
      }
      return null;
    }
    if (maintenancePaused) {
      maintenancePaused = false;
      singletonsSeeded = false;
      logger.info("Maintenance mode cleared — worker resumed");
    }
    if (!singletonsSeeded) {
      await seedSingletonJobs();
      singletonsSeeded = true;
    }
    return claimJob();
  };

  /** Runs a claimed job and records its outcome. */
  async function runJob(job: Job, startTime: number): Promise<WorkerJobResult> {
    // Every claim filters on this release's job types.
    if (!isJobType(job.type)) throw new Error(`Claimed a job of unknown type ${job.type}`);
    const result = await runJobHandler(job, job.type, startTime);
    await finishJob(job.id, {
      success: result.success,
      nextRunAt: result.nextRunAt,
      error: result.error,
    });
    return result;
  }

  /** Records a throw like any failed run, backed off by the failure streak. */
  async function finishThrownWork(work: Work, errorMessage: string): Promise<void> {
    if (work.kind === "job") {
      await finishJob(work.id, {
        success: false,
        nextRunAt: new Date(Date.now() + calculateExceptionRetryDelayMs(work.consecutiveFailures)),
        error: errorMessage,
      });
      return;
    }
    await finishThrownFeedFetch(work.feed, errorMessage);
  }

  /**
   * Processes a single claimed item using the real handlers.
   */
  async function processJob(work: Work): Promise<void> {
    const startTime = Date.now();

    try {
      logger.info(`Processing job ${work.id}`, {
        type: work.type,
        consecutiveFailures: work.consecutiveFailures,
      });

      const result =
        work.kind === "job" ? await runJob(work.job, startTime) : await handleFetchFeed(work.feed);

      const duration = Date.now() - startTime;

      if (result === null) {
        logger.info(`Feed ${work.id} unscheduled: nobody subscribes to it`, { type: work.type });
      } else if (result.success) {
        trackJobProcessed(work.type, "success", duration);

        logger.info(`Job ${work.id} completed`, {
          type: work.type,
          durationMs: duration,
          nextRunAt: result.nextRunAt?.toISOString(),
          metadata: result.metadata,
        });
      } else {
        trackJobProcessed(work.type, "failure", duration);

        logger.warn(`Job ${work.id} failed`, {
          type: work.type,
          durationMs: duration,
          error: result.error,
          nextRunAt: result.nextRunAt?.toISOString(),
          metadata: result.metadata,
        });
      }
    } catch (error) {
      const duration = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : "Unknown error";

      try {
        await finishThrownWork(work, errorMessage);
      } catch (finishError) {
        // If we can't even finish the job, log it
        logger.error("Failed to finish job after exception", {
          jobId: work.id,
          originalError: errorMessage,
          finishError: finishError instanceof Error ? finishError.message : "Unknown",
        });
      }

      trackJobProcessed(work.type, "failure", duration);

      logger.error(`Job ${work.id} threw exception`, {
        type: work.type,
        durationMs: duration,
        error: errorMessage,
      });

      // Re-throw so the core worker counts it as a failure and reports it via
      // onJobError (the single Sentry reporter for job failures — see below).
      throw error;
    }
  }

  // Create the worker with the real processJob
  return createWorkerCore({
    pollIntervalMs,
    concurrency,
    jobTimeoutMs,
    logger,
    claimJob: guardedClaimJob,
    processJob,
    // The single Sentry reporter for a failed job. It covers both ways a job
    // can fail: `processJob` finishes the job with backoff, logs, and re-throws
    // (so the loop counts the failure), and the loop's own timeout wrapper
    // rejects with a JobTimeoutError that never reaches `processJob`'s catch.
    onJobError: (work, error) => {
      Sentry.captureException(error, {
        tags: { jobType: work.type, context: "job-execution" },
        extra: {
          jobId: work.id,
          consecutiveFailures: work.consecutiveFailures,
          // Not a feed's URL: a private feed's carries its secret.
          ...(work.kind === "job" ? { payload: work.job.payload } : {}),
        },
      });
    },
    onClaimError: (error) => {
      // Claiming failed (typically a DB connection dropped by a Postgres
      // restart). The loop logs and retries; report it so a persistent claim
      // outage is visible in Sentry, not just the logs.
      Sentry.captureException(error, {
        tags: { context: "worker-claim" },
      });
    },
    onLoopExit: (error) => {
      Sentry.captureException(error, {
        tags: { context: "worker-loop-exit" },
      });
      onLoopExit?.(error);
    },
  });
}
