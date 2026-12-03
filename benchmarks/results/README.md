# Engine benchmark results (release runs)

This directory holds the committed Pareto-frontier runs of the HNSW engine
(`benchmarks/engine/pareto_frontier.js`) against hnswlib and USearch. Raw
runs, ground-truth caches and graph caches land in `raw/` and are not
committed.

## Run environment

- Host: AMD Ryzen 9 4900HS, 8 logical CPUs, 12.5 GB RAM, linux/x64 (WSL2)
- Node: v26.12.1
- Protocol `pareto-v2`, on one core:
  - `k=10`, `M=12`, `efConstruction=75` for every configuration and dataset;
    `efSearch=10,20,40,60,80,100,150,200,300,500,800`.
  - Up to 10,000 queries; duplicate queries are dropped, so NYTimes uses
    9,877 and SIFT 9,999.
  - Recall is measured in one validated pass per `efSearch` over every
    query. It is tie-aware: a returned neighbour counts if its true distance
    is within the k-th true distance. Ground truth is verified against the
    dataset's own neighbour lists where it ships them.
  - Throughput is measured after 200 warm-up queries, over at least 5 s per
    repetition, with 3 to 10 repetitions (stopping at 2% coefficient of
    variation). 4 of the 440 points finished above 5%, all at `efSearch`
    60 or below; the highest is 10% (Pikelet u8 at `efSearch=10` on
    DBpedia cosine).
- Pikelet: `pikelet-wasm` built from this repository (SIMD engine), u8 and
  fp32. Its points were measured on 2026-12-02.
- USearch 2.25.1: native Node prebuilds (int8, f16, fp32) and a local scalar
  WASM build of the same version (int8, fp32). hnswlib-node: fp32. Their
  points were measured on 2026-12-01 and 2026-12-02 on the same machine,
  under the same protocol, and carried into these files with `--resume`.

## Result sets

| Dataset | Vectors | Dim | Metric | Queries | Result prefix |
|:--|--:|--:|:--|--:|:--|
| NYTimes-256 | 290,000 | 256 | cosine | 9,877 | `pareto_nytimes_2026-12-03T00-33-17-253Z` |
| SIFT-1M | 1,000,000 | 128 | L2 | 9,999 | `pareto_sift_2026-12-03T00-53-41-098Z` |
| GloVe-100 | 1,183,514 | 100 | cosine | 10,000 | `pareto_glove_2026-12-03T01-21-12-025Z` |
| DBpedia-50K | 50,000 | 1536 | L2 | 10,000 | `pareto_dbpedia_2026-12-03T02-04-50-510Z` |
| DBpedia-50K cosine | 50,000 | 1536 | cosine | 10,000 | `pareto_dbpedia-cosine_2026-12-03T02-35-13-909Z` |

(The timestamps in the file names are UTC.)

Each result set includes:

- `.csv`: every measured configuration and `efSearch` point
- `_frontier.csv`: non-dominated QPS/recall points
- `_equalrecall.csv`: QPS of every configuration interpolated at each
  measured recall
- `.json`: full structured results with system, ground-truth and memory
  metadata
- `.log`: console output from the run
- `.png`: Pareto frontier plot

## Summary

Throughput at equal recall, Pikelet u8 against the fastest other
configuration (interpolated from `_equalrecall.csv`):

| Dataset | Recall | Pikelet u8 QPS | Fastest other | Its QPS | Ratio |
|:--|--:|--:|:--|--:|--:|
| NYTimes-256 | 0.80 | 3,793 | hnswlib-fp32 | 2,201 | 1.72x |
| NYTimes-256 | 0.90 | 909 | hnswlib-fp32 | 564 | 1.61x |
| SIFT-1M | 0.90 | 7,915 | hnswlib-fp32 | 5,338 | 1.48x |
| SIFT-1M | 0.95 | 5,045 | hnswlib-fp32 | 3,689 | 1.37x |
| GloVe-100 | 0.80 | 2,205 | hnswlib-fp32 | 1,946 | 1.13x |
| GloVe-100 | 0.85 | 1,204 | hnswlib-fp32 | 1,097 | 1.10x |
| DBpedia-50K L2 | 0.90 | 4,835 | usearch-native-f16 | 3,263 | 1.48x |
| DBpedia-50K L2 | 0.95 | 2,331 | usearch-native-f16 | 2,093 | 1.11x |
| DBpedia-50K cosine | 0.90 | 4,551 | usearch-native-f16 | 3,084 | 1.48x |
| DBpedia-50K cosine | 0.95 | 2,222 | usearch-native-f16 | 2,107 | 1.05x |

