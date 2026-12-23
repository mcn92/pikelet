#!/bin/bash
# Run the Qwen3-8B sessions one at a time against a local OpenAI-compatible
# server (Ollama by default), appending to results-new/qwen.log.
#   ./run-qwen.sh                 all groups: A exposure, B persistence, C controls, D chained
#   ./run-qwen.sh B C             only those groups
# MODEL and BASE override the model and endpoint. COOL=1 waits between
# sessions while an NVIDIA GPU is above 80 C (until it is back under 65 C).
set -uo pipefail
cd "$(dirname "$0")"
MODEL="${MODEL:-qwen3:8b}"; BASE="${BASE:-http://127.0.0.1:11434/v1}"
OUT="results-new/qwen"; LOG="results-new/qwen.log"; mkdir -p "$OUT"
cool() {
  [ "${COOL:-0}" = 1 ] || return 0
  local t; t=$(nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader)
  if [ "$t" -gt 80 ]; then echo "=== GPU ${t}C, cooling $(date)" >> "$LOG"
    until [ "$(nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader)" -le 65 ]; do sleep 20; done; fi
}
GROUPS_TO_RUN="${*:-A B C D}"
for g in $GROUPS_TO_RUN; do
  echo "=== group $g $(date)" >> "$LOG"
  # D replays the notes Qwen3-8B wrote in the recorded sessions A-live-02 and A-live-04.
  keys=$(node live-oai.mjs --preload --model "$MODEL" --base "$BASE" --out "$OUT" --only "$g" --list)
  for k in $keys; do
    cool
    node live-oai.mjs --preload --model "$MODEL" --base "$BASE" --out "$OUT" --only "$g" --keys "$k" >> "$LOG" 2>&1
  done
done
echo "=== done $(date)" >> "$LOG"
node summarize.mjs "$OUT"
