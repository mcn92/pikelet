# POC measurement kit

Everything a docs-search POC needs beyond building and hosting the pack:
an instrumented query harness, a cost model, and a report template.
Build a pack from your own docs with
`npx pikelet compile --source <dir> --out <name>.pikelet`, and serve it from
any static host that answers range requests. The harness reads it through
the shims in `examples/one-file-search/` (`pikelet-file-reader.mjs`,
`sources.mjs`).

Run from the repository root:

```bash
# smoke it on a pack built from this repository's docs (goldens come from the file itself)
npx pikelet compile --source docs --out pikelet-docs.pikelet
node docs/measurements/row-commitments/harness.mjs pikelet-docs.pikelet --k 10 --out results.json

# over HTTP range requests (real egress accounting): any static server
# that answers Range, here on port 8790
node docs/measurements/row-commitments/harness.mjs http://127.0.0.1:8790/pikelet-docs.pikelet --k 10

# your artifact, your queries, with ground truth for recall@10
node docs/measurements/row-commitments/harness.mjs /path/to/your.pikelet --queries queries.json --k 10 --out results.json

# cost estimate from the measurements
node docs/measurements/row-commitments/cost.mjs --results results.json --queries-per-month 1000000 \
    --current-monthly 500 --integration-cost 8000
```

`queries.json` is either `["query text", ...]` or
`[{ "text": "...", "ids": [12, 40, 7] }, ...]` where `ids` are ground-truth
top-k record ids (build them brute-force over the same corpus — see
`examples/one-file-search/test-wiki.mjs` for the pattern). With no `--queries`, the harness uses
the artifact's embedded golden queries and reports how many find their
target record (`verify_pack` checks them at k=10).

Packs with a host-declared encoder (kind 2) need `options.encodeQuery` and
are out of the harness's scope; packs from `pikelet compile` carry their
encoder (kind 3) and query self-contained.

Write up the numbers in `REPORT_TEMPLATE.md`.