Every quantized index has a recall ceiling. What matters is how far right
it falls, and where full precision becomes the faster way to reach a
given recall:

| Dataset | Pikelet u8 max recall | Pikelet fp32 faster above | USearch int8 max recall |
|:--|--:|--:|--:|
| NYTimes-256 | 0.923 (still rising at ef=800) | u8's ceiling | 0.883 |
| SIFT-1M | 0.985 | 0.985 | 0.915 |
| GloVe-100 | 0.898 (still rising at ef=800) | u8's ceiling | 0.850 |
| DBpedia-50K L2 | 0.974 | 0.966 | 0.892 |
| DBpedia-50K cosine | 0.969 | 0.959 | 0.892 |

USearch's int8 cast normalizes each vector, so on the L2 datasets (SIFT,
DBpedia L2) its int8 configurations rank by cosine, not L2. This caps their
recall there; the JSON records it in the configuration's `note`.

## NYTimes-256 (290,000 x 256D, cosine)

`pareto_nytimes_2026-12-03T00-33-17-253Z`

| Configuration | Build | Memory | ef=100 recall | ef=100 QPS | ef=800 recall | ef=800 QPS |
|:--|--:|--:|--:|--:|--:|--:|
| pikelet-wasm-u8 | 147.7s | 158.9 MB | 80.28% | 3,793 | 92.28% | 568 |
| pikelet-wasm-fp32 | 233.1s | 311.5 MB | 80.87% | 1,610 | 92.54% | 255 |
| usearch-native-int8 | 99.8s | 103.1 MB (file) | 76.10% | 2,062 | 88.29% | 324 |
| usearch-native-f16 | 123.0s | 173.9 MB (file) | 78.32% | 1,799 | 91.40% | 282 |
| usearch-native-fp32 | 171.1s | 315.5 MB (file) | 78.14% | 1,428 | 91.28% | 222 |
| usearch-wasm-int8 | 323.8s | 103.1 MB (file) | 63.71% | 1,141 | 63.96% | 184 |
| usearch-wasm-fp32 | 269.8s | 315.5 MB (file) | 78.65% | 1,151 | 91.42% | 181 |
| hnswlib-fp32 | 110.5s | n/a | 78.60% | 2,563 | 91.45% | 445 |

QPS at equal recall (interpolated; blank = not reached):

| Recall | pikelet-wasm-u8 | pikelet-wasm-fp32 | usearch-native-int8 | usearch-native-f16 | usearch-native-fp32 | usearch-wasm-int8 | usearch-wasm-fp32 | hnswlib-fp32 |
|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 0.902 | 909 | 427 |  | 356 | 277 |  | 234 | 564 |

## SIFT-1M (1,000,000 x 128D, L2)

`pareto_sift_2026-12-03T00-53-41-098Z`

| Configuration | Build | Memory | ef=100 recall | ef=100 QPS | ef=800 recall | ef=800 QPS |
|:--|--:|--:|--:|--:|--:|--:|
| pikelet-wasm-u8 | 368.9s | 426.0 MB | 96.17% | 3,984 | 98.54% | 633 |
| pikelet-wasm-fp32 | 500.0s | 585.9 MB | 96.82% | 1,814 | 99.30% | 317 |
| usearch-native-int8 | 204.6s | 233.4 MB (file) | 89.32% | 3,252 | 91.51% | 537 |
| usearch-native-f16 | 335.6s | 355.4 MB (file) | 96.16% | 1,976 | 99.82% | 324 |
| usearch-native-fp32 | 391.8s | 599.6 MB (file) | 96.16% | 1,670 | 99.82% | 285 |
| usearch-wasm-int8 | 346.6s | 233.4 MB (file) | 89.28% | 1,851 | 91.49% | 302 |
| usearch-wasm-fp32 | 452.5s | 599.6 MB (file) | 96.11% | 1,511 | 99.79% | 251 |
| hnswlib-fp32 | 253.5s | n/a | 96.05% | 3,161 | 99.75% | 553 |

