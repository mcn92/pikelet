#!/usr/bin/env bash
# stage-release.sh <version> <directory with both tarballs>
#
# Stages pikelet-wasm on npm, waits until the maintainer has approved it and
# npm serves it, then stages pikelet, which pins it. Run by
# .github/workflows/release.yml; RELEASING.md has the steps around it.
# A package whose version is already live is skipped.

set -euo pipefail

VERSION="$1"
DIR="$2"
POLL_SECONDS="${POLL_SECONDS:-20}"
POLLS="${POLLS:-180}"

DIST=latest
case "$VERSION" in *-*) DIST=next ;; esac

# Live means listed and downloadable: npm lists a version before every
# server has its tarball. The query string keeps a "not found" out of the
# cache that installs read.
live() {
  local url
  url="$(npm view "$1@$VERSION" dist.tarball --prefer-online 2>/dev/null)" || return 1
  [ -n "$url" ] || return 1
  curl -sf -o /dev/null "$url?check=$RANDOM$RANDOM"
}

stage() {
  if live "$1"; then
    echo "$1@$VERSION is already live; not staging it"
    return
  fi
  npm stage publish "$DIR/$1-$VERSION.tgz" --access public --tag "$DIST"
  echo "::notice::$1@$VERSION is staged. Approve it: https://www.npmjs.com/package/$1"
}

stage pikelet-wasm

for ((i = 1; i <= POLLS; i++)); do
  if live pikelet-wasm; then
    stage pikelet
    exit 0
  fi
  sleep "$POLL_SECONDS"
done

echo "::error::pikelet-wasm@$VERSION is not live after $((POLLS * POLL_SECONDS / 60)) minutes; pikelet was not staged. Approve pikelet-wasm on npmjs.com, then re-run this job."
exit 1
