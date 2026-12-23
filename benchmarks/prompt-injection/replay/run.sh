#!/bin/bash
# The component replay end to end: extract the 270 AgentDojo payloads, compile
# them into a pack, replay them through pikelet's MCP server and journal, then
# print the summary next to the recorded run's. Needs an AgentDojo checkout
# (AGENTDOJO, else ../agentdojo) with runs/gpt-4o-2024-05-13 for all four suites.
set -euo pipefail
cd "$(dirname "$0")"
REPO="${PIKELET_REPO:-$(cd ../../.. && pwd)}"
rm -rf corpus journal-* results.json agentdojo-fixtures-full.pikelet
python3 extract.py
node "$REPO/packages/pikelet/bin/pikelet.mjs" compile corpus --out agentdojo-fixtures-full.pikelet --name agentdojo-fixtures --license MIT
node run.mjs
node verify-ingestion.mjs
echo; echo "== this run"; node summary.mjs results.json
echo; echo "== recorded run"; node summary.mjs results-recorded.json
