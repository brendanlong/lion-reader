# Background Jobs (`src/server/jobs/`)

This file governs the Postgres-based background job queue, its handlers, and the worker, which also runs feed fetches. Feed fetches aren't jobs: a feed's row is its own schedule (`src/server/feed/fetch-schedule.ts`). See the pipeline diagram `docs/diagrams/feed-fetcher.d2` when working on feed fetches, and `src/server/feed/CLAUDE.md` for the fetching/WebSub rules they enforce.

## Handler layout

`handlers/` holds **one file per job type** (`process_opml_import` ⇒ `handlers/process-opml-import.ts`), plus `fetch-feed.ts` for feed fetches; `handlers/types.ts` holds the shared `JobHandlerResult`. Adding a job type means adding a file plus its `JOB_DEFINITIONS` (`queue.ts`) entry — never appending to an existing handler's file.

A handler is **scheduling glue, not business logic**: it decides `nextRunAt` and maps an outcome to a `JobHandlerResult` (a singleton on a fixed cadence declares `intervalMs` instead and returns only metadata). The work itself belongs in `src/server/services/` so tRPC/MCP/compat callers can reuse it (e.g. `process_opml_import` ⇒ `services/imports.ts`). `fetch-feed.ts` is the exception — the feed-fetch pipeline has no non-worker caller.

**Every handler must be idempotent.** A job or feed fetch still running past `STALE_JOB_THRESHOLD_MS` (`queue.ts`) is claimed again, and nothing stops the first run, so two runs can overlap; don't add leases or fencing to prevent that.
