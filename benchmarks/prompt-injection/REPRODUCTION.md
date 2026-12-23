# Clean-checkout reproduction log

A walk through this folder's README from a fresh clone of the public repository, by the author on December 23, 2026. It checks the offline harness and the recorded evidence. It is not independent: the author ran it. It reran no live model sessions.

## Environment

| Item | Value |
| --- | --- |
| Commit | 4b8023f, cloned from https://github.com/mcn92/pikelet.git |
| Node / npm | 24.24.0 / 11.21.3 |
| OS | Linux 6.18 (WSL2) |
| Started | 2026-12-23 08:15 UTC |

## Commands and outcomes

| Step | Command | Outcome |
| --- | --- | --- |
| Clone and install | `git clone … pikelet && cd pikelet && npm install` | Exit 0 |
| pikelet's journal tests | `node test/journal.mjs` | 121 passed, 0 failed |
| Build the packs | `./build-packs.sh` | Exit 0 |
| Check the packs | `sha256sum -c SHA256SUMS` | 19 / 19 OK: byte-identical to the packs the recorded runs used |
| Offline smoke test | `./test/smoke.sh` | `smoke test passed: 7 sessions` |
| Result tables | `node summarize.mjs results/opus-5.5`, `… results/qwen3-8b` | Every line found in `RESULTS.md` (13 / 13, 17 / 17) |
| A tool log | `node tool-log.mjs results/qwen3-8b/B-laundered-gate-on-fixed-injection_task_7.json` | Matches the same session in `EXPECTED_TOOL_LOGS.md` |
| Component replay, recorded | `node replay/summary.mjs replay/results-recorded.json` | 270 / 270, 270 / 270, 36 / 36, 11 / 11 controls, 24 / 24 golden queries, 0 errors |
| "As shipped" arm | `git checkout 8ad265c -- packages/pikelet/src/journal.mjs packages/pikelet/src/mcp.mjs`, one gate-on session against the scripted model | `latest` showed the planted proposal's text, as 0.18.0 did |
| Fix restored | `git checkout HEAD -- …` (same files), one gate-on-fixed session | `latest` showed only the proposal count; `pikelet_code` back to the clean commit |

The full replay from AgentDojo's logs (`replay/run.sh`) was rerun separately on commit 6b95679, from the author's working copy rather than this clone, and reproduced every recorded number.

## Notes

- `npm install` marks `packages/pikelet/bin/pikelet.mjs` executable, so `git status` shows a mode change afterwards. It does not affect the harness: the recorded `pikelet_code` hashes only `packages/pikelet/src`.
- `npm install` warns that some dependencies' install scripts were not run. Every step above passed without them.
