import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { defineConfig, devices } from "@playwright/test";

/**
 * Playwright E2E test configuration.
 *
 * Run with `pnpm test:e2e` so that .env.test is loaded (the tests and the app
 * server both need the test database and Redis). Requires the docker-compose
 * Postgres and Redis services to be running, like the integration tests.
 *
 * The web server is started automatically against the test database. Tests
 * seed their own users/feeds directly in the database (see tests/e2e/helpers.ts)
 * and inject a session cookie, so no UI login flow is needed.
 */

const PORT = process.env.E2E_PORT ? parseInt(process.env.E2E_PORT, 10) : 4983;
const BASE_URL = `http://localhost:${PORT}`;

// E2E_IMAGE names a production Docker image to test (CI builds it from the
// Dockerfile), so e2e exercises exactly what ships. Without it, run the dev
// server for fast iteration, or set E2E_PRODUCTION=true to test a host
// production build (`pnpm build && pnpm build:server` first).
const image = process.env.E2E_IMAGE;
const useProductionBuild = !!image || process.env.E2E_PRODUCTION === "true";

const serverEnv: Record<string, string> = {
  PORT: String(PORT),
  // .env.test sets NODE_ENV=test, but the app server should run in
  // development or production mode (DATABASE_URL/REDIS_URL still come
  // from .env.test via inherited process env, which Next.js never
  // overrides).
  NODE_ENV: useProductionBuild ? "production" : "development",
  // Exercise the Prometheus metric registration paths in the production
  // build, where metrics.ts is split across multiple module graphs and a
  // metric registered outside the idempotent getOrCreate* helpers crashes
  // the app on the second module-graph evaluation (this is what took the
  // site down when #1293 and #1296 landed together). With metrics disabled
  // the whole registration path is skipped and such a regression sails
  // through CI. Only in the production build: the dev server shares one
  // module graph (so the crash can't occur) and would just contend for the
  // metrics server's port.
  ...(useProductionBuild ? { METRICS_ENABLED: "true" } : {}),
};

// A container doesn't inherit the host environment, so pass through by name
// (`-e NAME`) everything the host server would get: serverEnv plus the env
// files the test:e2e scripts load. Host networking reaches the test
// Postgres/Redis on localhost and serves on PORT.
function imageCommand(image: string): string {
  const envFiles = [".env.test", ".env.local-services.test"].filter((file) => existsSync(file));
  const names = new Set([
    ...Object.keys(serverEnv),
    ...envFiles.flatMap((file) => Object.keys(parseEnv(readFileSync(file, "utf8")))),
  ]);
  return [
    "docker run --rm --network host",
    ...[...names].map((name) => `-e ${name}`),
    image,
    "node dist/server.js",
  ].join(" ");
}

export default defineConfig({
  testDir: "./tests/e2e",
  // Tests share one database and one app server; run serially to avoid
  // cross-test interference.
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // Generous timeouts: the Next.js dev server compiles routes on first request.
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: BASE_URL,
    navigationTimeout: 120_000,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: {
    command: image ? imageCommand(image) : useProductionBuild ? "pnpm start" : "pnpm dev:next",
    // Every server drains and exits on SIGTERM; docker run forwards it, so
    // --rm then removes the container, which the default SIGKILL would orphan.
    gracefulShutdown: { signal: "SIGTERM", timeout: 30_000 },
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: serverEnv,
  },
});
