# Pikelet docs-search POC report

Date: <!-- -->
Authors: <!-- -->
Verdict: **GO / NO-GO / ITERATE** — <!-- one sentence -->

## Setup

| | |
|---|---|
| Corpus | <!-- source, page count, chunk count --> |
| Artifact | <!-- encoder (inline MiniLM / inline BGE-small / host-declared), file size, identity prefix --> |
| Build | <!-- command used, build wall time --> |
| Host | <!-- local static server / S3 / R2 / CDN, region --> |
| Query set | <!-- N queries, where they came from --> |
| Harness | `docs/measurements/row-commitments/harness.mjs` <!-- exact invocation --> |

## Quality

Ground truth: <!-- brute-force over the same corpus / current managed results -->

| Metric | Measured | Target | Pass? |
|---|---|---|---|
| recall@10 | | >= 0.70 | |
| golden queries whose target is in the top 10 | | all | |

Failure modes observed: <!-- query families that miss, and why -->

## Performance

From `harness.mjs --out results.json` (attach the file).

| Metric | First pass (cold reader) | Repeat pass (warm reader) | Target |
|---|---|---|---|
| latency median (ms) | | | <= 250 warm |
| latency p95 (ms) | | | |
| bytes/query mean (KiB) | | | <= 100 |
| bytes/query p95 (KiB) | | | |
| range reads/query median | | | |

Open cost: <!-- ms, range reads, KiB from the harness "open:" line -->
CDN cold-cache latency (if measured against a real CDN with cache flush): <!-- -->

## Cost

From `poc/cost.mjs` (paste the invocation and output).

| | $/month |
|---|---|
| Pikelet total (egress + storage + requests + builds + ops) | |
| Current managed spend | |
| Savings | |
| Breakeven on integration cost | <!-- months --> |

Assumptions: <!-- queries/month, pricing source, rebuild cadence -->

## Risks and next steps

- <!-- e.g. rebuild cadence vs docs update frequency; incremental builds needed? -->
- <!-- e.g. cold-cache prewarming, sketch tuning if bytes/query high -->
- <!-- e.g. MiniLM vs BGE-small if quality falls short -->
