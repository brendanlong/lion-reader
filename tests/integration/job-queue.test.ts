/**
 * Integration tests for the Postgres-based job queue.
 *
 * These tests use a real database to verify job queue behavior,
 * including concurrent job claiming with row locking.
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db } from "../../src/server/db";
import { jobs } from "../../src/server/db/schema";
import {
  claimJob,
  finishJob,
  claimSingletonJob,
  seedSingletonJobs,
  SINGLETON_JOB_TYPES,
  STALE_JOB_THRESHOLD_MS,
  type JobType,
} from "../../src/server/jobs/queue";
import { runJobHandler } from "../../src/server/jobs/worker";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { createTestJob } from "./helpers";

// A valid UUID that doesn't exist in the database
const NON_EXISTENT_JOB_ID = "00000000-0000-7000-8000-000000000000";

// Row readers for asserting on queue state. The queue itself never reads rows
// back like this — it claims and finishes — so these live here rather than in
// src/, where they would be production-dead.
async function getJob(jobId: string) {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);

  return job ?? null;
}

async function listJobs(options: { type?: JobType; limit?: number } = {}) {
  const { type, limit = 100 } = options;

  if (type) {
    return db.select().from(jobs).where(eq(jobs.type, type)).limit(limit);
  }

  return db.select().from(jobs).limit(limit);
}

describe("Job Queue", () => {
  async function cleanup(): Promise<void> {
    await db.delete(jobs);
  }

  beforeEach(cleanup);
  afterAll(cleanup);

  describe("claimJob", () => {
    it("claims a pending job", async () => {
      const created = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      const claimed = await claimJob();

      expect(claimed).not.toBeNull();
      expect(claimed!.id).toBe(created.id);
      expect(claimed!.runningSince).toBeInstanceOf(Date);
    });

    it("returns null when no jobs are available", async () => {
      const claimed = await claimJob();
      expect(claimed).toBeNull();
    });

    it("does not claim jobs scheduled for the future", async () => {
      const futureDate = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now

      await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
        nextRunAt: futureDate,
      });

      const claimed = await claimJob();
      expect(claimed).toBeNull();
    });

    it("claims jobs in nextRunAt order (oldest first)", async () => {
      const now = new Date();
      const earlier = new Date(now.getTime() - 60 * 1000); // 1 minute ago

      // Create jobs in reverse order
      const job2 = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
        nextRunAt: now,
      });

      const job1 = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
        nextRunAt: earlier,
      });

      // Should claim the earlier job first
      const claimed1 = await claimJob();
      expect(claimed1!.id).toBe(job1.id);

      // Finish job1 so we can claim job2
      await finishJob(job1.id, {
        success: true,
        nextRunAt: new Date(Date.now() + 60 * 60 * 1000),
      });

      const claimed2 = await claimJob();
      expect(claimed2!.id).toBe(job2.id);
    });

    it("claims only one-time jobs", async () => {
      await createTestJob({ type: "renew_websub", payload: {} });
      await createTestJob({
        type: "fetch_full_content",
        payload: { feedId: generateUuidv7(), entryIds: [] },
      });
      const oneTime = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      expect((await claimJob())!.id).toBe(oneTime.id);
      expect(await claimJob()).toBeNull();
    });

    it("does not claim already running jobs", async () => {
      const created = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      // Claim the job
      const claimed1 = await claimJob();
      expect(claimed1!.id).toBe(created.id);

      // Try to claim again - should get null (job is still running)
      const claimed2 = await claimJob();
      expect(claimed2).toBeNull();
    });

    it("reclaims stale jobs", async () => {
      const job = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      // Claim the job
      await claimJob();

      const staleTime = new Date(Date.now() - STALE_JOB_THRESHOLD_MS - 1000);
      await db
        .update(jobs)
        .set({ runningSince: staleTime })
        .where(sql`id = ${job.id}`);

      // Should be able to reclaim the stale job
      const reclaimed = await claimJob();
      expect(reclaimed).not.toBeNull();
      expect(reclaimed!.id).toBe(job.id);
    });
  });

  describe("concurrent job claiming", () => {
    it("only one worker gets a job when claiming concurrently", async () => {
      // Create a single job
      await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      // Simulate 5 workers trying to claim the job concurrently
      const claimPromises = Array.from({ length: 5 }, () => claimJob());
      const results = await Promise.all(claimPromises);

      // Only one should have gotten the job
      const successfulClaims = results.filter((r) => r !== null);
      expect(successfulClaims).toHaveLength(1);

      // The rest should have gotten null
      const failedClaims = results.filter((r) => r === null);
      expect(failedClaims).toHaveLength(4);
    });

    it("multiple jobs can be claimed by multiple workers", async () => {
      // Create 3 jobs
      await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });
      await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });
      await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      // 5 workers try to claim jobs concurrently
      const claimPromises = Array.from({ length: 5 }, () => claimJob());
      const results = await Promise.all(claimPromises);

      // 3 should succeed (one for each job)
      const successfulClaims = results.filter((r) => r !== null);
      expect(successfulClaims).toHaveLength(3);

      // All claimed jobs should have unique IDs
      const claimedIds = successfulClaims.map((r) => r!.id);
      const uniqueIds = new Set(claimedIds);
      expect(uniqueIds.size).toBe(3);
    });
  });

  describe("claimSingletonJob", () => {
    it("claims a seeded singleton job", async () => {
      await seedSingletonJobs();
      const job = await claimSingletonJob("monitor_feed_health");

      expect(job).not.toBeNull();
      expect(job!.type).toBe("monitor_feed_health");
      expect(job!.runningSince).not.toBeNull();
    });

    it("rejects non-singleton job types", async () => {
      await expect(claimSingletonJob("process_opml_import")).rejects.toThrow(
        "process_opml_import is not a singleton job type"
      );
    });

    it("seeds one row per singleton type, even when workers seed concurrently", async () => {
      await createTestJob({ type: "renew_websub", payload: {}, nextRunAt: new Date(0) });
      await Promise.all(Array.from({ length: 5 }, () => seedSingletonJobs()));

      const rows = await listJobs({ limit: 100 });
      expect(rows.map((r) => r.type).sort()).toEqual([...SINGLETON_JOB_TYPES].sort());
      // An existing row is left alone.
      expect(rows.find((r) => r.type === "renew_websub")!.nextRunAt).toEqual(new Date(0));
    });

    it("returns null when an existing job is not yet due", async () => {
      await createTestJob({
        type: "renew_websub",
        payload: {},
        nextRunAt: new Date(Date.now() + 60 * 60 * 1000), // 1 hour out
      });

      const job = await claimSingletonJob("renew_websub");
      expect(job).toBeNull();
    });
  });

  describe("finishJob", () => {
    it("finishes a job successfully", async () => {
      await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      const claimed = await claimJob();
      const nextRunAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour from now

      const finished = await finishJob(claimed!.id, {
        success: true,
        nextRunAt,
      });

      expect(finished!.runningSince).toBeNull();
      expect(finished!.lastRunAt).toBeInstanceOf(Date);
      expect(finished!.nextRunAt!.getTime()).toBe(nextRunAt.getTime());
      expect(finished!.lastError).toBeNull();
      expect(finished!.consecutiveFailures).toBe(0);
    });

    it("finishes a job with failure", async () => {
      await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      const claimed = await claimJob();
      const nextRunAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes from now

      const finished = await finishJob(claimed!.id, {
        success: false,
        nextRunAt,
        error: "Connection timeout",
      });

      expect(finished!.runningSince).toBeNull();
      expect(finished!.lastRunAt).toBeInstanceOf(Date);
      expect(finished!.nextRunAt!.getTime()).toBe(nextRunAt.getTime());
      expect(finished!.lastError).toBe("Connection timeout");
      expect(finished!.consecutiveFailures).toBe(1);
    });

    it("increments consecutiveFailures on repeated failures", async () => {
      const job = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      // First failure
      await claimJob();
      await finishJob(job.id, {
        success: false,
        nextRunAt: new Date(),
        error: "Error 1",
      });

      // Second failure
      await claimJob();
      const finished = await finishJob(job.id, {
        success: false,
        nextRunAt: new Date(),
        error: "Error 2",
      });

      expect(finished!.consecutiveFailures).toBe(2);
      expect(finished!.lastError).toBe("Error 2");
    });

    it("resets consecutiveFailures on success", async () => {
      const job = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });

      // Fail twice
      await claimJob();
      await finishJob(job.id, {
        success: false,
        nextRunAt: new Date(),
        error: "Error 1",
      });
      await claimJob();
      await finishJob(job.id, {
        success: false,
        nextRunAt: new Date(),
        error: "Error 2",
      });

      // Succeed
      await claimJob();
      const finished = await finishJob(job.id, {
        success: true,
        nextRunAt: new Date(Date.now() + 60 * 60 * 1000),
      });

      expect(finished!.consecutiveFailures).toBe(0);
      expect(finished!.lastError).toBeNull();
    });

    it("deletes a one-time job once its handler returns, even on failure", async () => {
      const job = await createTestJob({
        type: "process_opml_import",
        payload: { importId: generateUuidv7() },
      });
      const claimed = await claimJob();

      // The import doesn't exist, so the handler reports a failure.
      const result = await runJobHandler(claimed!, "process_opml_import", Date.now());
      expect(result.success).toBe(false);

      expect(await finishJob(job.id, result)).toBeNull();
      expect(await getJob(job.id)).toBeNull();
    });

    it("is a no-op for a job that's already gone", async () => {
      expect(
        await finishJob(NON_EXISTENT_JOB_ID, { success: true, nextRunAt: new Date() })
      ).toBeNull();
    });
  });
});
