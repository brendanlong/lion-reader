# Search service

A Tantivy index of entries, synced from Postgres, answering owner-filtered
BM25 top-k queries over a private HTTP API. It exists because Postgres
full-text search can't rank a user's matches without reading every user's:
the GIN index on `entries.search_vector` spans all of them, and ranking reads
every match's TOASTed tsvector, so a common word read ~110,000 pages cold on
the bench seed. Measurements: #2499. Deploy: `fly.search.toml`, and
"Search Service" in `docs/DEPLOYMENT.md`.

It never decides visibility: SECURITY.md §7.

## Decisions

- **Its own deploy, in the native workspace**: a separate process and Fly app
  (one machine, so a deploy restarts it), sharing the workspace's lockfile and
  CI checks. `native/build.mjs` leaves it out of the app image.
- **The owner filter, feed floors and extra ids** are applied inside the
  query, not as a clause after it: `src/search.rs` says why.
- **The sync cursor lives in the commit payload**, so it commits atomically
  with the documents it covers, and an index rebuilt on an empty volume starts
  from scratch. A write commits only if the payload is still the one its
  writer read, so a sync run that overlaps another, or outlives the index it
  started on, can't move the cursor past entries it never sent.

## Running locally

```bash
SEARCH_INDEX_DIR=/some/real/disk/index SEARCH_SERVICE_TOKEN=<32+ chars> \
  cargo run --release --manifest-path native/Cargo.toml -p lion-reader-search
```

It listens on `127.0.0.1:7700`. Keep the index on a real disk (not tmpfs) when
measuring cold queries, or evicting the page cache measures nothing.
