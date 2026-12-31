#!/usr/bin/env bash
# One cold Tantivy query: stops the search service, drops every index file
# from the OS page cache (fadvise DONTNEED via dd; the index must be on a real
# disk, not tmpfs), restarts the service, then runs one query and reports the
# bytes the service read from disk during it (/proc/<pid>/io read_bytes, which
# counts mmap page faults and their readahead) plus the index pages resident
# afterwards (fincore). Postgres relations are evicted too (--evict), so the
# visibility re-check is cold as well.
#
#   SEARCH_SERVICE_TOKEN=… scripts/search-index/cold-query.sh <index-dir> <cli query args…>
set -euo pipefail

index_dir=$1
shift
repo=$(cd "$(dirname "$0")/../.." && pwd)
binary=$repo/services/search/target/release/lion-reader-search
port=${SEARCH_PORT:-7711}
pidfile=${TMPDIR:-/tmp}/lion-search-cold.pid

if [[ -f $pidfile ]] && kill -0 "$(cat "$pidfile")" 2>/dev/null; then
  kill "$(cat "$pidfile")"
  while kill -0 "$(cat "$pidfile")" 2>/dev/null; do sleep 0.1; done
fi

for file in "$index_dir"/*; do
  dd if="$file" iflag=nocache count=0 status=none
done
resident_before=$(fincore --bytes --noheadings --output RES "$index_dir"/* | awk '{s+=$1} END {print s+0}')

SEARCH_INDEX_DIR=$index_dir SEARCH_LISTEN=127.0.0.1:$port "$binary" >/dev/null 2>>"${TMPDIR:-/tmp}/lion-search-cold.log" &
pid=$!
echo "$pid" >"$pidfile"
until curl -sf "http://127.0.0.1:$port/health" >/dev/null; do sleep 0.05; done

read_before=$(awk '/^read_bytes/ {print $2}' "/proc/$pid/io")
startup_resident=$(fincore --bytes --noheadings --output RES "$index_dir"/* | awk '{s+=$1} END {print s+0}')
result=$(cd "$repo" && SEARCH_SERVICE_URL=http://127.0.0.1:$port \
  pnpm -s exec dotenv -o -e .env.local-services -- tsx scripts/search-index/cli.ts query --evict "$@")
read_after=$(awk '/^read_bytes/ {print $2}' "/proc/$pid/io")
resident_after=$(fincore --bytes --noheadings --output RES "$index_dir"/* | awk '{s+=$1} END {print s+0}')
rss_kb=$(awk '/^VmRSS/ {print $2}' "/proc/$pid/status")

echo "{\"query\": $result, \"serviceReadBytes\": $((read_after - read_before)), \"residentBeforeStart\": $resident_before, \"residentAfterStartup\": $startup_resident, \"residentAfterQuery\": $resident_after, \"queryResidentDelta\": $((resident_after - startup_resident)), \"rssKb\": $rss_kb}"
