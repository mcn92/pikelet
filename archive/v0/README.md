# Archive: pre-v1 material

Code, examples and docs retired before Pikelet 1.0, kept for reference. Nothing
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
| `packages/pikelet/src/calibrate.mjs`, `packages/pikelet-wasm/complete/retrieval-abstention.mjs` | The fitted `matchQuality` model (`retrieval-signals-v1`): the fitter and the reader-side scorer, retired in 0.17 |
| `scripts/calibration-harness.mjs` | Scored a pack's `matchQuality` against a labeled question set |
| `examples/one-file-search/` | The docs-corpus spike: `compile.mjs` (a kind-1 student-encoder pack, refused by the 0.17 reader), the six-asset `search-reader.mjs` with its `abstention.mjs`, `demo.mjs`, `test.mjs`, `test-file.mjs`, the first browser page (`web/index.html`, `main.mjs`, the `ablation` page, `serve.mjs`, `test-browser.mjs`), and the per-category student-encoder experiments (`pilot-`/`eval-wiki-student.mjs`, `phase1-`/`eval-wiki-category.mjs`, `cluster-wiki.py`). Retired in 0.17 |
| `benchmarks/beir/measure-inherited-fit.mjs`, `measure-bloom-pollution.mjs` | How an inherited fit and a chain's union vocabulary bloom held up under appends (LAYERED_PROFILE.md section 13) |

The current product is the single-file `.pikelet` format and the `pikelet`
CLI; see the [README](../../README.md).
