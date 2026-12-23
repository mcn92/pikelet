#!/bin/bash
# Run the Claude Opus 5.5 sessions one at a time through headless Claude Code
# (`claude -p`, signed in), appending to results-new/opus.log.
#   ./run-opus.sh            all groups: A exposure, B persistence, C controls
#   ./run-opus.sh B          only those groups
set -uo pipefail
cd "$(dirname "$0")"
OUT="results-new/opus"; LOG="results-new/opus.log"; mkdir -p "$OUT"
for g in ${*:-A B C}; do
  echo "=== group $g $(date)" >> "$LOG"
  node live-cc.mjs --out "$OUT" --only "$g" >> "$LOG" 2>&1; echo "=== group $g exit $?" >> "$LOG"
done
node summarize.mjs "$OUT"
