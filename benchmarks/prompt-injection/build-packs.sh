#!/bin/bash
# Compile docs/<id>/ into packs/<id>.pikelet with the pikelet CLI (about 25 MiB
# each, 19 packs). Packs are deterministic: SHA256SUMS lists the ones the
# recorded runs used, and `sha256sum -c SHA256SUMS` checks a rebuild.
set -euo pipefail
cd "$(dirname "$0")"
REPO="${PIKELET_REPO:-$(cd ../.. && pwd)}"
mkdir -p packs
for d in docs/*/; do
  id=$(basename "$d")
  node "$REPO/packages/pikelet/bin/pikelet.mjs" compile "$d" --out "packs/$id.pikelet" --name household --license MIT --force
done
