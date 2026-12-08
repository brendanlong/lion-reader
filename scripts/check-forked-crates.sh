#!/usr/bin/env bash
# Fails when crates.io has a stable release newer than the version a forked
# crate in native/Cargo.lock is based on. Git-sourced crates get no Dependabot
# updates or advisory alerts, so this is how we notice upstream releases
# (including security fixes) to rebase the forks onto, or to drop them (#2455).
#
# `sort -V` isn't semver: a pre-release fork version would hide its release,
# and build metadata would flag an equal one. Our forks use neither.
set -euo pipefail

lock="$(dirname "$0")/../native/Cargo.lock"
forks=$(awk '
  /^\[\[package\]\]/ { name = ""; version = "" }
  /^name = /    { gsub(/"/, "", $3); name = $3 }
  /^version = / { gsub(/"/, "", $3); version = $3 }
  /^source = "git\+https:\/\/github\.com\/brendanlong\// { print name, version }
' "$lock")
if [[ -z "$forks" ]]; then
  echo "::error::no forked crates found in $lock; has the source URL changed?"
  exit 1
fi

outdated=0
while read -r name version; do
  latest=$(curl -fsS --max-time 30 --retry 3 \
    -A "lion-reader-ci (https://github.com/brendanlong/lion-reader)" \
    "https://crates.io/api/v1/crates/$name" | jq -r '.crate.max_stable_version // empty')
  if [[ -z "$latest" ]]; then
    echo "::error::$name: crates.io reports no stable version"
    outdated=1
    continue
  fi
  newest=$(printf '%s\n%s\n' "$version" "$latest" | sort -V | tail -n1)
  if [[ "$newest" != "$version" ]]; then
    echo "::error::$name: the fork is based on $version, crates.io has $latest"
    outdated=1
  else
    echo "$name $version is current"
  fi
  sleep 1
done <<<"$forks"

exit "$outdated"
