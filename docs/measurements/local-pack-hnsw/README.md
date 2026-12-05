# HNSW over a local pack: measured, deferred

**Question.** Packs carry no HNSW graph: compile stopped building one in
0.19, and a query scans the pack's sketch and reranks the best candidates
against the stored u8 rows. For a pack read from local disk, the HNSW
engine (`pikelet-wasm/hnsw`) could instead build a graph over those same
rows once, cache it under the pack's identity, and answer from it. Is that
worth building?

**Answer, December 2026: not yet.** On a 456,153-row pack it would save
about 20 ms per query, and it would cost each large pack nearly 8 minutes of
CPU, a 293 MiB cache and 1.6 s on every mount.

## What was measured

[`measure.mjs`](measure.mjs) on the Simple English Wikipedia shelf pack
(456,153 records, 384-dimensional MiniLM rows, cosine, 648 MiB), with the
200 recorded queries in [`queries.json`](queries.json) (copied from the
wiki pipeline's evaluation set: 180 article titles and 20 hand-written questions).
Ground truth is exact top-10 search over the pack's stored u8 rows, so
recall measures only how well each method finds what the rows say is
nearest. AMD Ryzen 9 4900HS (8 cores), WSL2, Node 22.23.5, one thread.
Raw output: [`results.txt`](results.txt).

| Method | recall@10 | p50 | p95 |
| --- | ---: | ---: | ---: |
| Today: `openPack` vector query (scan, rerank, fetch 10 records) | 0.962 | 24.9 ms | 50.6 ms |
| HNSW (M 16, efConstruction 200), efSearch 128 | 0.945 | 0.54 ms | 0.72 ms |
| HNSW, efSearch 256 | 0.968 | 0.98 ms | 1.31 ms |
| HNSW, efSearch 512 | 0.984 | 1.7 ms | 2.2 ms |
| HNSW, efSearch 1024 | 0.992 | 3.0 ms | 4.0 ms |

HNSW times are the search alone. Today's path also reads the ten result
records, so the real saving is somewhat under the gap shown. Embedding the
question costs 5.1 ms either way.

What the graph costs, once per pack:

- **Build:** 467 s on one thread (978 rows/s), from the pack's rows.
- **Snapshot:** 293 MiB, to cache between processes (the pack is 648 MiB).
- **Reload:** 1.6 s each time the pack is mounted.

## Why it was deferred

Local queries reach an agent or a person, and 25 ms is already small beside
the question's embedding and the reading that follows. Nobody had reported
slow local queries. Matching today's recall needs efSearch 256, so the
graph buys speed, not quality.

## What would reopen it

- **Larger packs.** The scan grows with the row count; at several million
  rows it would cost a few hundred milliseconds a query, while HNSW search
  grows roughly with the logarithm.
- **Throughput.** A process serving many queries a second from one pack.
- **A graph shipped in the pack.** Format 2 allows an optional segment that
  older readers skip, which would move the build to compile time. That is
  the cost compile shed in 0.19: about 60 MB of graph at this scale, and
  build time on every compile.

To repeat the measurement:

```bash
node docs/measurements/local-pack-hnsw/measure.mjs <pack.pikelet> \
  docs/measurements/local-pack-hnsw/queries.json
```

`--limit N` uses the first N rows (graph and exact search only), and
`--efc` sets efConstruction.
