# Search service

A Tantivy index of entries, synced from Postgres, answering owner-filtered
BM25 top-k queries over a private HTTP API. It exists because Postgres
full-text search can't rank a user's matches without reading every user's:
the GIN index on `entries.search_vector` spans all of them, and ranking reads
every match's TOASTed tsvector, so a common word read ~110,000 pages cold on
the bench seed. Measurements: #2499. Deploy: `fly.search.toml`, and
"Search Service" in `docs/DEPLOYMENT.md`.

The app never trusts it for visibility (SECURITY.md §7): it asks for
candidates among the owners of the user's active subscriptions, plus the ids
of entries the user sees through no active owner, and re-checks every hit
against `visible_entries` in Postgres. A stale or wrong document here costs a
result, never shows an entry to a user who can't see it.

## Decisions

- **Its own deploy, in the native workspace**: a separate process and Fly app
  (one machine, so a deploy restarts it), sharing the workspace's lockfile and
  CI checks. `native/build.mjs` leaves it out of the app image.
- **The owner filter isn't a query clause.** Tantivy runs block-max WAND only
  for pure term unions/intersections, and a filter clause makes it score every
  match. `OwnerFilteredWeight` (`src/search.rs`) filters inside the pruned
  iteration instead, or intersects with the owners' postings when they're the
  smaller set.
- **Feed floors**: a feed's documents below the first entry the user holds
  from it are dropped (ids are UUIDv7). Without them a new subscriber to a
  long-lived feed gets pages mostly of entries they can't see.
- **The sync cursor lives in the commit payload**, so it commits atomically
  with the documents it covers, and an index rebuilt on an empty volume starts
  from scratch.

## Running locally

```bash
SEARCH_INDEX_DIR=/some/real/disk/index SEARCH_SERVICE_TOKEN=<32+ chars> \
  cargo run --release --manifest-path native/Cargo.toml -p lion-reader-search
```

It listens on `127.0.0.1:7700`. Keep the index on a real disk (not tmpfs) when
measuring cold queries, or evicting the page cache measures nothing.
