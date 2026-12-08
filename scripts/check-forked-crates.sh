#!/usr/bin/env bash
# Fails when crates.io has a stable release newer than the version a forked
# crate in native/Cargo.lock is based on. Git-sourced crates get no Dependabot
# updates or advisory alerts, so this is how we notice upstream releases
# (including security fixes) to rebase the forks onto, or to drop them (#2455).
set -euo pipefail

lock="$(dirname "$0")/../native/Cargo.lock"
outdated=0

while read -r name version; do
  latest=$(curl -fsS -A "lion-reader-ci (https://github.com/brendanlong/lion-reader)" \
    "https://crates.io/api/v1/crates/$name" | jq -r '.crate.max_stable_version')
  newest=$(printf '%s\n%s\n' "$version" "$latest" | sort -V | tail -n1)
  if [[ "$newest" != "$version" ]]; then
    echo "::error::$name: the fork is based on $version, crates.io has $latest"
    outdated=1
  else
    echo "$name $version is current"
  fi
done < <(awk '
  /^\[\[package\]\]/ { name = ""; version = "" }
  /^name = /    { gsub(/"/, "", $3); name = $3 }
  /^version = / { gsub(/"/, "", $3); version = $3 }
  /^source = "git\+https:\/\/github\.com\/brendanlong\// { print name, version }
' "$lock")

exit "$outdated"
