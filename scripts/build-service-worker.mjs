#!/usr/bin/env node
/**
 * Bundle service-worker/index.ts into public/sw.js, which next build then
 * serves as a static file. Runs as part of `pnpm build`.
 */

import * as esbuild from "esbuild";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

await esbuild.build({
  entryPoints: [resolve(rootDir, "service-worker/index.ts")],
  outfile: resolve(rootDir, "public/sw.js"),
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2017",
  minify: true,
  sourcemap: true,
  tsconfig: resolve(rootDir, "service-worker/tsconfig.json"),
  logLevel: "info",
});
