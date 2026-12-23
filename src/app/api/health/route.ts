import { NextResponse } from "next/server";
import { buildConfig } from "@/server/config/env";
import { overallHealthStatus, runHealthChecks } from "@/server/health";

/**
 * Health check for Fly's http_service check and the canary deploy gate.
 * 503 when the machine can't serve the app; 200 when healthy or degraded
 * (see overallHealthStatus).
 */
export async function GET(): Promise<NextResponse> {
  const checks = await runHealthChecks();
  const status = overallHealthStatus(checks);

  return NextResponse.json(
    {
      status,
      timestamp: new Date().toISOString(),
      version: process.env.npm_package_version,
      commit: buildConfig.commitSha,
      buildTime: buildConfig.buildTime,
      checks,
    },
    { status: status === "unhealthy" ? 503 : 200 }
  );
}
