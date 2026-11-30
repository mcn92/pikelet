# Archive: pre-v1 material

Code, examples and docs from before Pikelet 1.0, kept for reference. Nothing
here is built, tested, linted or published, and it may not run against the
current packages. Each folder keeps its git history from where it used to
live (`git log --follow <path>`).

| Path | What it was |
|---|---|
| `examples/legacy/` | Examples for the raw HNSW engine and live-server deployments: a catalog-hydration demo, the edge docs-search Worker with a student encoder, the full reference Worker, and the `.pikelet-range` artifact demo |
| `examples/technical-demo.html` | A no-bundler browser page driving the raw engine |
| `docs-site/` | The Docusaurus documentation site, built with the Pikelet Docusaurus plugin |
| `scripts/benchmark-range-storage.mjs`, `scripts/benchmark-search-ledger.mjs` | Storage and query-cost benchmarks for range artifacts |
| `test/test_worker_features.js` | Integration test for `examples/legacy/reference-worker` |

The current product is the single-file `.pikelet` format and the `pikelet`
CLI; see the [README](../../README.md).