QPS at equal recall (interpolated; blank = not reached):

| Recall | pikelet-wasm-u8 | pikelet-wasm-fp32 | usearch-native-int8 | usearch-native-f16 | usearch-native-fp32 | usearch-wasm-int8 | usearch-wasm-fp32 | hnswlib-fp32 |
|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 0.903 | 7,915 | 3,824 | 2,295 | 3,630 | 3,087 | 1,318 | 2,671 | 5,338 |
| 0.948 | 5,045 | 2,538 |  | 2,415 | 2,051 |  | 1,802 | 3,689 |

## GloVe-100 (1,183,514 x 100D, cosine)

`pareto_glove_2026-12-03T01-21-12-025Z`

| Configuration | Build | Memory | ef=100 recall | ef=100 QPS | ef=800 recall | ef=800 QPS |
|:--|--:|--:|--:|--:|--:|--:|
| pikelet-wasm-u8 | 570.8s | 486.2 MB | 75.33% | 3,253 | 89.83% | 529 |
| pikelet-wasm-fp32 | 739.0s | 567.0 MB | 75.94% | 1,475 | 90.86% | 242 |
| usearch-native-int8 | 457.1s | 244.6 MB (file) | 70.53% | 1,780 | 84.96% | 306 |
| usearch-native-f16 | 540.8s | 357.5 MB (file) | 73.08% | 1,472 | 89.56% | 252 |
| usearch-native-fp32 | 630.7s | 583.2 MB (file) | 73.21% | 1,314 | 89.53% | 215 |
| usearch-wasm-int8 | 693.5s | 244.6 MB (file) | 70.60% | 1,258 | 84.93% | 215 |
| usearch-wasm-fp32 | 775.7s | 583.2 MB (file) | 73.13% | 1,114 | 89.43% | 194 |
| hnswlib-fp32 | 317.2s | n/a | 73.40% | 3,321 | 89.54% | 553 |

QPS at equal recall (interpolated; blank = not reached):

| Recall | pikelet-wasm-u8 | pikelet-wasm-fp32 | usearch-native-int8 | usearch-native-f16 | usearch-native-fp32 | usearch-wasm-int8 | usearch-wasm-fp32 | hnswlib-fp32 |
|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 0.898 | 529 | 290 |  |  |  |  |  |  |

## DBpedia-50K (50,000 x 1536D, L2)

`pareto_dbpedia_2026-12-03T02-04-50-510Z`

| Configuration | Build | Memory | ef=100 recall | ef=100 QPS | ef=800 recall | ef=800 QPS |
|:--|--:|--:|--:|--:|--:|--:|
| pikelet-wasm-u8 | 68.0s | 88.4 MB | 96.27% | 1,637 | 97.38% | 290 |
| pikelet-wasm-fp32 | 130.3s | 297.9 MB | 98.53% | 882 | 99.91% | 156 |
| usearch-native-int8 | 18.1s | 78.8 MB (file) | 88.16% | 2,035 | 89.20% | 356 |
| usearch-native-f16 | 36.2s | 152.0 MB (file) | 97.88% | 1,263 | 99.86% | 230 |
| usearch-native-fp32 | 52.4s | 298.5 MB (file) | 97.88% | 923 | 99.87% | 170 |
| usearch-wasm-int8 | 78.5s | 78.8 MB (file) | 88.18% | 700 | 89.21% | 127 |
| usearch-wasm-fp32 | 70.8s | 298.5 MB (file) | 97.90% | 720 | 99.86% | 132 |
| hnswlib-fp32 | 50.7s | n/a | 97.89% | 1,103 | 99.86% | 229 |

QPS at equal recall (interpolated; blank = not reached):

