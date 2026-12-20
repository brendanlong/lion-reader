/**
 * Internal metrics HTTP server
 *
 * Runs a minimal HTTP server on an internal port (not exposed via Fly.io's
 * http_service) for Prometheus scraping. This keeps metrics off the public
 * internet while allowing Fly.io's internal scraper to collect them.
 */

import { createServer, type Server } from "node:http";
import { metricsEnabled, registry } from "./metrics";
import { collectAllMetrics } from "./collect";
import { logger } from "@/lib/logger";

/**
 * Each process's metrics port, which also serves its `/health`. fly.toml's
 * `[[metrics]]` scrape these and its `[checks]` probe the worker's and the
 * Discord bot's: change them together.
 */
export const METRICS_PORTS = { app: 9091, worker: 9092, discordBot: 9093 } as const;

let server: Server | null = null;

/**
 * Health check response from a liveness checker.
 */
export interface HealthCheckResult {
  status: "healthy" | "unhealthy";
  details?: Record<string, unknown>;
}

/**
 * Function that checks whether the process is healthy beyond just being alive.
 * Used by the worker to report whether the job loop is making progress.
 */
export type HealthChecker = () => HealthCheckResult;

let healthChecker: HealthChecker | null = null;

/**
 * Registers a health checker function that the /health endpoint will use.
 * When set, /health returns 503 if the checker reports unhealthy.
 */
export function setHealthChecker(checker: HealthChecker): void {
  healthChecker = checker;
}

/**
 * Starts the internal metrics HTTP server.
 *
 * The server responds to GET /metrics with Prometheus-formatted metrics.
 * All other requests return 404.
 *
 * @param port - Port to listen on
 * @param options.includeDatabaseMetrics - Whether this process reports the
 *   database-wide gauges (see collectAllMetrics)
 * @returns The server instance, or null if metrics are disabled
 */
export function startMetricsServer(
  port: number,
  { includeDatabaseMetrics = false }: { includeDatabaseMetrics?: boolean } = {}
): Server | null {
  if (!metricsEnabled) {
    logger.info("Metrics disabled, skipping internal metrics server");
    return null;
  }

  if (server) {
    logger.warn("Metrics server already running");
    return server;
  }

  server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      try {
        await collectAllMetrics(includeDatabaseMetrics);

        const metrics = await registry.metrics();
        res.writeHead(200, { "Content-Type": registry.contentType });
        res.end(metrics);
      } catch (error) {
        logger.error("Failed to collect metrics", {
          error: error instanceof Error ? error.message : "Unknown error",
        });
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal Server Error");
      }
    } else if (req.method === "GET" && req.url === "/health") {
      // Health check for Fly.io - checks process liveness and worker progress
      if (healthChecker) {
        const result = healthChecker();
        const statusCode = result.status === "healthy" ? 200 : 503;
        res.writeHead(statusCode, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result));
      } else {
        // Fallback: just confirm the process is running
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "healthy" }));
      }
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    }
  });

  // Without an 'error' listener a bind failure (e.g. EADDRINUSE) emits an
  // unhandled 'error' event that crashes the whole process. The metrics server
  // is non-essential — losing scrapes must never take down the app (or an e2e
  // run) — so log and carry on instead.
  server.on("error", (error) => {
    logger.error("Internal metrics server error", {
      port,
      error: error instanceof Error ? error.message : String(error),
    });
  });

  server.listen(port, () => {
    logger.info("Internal metrics server started", { port });
  });

  return server;
}

/**
 * Stops the internal metrics HTTP server.
 */
export function stopMetricsServer(): Promise<void> {
  return new Promise((resolve) => {
    if (!server) {
      resolve();
      return;
    }

    server.close(() => {
      logger.info("Internal metrics server stopped");
      server = null;
      resolve();
    });
  });
}
