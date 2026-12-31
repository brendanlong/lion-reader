# Search service (prototype)

A Tantivy index of entries, synced from Postgres, answering owner-filtered
BM25 top-k queries over a private HTTP API. It exists because the GIN index on
`entries.search_vector` spans every user, and ranking reads every match's
TOASTed tsvector: a common word reads ~110,000 pages cold on the bench seed.

The app never trusts it for visibility: it asks for candidates among the
owners of the user's active subscriptions and re-checks every hit against
`visible_entries` in Postgres. A stale or wrong document here costs a result,
never shows an entry to a user who can't see it (SECURITY.md §7).

## Decisions

- **Its own crate, outside `native/`**: `native/` is built into the app image
  on every build, and this is a separate process with its own deploy.
- **The owner filter isn't a query clause.** Tantivy runs block-max WAND only
  for pure term unions/intersections, and a filter clause makes it score every
  match. `OwnerFilteredWeight` (`src/search.rs`) filters inside the pruned
  iteration instead, or intersects with the owners' postings when they're the
  smaller set.
- **Feed floors**: a feed's documents below the first entry the user holds
  from it are dropped (ids are UUIDv7). Without them a new subscriber to a
  long-lived feed gets pages mostly of entries they can't see.
- **`MADV_RANDOM` on the index mappings** (`SEARCH_MMAP_ADVICE`): queries touch
  scattered pages, and readahead multiplied cold reads 25x on a disk with
  8 MB readahead.
- **The sync cursor lives in the commit payload**, so it commits atomically
  with the documents it covers and a rebuilt index starts from scratch.

## Running locally

```bash
cargo build --release --manifest-path services/search/Cargo.toml
SEARCH_INDEX_DIR=services/search/data/index SEARCH_SERVICE_TOKEN=<32+ chars> \
  services/search/target/release/lion-reader-search      # listens on 127.0.0.1:7700
SEARCH_SERVICE_TOKEN=… pnpm search:index rebuild --create-index
SEARCH_SERVICE_TOKEN=… pnpm search:index query --user-idx 0 --q wenquilam
```

`scripts/search-index/cli.ts` lists the commands; `cold-query.sh` there
measures one query with the index evicted from the page cache. Keep the index
on a real disk (not tmpfs), or page-cache eviction measures nothing.
