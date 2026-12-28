import { sql } from "drizzle-orm";
import { logger } from "@/lib/logger";

/**
 * Dependency checks behind /api/health, which Fly's http_service check and the
 * canary deploy gate probe.
 */

export type ComponentStatus = "healthy" | "unhealthy";

export interface ComponentHealth {
  status: ComponentStatus;
  latencyMs: number;
}

export interface HealthChecks {
  database: ComponentHealth;
  native: ComponentHealth;
  redis: ComponentHealth;
}

export type OverallStatus = "healthy" | "degraded" | "unhealthy";

/**
 * Without the database or the native modules (the sanitizer fails closed), no
 * signed-in page works, so the machine is unhealthy: the canary must not roll
 * out a release that can't reach Postgres or load its binaries. Redis is
 * optional by design (src/server/redis/index.ts): rate limits fail open and
 * clients fall back to polling without SSE, so losing it only degrades.
 */
export function overallHealthStatus(checks: HealthChecks): OverallStatus {
  if (checks.database.status === "unhealthy" || checks.native.status === "unhealthy") {
    return "unhealthy";
  }
  return checks.redis.status === "unhealthy" ? "degraded" : "healthy";
}

/**
 * The response carries only statuses; the failure reason goes to the log,
 * since anyone can call this endpoint.
 */
async function timedCheck(name: string, check: () => Promise<void>): Promise<ComponentHealth> {
  const start = Date.now();
  try {
    await check();
    return { status: "healthy", latencyMs: Date.now() - start };
  } catch (error) {
    logger.error(`${name} health check failed`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return { status: "unhealthy", latencyMs: Date.now() - start };
  }
}

export async function runHealthChecks(): Promise<HealthChecks> {
  const [database, native, redis] = await Promise.all([
    timedCheck("Database", async () => {
      const { db } = await import("@/server/db");
      await db.execute(sql`SELECT 1`);
    }),
    // Each loader throws if its .node binary is missing or doesn't load (e.g.
    // a binary built for the wrong libc), which otherwise surfaces only on
    // the first request that needs it.
    timedCheck("Native modules", async () => {
      await Promise.all([
        import("@lion-reader/sanitizer"),
        import("@lion-reader/readability"),
        import("@lion-reader/feed-parser"),
        import("@lion-reader/markdown"),
        import("@lion-reader/speech-encoder"),
      ]);
    }),
    timedCheck("Redis", async () => {
      const { getRedisClient } = await import("@/server/redis");
      const redis = getRedisClient();
      if (!redis) {
        throw new Error("Redis is not configured (REDIS_URL not set)");
      }
      const result = await redis.ping();
      if (result !== "PONG") {
        throw new Error(`Unexpected PING response: ${result}`);
      }
    }),
  ]);
  return { database, native, redis };
}