| Recall | pikelet-wasm-u8 | pikelet-wasm-fp32 | usearch-native-int8 | usearch-native-f16 | usearch-native-fp32 | usearch-wasm-int8 | usearch-wasm-fp32 | hnswlib-fp32 |
|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 0.900 | 4,835 | 2,797 |  | 3,263 | 2,323 |  | 1,867 | 2,248 |
| 0.951 | 2,331 | 1,796 |  | 2,093 | 1,473 |  | 1,198 | 1,641 |

## DBpedia-50K cosine (50,000 x 1536D, cosine)

`pareto_dbpedia-cosine_2026-12-03T02-35-13-909Z`

| Configuration | Build | Memory | ef=100 recall | ef=100 QPS | ef=800 recall | ef=800 QPS |
|:--|--:|--:|--:|--:|--:|--:|
| pikelet-wasm-u8 | 65.1s | 88.4 MB | 95.85% | 1,609 | 96.87% | 276 |
| pikelet-wasm-fp32 | 130.1s | 297.9 MB | 98.54% | 860 | 99.91% | 158 |
| usearch-native-int8 | 21.5s | 78.8 MB (file) | 88.21% | 1,896 | 89.24% | 325 |
| usearch-native-f16 | 37.5s | 152.0 MB (file) | 97.82% | 1,200 | 99.78% | 221 |
| usearch-native-fp32 | 54.3s | 298.5 MB (file) | 97.88% | 902 | 99.87% | 167 |
| usearch-wasm-int8 | 132.9s | 78.8 MB (file) | 88.21% | 416 | 89.22% | 76 |
| usearch-wasm-fp32 | 87.8s | 298.5 MB (file) | 97.90% | 613 | 99.86% | 112 |
| hnswlib-fp32 | 46.7s | n/a | 97.89% | 1,180 | 99.86% | 232 |

QPS at equal recall (interpolated; blank = not reached):

| Recall | pikelet-wasm-u8 | pikelet-wasm-fp32 | usearch-native-int8 | usearch-native-f16 | usearch-native-fp32 | usearch-wasm-int8 | usearch-wasm-fp32 | hnswlib-fp32 |
|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| 0.900 | 4,551 | 2,452 |  | 3,084 | 2,289 |  | 1,570 | 2,404 |
| 0.947 | 2,222 | 1,742 |  | 2,107 | 1,545 |  | 1,073 | 1,834 |

## Memory notes

The Memory column is a size proxy, not a common measurement:

- Pikelet reports the index's own logical bytes.
- USearch reports the size of the serialized index file.
- hnswlib-node exposes no index size, so it is `n/a`. The JSON keeps each
  configuration's process RSS growth during build (`rssDeltaMB`) and
  WebAssembly heap size (`wasmHeapMB`), which are approximate.

Pikelet's u8 indexes are larger than in earlier result sets (for example
323 MB to 426 MB on SIFT-1M). Each row is padded to 16 bytes, and the index
keeps a compact copy of its base-layer neighbour ids, about `8*M + 4`
bytes per row, which the faster search reads.

## Scaled churn confirmation

`churn_scale_100k.json` records a deterministic 100K-vector clustered cosine
run with five complete population turnovers (`M=8`, `efConstruction=100`,
`efSearch=200`), re-measured 2026-09-01 on the current engine. Recall@10
holds between 92.0% and 96.8% through all five turnovers (95.6% baseline)
with a full top-10 at every round; the high-deletion rebuild compaction
took 17.2s and reached 98.8%, matching a fresh index over the identical
final population (96.8%). An earlier committed run (2026-07-11) showed
recall collapsing to 7.2% at 83.3% deleted nodes — that decay was
eliminated by the churn-recovery work of 2026-08-07 ("Cache WASM modules
and recover recall after heavy churn"), and this result set replaces the
pre-fix curve. Reproduce with `node benchmarks/churn_scale.js`.

## Reproducing

```sh
cd benchmarks/engine && npm install
node pareto_frontier.js --dataset sift          # nytimes, glove, dbpedia, dbpedia-cosine
python3 plot_pareto.py ../results/raw/pareto_<ts>.csv "<title>"
```

`--resume` reuses checkpointed points and cached graphs from an earlier run
with the same protocol, and `--configs` limits a run to some configurations.
