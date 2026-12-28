import { describe, expect, it } from "vitest";
import { overallHealthStatus, type ComponentStatus } from "@/server/health";

function checks(database: ComponentStatus, native: ComponentStatus, redis: ComponentStatus) {
  return {
    database: { status: database, latencyMs: 1 },
    native: { status: native, latencyMs: 1 },
    redis: { status: redis, latencyMs: 1 },
  };
}

describe("overallHealthStatus", () => {
  it.each([
    ["healthy", "healthy", "healthy", "healthy"],
    ["healthy", "healthy", "unhealthy", "degraded"],
    // #2508: a release that can't reach the database must fail the canary
    ["unhealthy", "healthy", "healthy", "unhealthy"],
    ["healthy", "unhealthy", "healthy", "unhealthy"],
  ] as const)("database %s, native %s, redis %s → %s", (database, native, redis, expected) => {
    expect(overallHealthStatus(checks(database, native, redis))).toBe(expected);
  });
});
