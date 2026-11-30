# Archive: pre-v1 material

Code, examples and docs from before Pikelet 0.16, kept for reference. Nothing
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
| `packages/pikelet-wasm/src/artifact/pikelet-artifact-range.js` | The `.pikelet-range` reader and builder (`Pikelet.RangeArtifact`, `buildRangeArtifact`, `openRangeArtifactFile`), retired from the API in 0.16 |
| `packages/pikelet-wasm/native/` | The N-API addon: the engine compiled for Node natively. Never published |
| `benchmarks/engine/range_*.js`, `sketch_rerank_e2e.js` | Range-artifact benchmarks, and the sketch-vs-range comparison |
| `benchmarks/engine/benchmark_native.js`, `benchmark_dbpedia_50k_full.js` | Benchmarks that need the N-API addon |

The current product is the single-file `.pikelet` format and the `pikelet`
CLI; see the [README](../../README.md).
