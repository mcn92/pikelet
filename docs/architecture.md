# Pikelet — System Design

**Scope:** The Pikelet vector-search engine as built today — the C++ HNSW
backends, the WASM C ABI, the JavaScript wrapper, and serialization. The N-API
benchmarking addon and the Cloudflare Worker reference deployments this
document used to cover were archived in 0.16 ([`archive/v0/` at the v0.17.0
tag](https://github.com/mcn92/pikelet/tree/v0.17.0/archive/v0)).
**Last updated:** 2026-11-30 (0.16: native addon, Worker deployments and the range profile archived; 2026-11-03 for constructor limits, the compaction seed, the
snapshot level checks; 2026-09-22 for symbol names, export inventory and
compaction ordering; the ground-up read dates from 2026-07-19)
**Status:** Reflects the current source tree under `packages/pikelet-wasm/` (`engine/`,
`src/core/pikelet-core.js`). This document was written from a ground-up
re-read of the code. It covers the engine and its wrappers only; the
`.pikelet` artifact formats, the inline encoder, and grounding are
specified in `spec/` and `complete/`. Since 0.19 the engine is the package's
`pikelet-wasm/hnsw` export (`/hnsw/web`, `/hnsw/node`); the package root is
the pack reader. Packs do not use the engine's graph; using it to speed up
large local packs was measured and deferred
([measurement](measurements/local-pack-hnsw/README.md)).

> Verification note: every mechanism below was read out of the source. Where a
> behavior is subtle (default divergence between layers, deletion state on
> import, ID remap on compaction), the exact code path is named so it can be
> re-checked.

---

## Table of Contents

1. [Overview](#1-overview)
2. [Layered Architecture](#2-layered-architecture)
3. [The Two HNSW Backends](#3-the-two-hnsw-backends)
4. [Quantization and Asymmetric Distance](#4-quantization-and-asymmetric-distance)
5. [SIMD and Distance Kernels](#5-simd-and-distance-kernels)
6. [The C ABI and Handle Table](#6-the-c-abi-and-handle-table)
7. [The JavaScript Wrapper](#7-the-javascript-wrapper)
8. [ID Translation and Compaction](#8-id-translation-and-compaction)
9. [Serialization Formats](#9-serialization-formats)
10. [Build Pipeline (WASM and Native)](#10-build-pipeline-wasm-and-native)
11. [Configuration Reference](#11-configuration-reference)
12. [Invariants](#12-invariants)
13. [Limitations and Non-Goals](#13-limitations-and-non-goals)
14. [Appendix A: WASM Export Inventory](#appendix-a-wasm-export-inventory)
15. [Appendix B: Serialization Byte Layouts](#appendix-b-serialization-byte-layouts)

---

## 1. Overview

Pikelet is an HNSW (Hierarchical Navigable Small World) approximate
nearest-neighbor index compiled from C++ to WebAssembly. The primary artifact is
a single portable WASM module (`dist/engine.wasm`, ~141 KB raw / ~50 KB gzipped,
plus a ~17 KB `engine.js` loader / ~5 KB gzipped) that runs unchanged in Node.js,
browsers, and Cloudflare Workers — no native dependency on the default path.

The engine provides two interchangeable HNSW backends behind one API:

- **`FloatHNSW`** — full-precision float32 storage and distances.
- **`Uint8FloatHNSW`** — row-wise uint8 quantized storage with *asymmetric* search
  (float32 query against uint8 database), roughly 3.5× smaller than float32 at
  1536D with a modest recall-ceiling cost.

The same two C++ backend headers also compile natively with AVX-512/AVX2/SSE2
SIMD, for benchmarks only (section 10.2); nothing native ships. Graph quality
is identical across builds because the backend code is shared.

Pikelet is an index, not a database and not an embedding model. It stores
vectors and graph edges only; metadata, persistence policy, and embedding are
the caller's responsibility.

---

## 2. Layered Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│  Application                                                       │
│   Node.js app   │   Cloudflare Worker   │   Browser (ESM import)   │
├─────────┬───────┴───────────┬───────────┴──────────┬──────────────┤
│  JS Wrapper Layer           │                      │              │
│   pikelet.js / pikelet.node.mjs / pikelet.web.mjs / pikelet.workerd.mjs │
│            └──────────── pikelet-core.js ──────────┘              │
│            PikeletIndex: marshalling, ID translation,             │
│            export envelope, buffer management                     │
├──────────────────────────────┬────────────────────────────────────┤
│  C ABI (WASM exports)         │                                    │
│   engine/engine.cpp — handle table, IndexWrapper dispatch            │
│   _pikelet_init / _add / _query / _query_filtered / _export / ... │
├──────────────────────────────┬────────────────────────────────────┤
│  Backend Layer (C++ templates-free, runtime dimension)            │
│   ┌──────────────────┐   ┌────────────────────────────────────┐   │
│   │ FloatHNSW        │   │ Uint8FloatHNSW                      │   │
│   │ float_hnsw.hpp   │   │ uint8_float_hnsw.hpp               │   │
│   └──────────────────┘   └────────────────────────────────────┘   │
│   Distance kernels: WASM SIMD128 / AVX-512 / AVX2 / SSE2 / scalar │
└──────────────────────────────────────────────────────────────────┘
```

One sibling of `pikelet-core.js` is deliberately absent from the diagram
above: `pikelet-artifact.js`, the Search Artifact layer. It implements the
sketch (`.pikelet-sketch`) reader and builders in pure JS on top of a `read(offset, length)` source
abstraction —
it uses the WASM engine only optionally (the sketch scan kernel). Its
behavioral contract is `spec/SEARCH_ARTIFACT_CONTRACT.md`, its sketch byte
layout `spec/SKETCH_PROFILE.md`, and every entrypoint bundles it
(`Pikelet.SketchArtifact`, backed by the frozen `PikeletSketchArtifact` class).
The range-readable `.pikelet-range` profile it also implemented was retired in
0.16. This document covers the engine below that line; the artifact layer is
specified in `spec/`.

The `IndexWrapper` abstraction (`packages/pikelet-wasm/engine/engine.cpp:44`) sits
under the WASM C ABI. Backend choice is made once, at construction, from
the `quantized` flag, and dispatched through virtual calls thereafter — there is
no per-call branching on a backend type.

---

## 3. The Two HNSW Backends

Both backends are runtime-dimension (no compile-time `DIMS` template
specialization) and implement the same HNSW algorithm with backend-specific
storage and distance kernels. The graph algorithm code (level assignment, greedy
descent, layer beam search, neighbor selection, compaction) is **largely
duplicated** between `float_hnsw.hpp` (~1190 lines) and `uint8_float_hnsw.hpp`
(~1840 lines) rather than shared through a common base — a deliberate trade of
DRY-ness for keeping each backend's hot path self-contained and independently
tunable.

### 3.1 Graph parameters

| Parameter | Meaning | Notes |
|-----------|---------|-------|
| `M` | Max neighbors per node on upper layers | |
| `M0` | Max neighbors at layer 0 | Hard-coded `M0 = 2 * M`; not separately configurable. Layer 0 is denser because all searches terminate there. |
| `ef_construction` | Beam width during insert | |
| `ef_search` | Beam width during query | Passed per query; the JS wrapper owns the mutable default. |

Each backend's constructor calls `validate_config()` first: `dims` must be
1–65536, `M` 2–128 (`M = 0` still means the default; `M = 1` would make
`level_mult = 1/ln(1)` infinite), `max_elements` positive, and
`max_elements * dims` and `max_elements * M0` must fit `size_t` (32 bits on
wasm32, where a wrapped product would size an undersized arena). A violation
throws `std::invalid_argument`; `pikelet_init` returns `INVALID_HANDLE`.
`Pikelet.create()` mirrors the dims bound
on the JS side.

### 3.2 Level assignment

Identical in both backends: an exponential distribution
`level = floor(-ln(U) * level_mult)` where `level_mult = 1 / ln(M)` and `U` is
uniform (0,1) from a seeded `std::mt19937`. (`float_hnsw.hpp:115`,
`uint8_float_hnsw.hpp:244`.)

### 3.3 Insert

1. Capacity check — returns `UINT32_MAX` if `count == max_elements` (no
   resize). (`float_hnsw.hpp:120`, `uint8_float_hnsw.hpp:194`.)
2. Assign sequential internal id `count_++`.
3. Store the vector (float32 stored raw, or normalized-then-quantized for the
   uint8 cosine path — see §4).
4. Greedy descent from the entry point through the upper layers to the new
   node's top level (exhaustive per-layer neighbor scan, no beam).
5. For each layer from the node's level down to 0: a beam search of width
   `ef_construction` collects candidates; the neighbor-selection heuristic picks
   up to `M` (or `M0` at layer 0); reciprocal edges are added to neighbors with
   pruning.
6. Update the entry point if the new node's level exceeds the current max.

### 3.4 Neighbor-selection heuristic

Both backends default to `use_heuristic = true` and implement the HNSW
diversity heuristic with **backfill** (the paper's "keep pruned connections"):
a candidate is kept only if it is not closer to an already-selected neighbor than
to the inserting node; if fewer than `M` survive, the closest rejected
candidates are added back until `M` slots are filled. (`float_hnsw.hpp:1055`,
`uint8_float_hnsw.hpp:1716`.) The float backend caches pairwise candidate
distances during selection to avoid recomputing them; the uint8 backend leans on
its closed-form symmetric distance (§4.3) instead.

**Per-node slot capacity is hard.** Layer-0 neighbor slots are pre-allocated at
exactly `M0` entries per node with no headroom between adjacent slots, so adding
a reciprocal edge to a node already holding `M0` neighbors must not append past
`M0`. When a node is saturated, `append_neighbor` runs the diversity heuristic
over the existing neighbors plus the new candidate and re-selects within `M0`
rather than writing a transient `M0+1`th entry (which would corrupt the next
node's slot, or overrun the buffer on the last node). The uint8 backend's
`append_edge_with_prune` follows the same rule. (`float_hnsw.hpp:853`,
`uint8_float_hnsw.hpp:1101`.)

### 3.5 Delete and compaction

- **Soft delete** sets a per-node flag in a `std::vector<uint8_t> deleted_`
  (one byte per node, not a packed bitset — a deliberate trade of memory for a
  branch-free check). The node stays in the graph and is skipped during
  traversal. (`float_hnsw.hpp:376`, `uint8_float_hnsw.hpp:478`.)
- **Compaction** has two topology strategies behind one stable-remap contract.
  Below 50% deletions it physically moves survivors into compacted positions,
  remaps every neighbor id, and backfills under-connected nodes through
  neighbors-of-neighbors. At 50% or more deletions, it rebuilds the HNSW graph
  from the live vectors in old-ID order; repairing a mostly hollow skeleton did
  not recover recall reliably at scale. The rebuild inserts survivors into a
  fresh index while the old graph stays intact, and only after every
  reinsertion succeeds does it release the old topology and move the fresh
  index into place; a reinsertion failure returns with the index unchanged
  and `out_map` cleared. (Holding both graphs for the duration of the loop
  costs peak memory; the earlier ordering, which freed the old graph first,
  left the index half-cleared on that failure path.) The fresh index is
  built with the seed the original was created with (kept in `seed_`), so
  an index created with `seed: N` stays reproducible across a heavy
  compaction rather than reseeding to the default 108. Deletion state is reset
  and the `old_id → new_id` map is returned through an `out_map`
  out-parameter. (`float_hnsw.hpp:390`,
  `uint8_float_hnsw.hpp:503`.)

The C ABI exposes both a void `compact()` and a `compact_remap()` that surfaces
the `out_map`; the JS layer consumes `compact_remap()`'s out-map to rebuild its
stable external-id maps (§8).

### 3.6 Filtered search

Both backends implement `search_filtered(query, k, filter_bitset, bitset_len, ef_search)`.
The filter is a bitset over **internal** ids: bit `(id & 7)` of byte `(id >> 3)`.
Filtering happens *inside* the layer-0 traversal, not as a post-filter:
non-matching nodes still navigate the graph (they remain in the candidate queue),
but only matching nodes enter the result heap. The search starts with
`ef = max(ef_search, k*2)` and **dynamically widens** ef (up to ~4× initial) when
too few filtered results have been found, so that restrictive filters still
return `k` results where the graph allows. (`float_hnsw.hpp:237`,
`uint8_float_hnsw.hpp:362`.) Effectiveness degrades below ~1% selectivity, where
the graph may lack navigable paths to the target set.

### 3.7 The visited-set generation trick

Rather than clearing a visited bitmap before each search, both backends keep a
`std::vector<uint32_t> visited_list_` and a monotonically increasing
`visited_curr_` counter; a node is "visited this search" iff
`visited_list_[id] == visited_curr_`. Each search just increments the counter;
the array is only zeroed on the rare `uint32_t` wraparound. This avoids an
`O(max_elements)` clear per query. (`float_hnsw.hpp:116`,
`uint8_float_hnsw.hpp:189`.)

---

## 4. Quantization and Asymmetric Distance

### 4.1 Row-wise affine quantization (uint8 backend)

Each vector is quantized independently to **uint8** using its own min/max
(`uint8_float_hnsw.hpp:213`):

```
vmin = min(v),  vmax = max(v)
range = vmax - vmin
if (range < 1e-30) range = 1.0      // degenerate-vector guard (constant vector)
scale = range / 255
q[d]  = clamp(round((v[d] - vmin) / scale), 0, 255)   // round via +0.5
// stored per vector: scale (f32), offset = vmin (f32), q[0..D-1] (uint8)
```

Dequantization is `v[d] ≈ offset + scale * q[d]` (`uint8_float_hnsw.hpp:1195`).

**Per-vector storage:** `D` bytes (quantized data) + 4 (scale) + 4 (offset) +
4 (`sum_q`) + 4 (`sum_q2`) = **D + 16 bytes**, versus `4D` for float32. The two
extra `uint32` sums are precomputed statistics used by the symmetric distance
(§4.3). (Fields: `uint8_float_hnsw.hpp:1815–1819`.)

### 4.2 Asymmetric search distance

At query time the **query stays float32**; the database vector is dequantized on
the fly during the distance computation. This avoids quantizing the query (which
would compound error and require knowing the query's scale before the distance is
computed) and preserves query-side precision. For cosine, both the stored vectors
(at insert) and the query (at search) are L2-normalized first; distance is
`1 − clamp(dot, −1, 1)`. (`uint8_float_hnsw.hpp:199`, `:1204`.)

### 4.3 Closed-form symmetric distance

Graph maintenance (neighbor selection, edge-distance recomputation) needs
node-to-node distances between two *stored* uint8 vectors. Instead of
dequantizing both, the uint8 backend computes the distance algebraically from the
quantized bytes and the cached `sum_q` / `sum_q2` statistics plus an integer
`uint8_dot` (`uint8_float_hnsw.hpp:1525`):

```
L2(a,b) = D·(oa−ob)² + 2(oa−ob)(sa·sum_q[a] − sb·sum_q[b])
        + sa²·sum_q2[a] + sb²·sum_q2[b] − 2·sa·sb·dot(a,b)
```

This makes graph construction distance evaluations cheap and is the main reason
the uint8 build path stays competitive with float32.

The float backend has no analog — it computes node-to-node distance directly on
the stored float vectors.

---

## 5. SIMD and Distance Kernels

Both backends select a kernel at compile time:

```cpp
#if defined(__wasm_simd128__)                                      // WASM SIMD128 (the shipped path)
#elif defined(PIKELET_ENABLE_AVX512_SIMD) && defined(__AVX512F__)  // native, 512-bit
#elif defined(PIKELET_ENABLE_AVX2_SIMD)                            // native, 256-bit
#elif defined(PIKELET_ENABLE_SSE2_SIMD)                            // native, 128-bit
#else                                                              // scalar fallback
#endif
```

Priority is WASM SIMD128 → AVX-512 → AVX2 → SSE2 → scalar. The uint8 backend's
AVX-512 gate additionally requires `__AVX512BW__` for its byte-wide widening.
Each kernel processes the dimension in SIMD-width chunks with a scalar tail for
the remainder.

- **Float L2:** load 4/8/16 floats, subtract, square, accumulate
  (`float_hnsw.hpp:883`; `_mm512` variant at `:895`). **Float cosine:**
  dot-product accumulate, then `1 − clamp(dot)` (`float_hnsw.hpp:930`).
- **uint8 asymmetric:** load 16 uint8, widen u8→u16→f32, dequantize in-register
  (`offset + scale·q`) via FMA, subtract the float query, square/dot, accumulate.
  Multiple independent accumulators (`acc0..acc3`) hide FMA latency; the AVX-512
  path uses four independent 512-bit accumulators.
  (`uint8_float_hnsw.hpp:1204`, `:1359`.)
- **Relaxed SIMD:** an opt-in WASM build path uses `wasm_f32x4_relaxed_madd`
  (fused multiply-add) where available, falling back to separate mul+add
  otherwise (`uint8_float_hnsw.hpp:58`). Relaxed-SIMD reductions are
  non-deterministic across runtimes; this is why it is opt-in (see §10).

The native build compiles the widest kernel the host compiler exposes — AVX-512
on capable hosts (see §10.2), otherwise AVX2/SSE2 — and is the
fastest distance path; the shipped WASM SIMD128 build is the portable one.
Recall is identical across all of them because they compute the same distances —
only throughput differs.

---

## 6. The C ABI and Handle Table

`engine/engine.cpp` (577 lines) is the boundary between WASM and the C++ backends.

### 6.1 Handle table

```cpp
constexpr uint32_t MAX_HANDLES = 64;
constexpr uint32_t INVALID_HANDLE = 0xFFFFFFFF;
struct HandleSlot { IndexWrapper* index = nullptr; size_t dim = 0; };
static HandleSlot g_handles[MAX_HANDLES];
static std::vector<uint8_t> g_export_bufs[MAX_HANDLES];
```

A fixed 64-slot static array. `alloc_handle()` linear-scans for the first free
slot (or returns `INVALID_HANDLE`); `free_handle()` deletes the wrapper and
clears the slot. Multiple independent indexes can coexist in one WASM instance —
e.g., one per tenant — up to 64. State is plain mutable globals, which is safe
under WASM's single-threaded execution model. (`engine.cpp:140–165`.)

### 6.2 Backend dispatch

`IndexWrapper` (`engine.cpp:38`) is an abstract base with virtual `insert`,
`bulk_insert`, `search`, `search_filtered`, `mark_delete`, `compact` (both void
and `out_map` forms), `count`, `ghost_count`, `ghost_ratio`, `memory_bytes`,
`serialize`, `deserialize`, `dimension`. Query beam width is an explicit
argument to `search` and `search_filtered`. `pikelet_init` picks
the concrete wrapper from the `quantized` flag and the metric (`metric == 1` →
cosine, else L2):

```cpp
if (quantized) g_handles[h].index = new Uint8FloatHNSWWrapper(dim, u8cfg);
else           g_handles[h].index = new FloatHNSWWrapper(dim, cfg);
```

(`engine/engine.cpp` backend dispatch.)

> **Defaults.** The library defaults are `M=12`, `efConstruction=75`,
> `efSearch=100`, `maxElements=100000`, and `seed=108`. The JavaScript wrapper
> passes them explicitly. The C ABI
> only falls back to its internal defaults when a direct caller passes
> non-positive values to `pikelet_init`; normal JS callers use the canonical
> library defaults.

### 6.3 Result marshalling

`pikelet_query` / `pikelet_query_filtered` take caller-allocated `uint64_t* ids`
and `float* dists` buffers, run the search, and copy results in — widening the
backend's internal `uint32_t` ids to `uint64_t` on the way out (the BigInt-wide
ABI is why `WASM_BIGINT=1` is set at build time). They return the result count.
(`engine.cpp:220`, `:232`.)

### 6.4 Export buffer ownership

`pikelet_export` serializes into the per-handle static `g_export_bufs[h]` and
returns a pointer + size; the pointer is valid only until the next export on that
handle or `pikelet_dispose`. The caller must copy promptly. `pikelet_import`
returns `0` / `-1`; on failure the existing index is left intact. The wrapper's
`deserialize` builds a fresh backend into a `unique_ptr` and only swaps it in on
success, and `pikelet_import` wraps the call in a `try/catch` so a hostile
snapshot that still slips an oversized allocation through the bounds checks
(below) returns `-1` instead of aborting the WASM instance. (`engine.cpp:294`,
`:301`.)

### 6.5 Utilities and lifecycle

Beyond the index API, the ABI exports `emsc_malloc`/`emsc_free` (heap for
marshalling), `pikelet_profile_print`/`pikelet_profile_reset` (no-ops unless built with
`PIKELET_UINT8_HNSW_BUILD_PROFILE`), and `pikelet_shutdown_all` (frees all
handles). The WASM ABI no longer exposes the earlier experimental `emb_*`
embedding-model or matrix-helper paths; the public surface is the index API plus
allocation, profiling, and lifecycle helpers.

The complete export list is in [Appendix A](#appendix-a-wasm-export-inventory).

---

## 7. The JavaScript Wrapper

### 7.1 Entry points and engine loading

| Entry | File | WASM resolution |
|-------|------|-----------------|
| CJS (Node) | `pikelet.js` | reads each selected asset once, compiles once, instantiates per index |
| ESM (Node) | `pikelet.node.mjs` | same, via `node:fs` + `fileURLToPath` |
| Web | `pikelet.web.mjs` | fetches each selected asset once, compiles once, instantiates per index |
| workerd | `pikelet.workerd.mjs` | consumes the bundled precompiled module and instantiates per index |

All entrypoints share `pikelet-loader.js`, which memoizes source and compiled
module promises per SIMD/scalar variant. Concurrent `create()` calls therefore
share fetch/read/compile work but each call invokes the Emscripten factory with
a fresh `WebAssembly.Instance`. Heaps, handle tables, growth, failure, and
disposal remain isolated per index. `Pikelet.create()` then allocates per-index
scratch buffers, calls `_pikelet_init`, and returns the wrapper.

### 7.2 PikeletIndex API

| Method | Marshalling |
|--------|-------------|
| `add(vec)` | validates element type (plain-array elements must be numbers, not coerced) + dim + finiteness, `HEAPF32.set` into the query buffer, `_pikelet_add`, assigns an external id |
| `addBatch(vecs)` | one `emsc_malloc` for the whole batch, `_pikelet_bulk_insert`, records a contiguous id range |
| `search(q,k,options?)` | resolves the per-call/default `efSearch`, clamps `k` to `count` (prevents 32-bit size wrap), `_ensureSearchCapacity(boundedK)`, marshals query, `_pikelet_query`, translates ids + (for L2) `sqrt` the squared distance |
| `searchFiltered(q,k,allowedIds,options?)` | resolves `efSearch`, builds an internal-id bitset from the allowed external-id `Set`, `_pikelet_query_filtered` |
| `setEfSearch(ef)` | validates and changes the JS-owned default for future queries; it does not mutate WASM engine state |
| `delete(id)` | external→internal, `_pikelet_delete`, record in `_deletedExt`; returns whether a live ID changed state |
| `has(id)` / `isDeleted(id)` | inspect the stable external-ID maps without entering WASM |
| `compact()` | rebuild id maps from survivors (§8) |
| `export()` | guard `ghostCount===0`, prepend v3 envelope (§9.3) |
| `import(data)` | parse + validate the envelope **and** the embedded raw backend header (dim/metric/quantized/M/efConstruction must match; `count ≤ maxElements` or `SNAPSHOT_CAPACITY_EXCEEDED`), load WASM state, restore id maps |
| `dispose()` / `Symbol.dispose` | free handle + scratch buffers, idempotent |

The preferred state properties are `liveCount`, `deletedCount`, `deletedRatio`,
`capacity`, `remainingCapacity`, resolved `config`, and structured `memoryUsage`.
`ghostCount`, `ghostRatio`, and `memory` remain aliases. `dim`, capacity, graph
configuration, and the default `efSearch` are cached; backend counts and logical
memory proxy to WASM.

**Module-level API.** Beyond `create()`, `pikelet-core.js` exports
`fromVectors()` (bulk ingest returning `{ index, ids, idMap }`), `restore()`
(config-inferring snapshot restore), `inspectSnapshot()` (header validation
without creating a WASM instance), and `withIndex()` (scoped create/use/dispose)
(`pikelet-core.js:892–1035`). The Node entrypoints add `loadJsonFile()` and
`loadSnapshotFile()`; the web/workerd entrypoints stub the file helpers to throw
`INVALID_ARGUMENT`.

### 7.3 Buffer management

Search result buffers (`_idPtr`, `_distPtr`) are reused across queries and grown
on demand by `_ensureSearchCapacity` when `k` exceeds the current capacity
(`pikelet-core.js:639`). Result ids are read back as a `uint64` (two `uint32`
halves recombined) from the heap and translated to external ids; for L2 the
stored squared distance is `Math.sqrt`-ed before being returned
(`pikelet-core.js:773`). `dispose()` frees all three scratch pointers even if the
handle dispose throws, then sets a disposed flag that every method checks.

---

## 8. ID Translation and Compaction

The WASM backend assigns sequential internal ids (0, 1, 2, …) and **reassigns
them on compaction** (gaps from deletes are closed). To give callers stable ids,
`pikelet-core.js` keeps a bidirectional map:

- `_extToInt: Map<extId, intId>`
- `_intToExt: Map<intId, extId>`
- `_deletedExt: Set<extId>`
- `_nextExtId`: monotonic external-id counter, never reused

External ids are assigned at insert and never change. On `compact()`
(`pikelet-core.js:285`):

1. Allocate a `countBefore × u32` map buffer and call
   `_pikelet_compact_remap(handle, mapPtr, countBefore)`.
2. Read back the engine's `old → new` internal-id map (`0xFFFFFFFF` marks a
   removed node).
3. Rebuild `_extToInt` / `_intToExt` from that map and clear `_deletedExt`.
   (An empty index short-circuits to plain `_pikelet_compact`.)
4. Cross-check: the rebuilt mapping count must equal the engine's post-compact
   `_pikelet_count`; a mismatch throws `INTERNAL_INVARIANT` and clears all
   mappings rather than serving misattributed ids.

The correctness hinge is that cross-check: the wrapper consumes the engine's
`compact_remap` out-map rather than assuming any particular renumbering rule,
then verifies the rebuilt map's size against the engine before trusting it.

---

## 9. Serialization Formats

There are two nested layers: the backend blob and the JavaScript export
envelope.

### 9.1 Backend blobs

Both backends emit little-endian blobs with a magic, a version, a fixed header,
the vector data, then the per-node graph (level, base edges, upper-level edges).
Byte layouts are in [Appendix B](#appendix-b-serialization-byte-layouts).

- **FloatHNSW:** magic `0x464C4831` ("FLH1"), current version `1`; also reads a
  legacy magic. Stores raw (or normalized) float vectors + graph.
  (`float_hnsw.hpp:513`.)
- **Uint8FloatHNSW:** magic `0x49384831` ("I8H1"), current version `2`; reads a
  legacy magic and older versions. Stores scales, offsets, quantized bytes, then
  graph. Version 2 stores edge distances inline; importing an older version
  recomputes them. (`uint8_float_hnsw.hpp:660`.)

> **Deletion state does not survive a round-trip.** Neither backend serializes
> the `deleted_` flags — ghosts are written as ordinary vectors and come back
> *live* on import, and `num_deleted_` resets to 0. The contract is: **compact
> before export** if deletes must persist. The JS `export()` enforces this by
> throwing when `ghostCount > 0`.
> (`float_hnsw.hpp:513`, `uint8_float_hnsw.hpp:660`.)

### 9.2 Statistics reconstruction (uint8)

The uint8 deserializer recomputes `sum_q` / `sum_q2` from the loaded quantized
bytes rather than storing them, and (for pre-v2 blobs) recomputes all edge
distances. So the on-disk format is slightly smaller than the in-memory
footprint.

### 9.3 JS export envelope (v3)

`PikeletIndex.export()` wraps the backend blob with a 32-byte header **plus an
embedded id-mapping table** so external ids survive an export/import cycle. This
is new in v3 — earlier envelopes (v1/v2, 20-byte header, still accepted on
import) carried no mapping. (`pikelet-core.js:10`, `:334`.)

```
Offset  Size           Field
0       4              Magic 0x504E434B ("PNCK")
4       4              Envelope version (3)
8       4              Dimension
12      4              Metric (0=L2, 1=Cosine)
16      4              Quantized (0/1)
20      4              nextExtId
24      4              Mapping entry count
28      4              WASM blob byte length
32      8 × count      Mapping table: [intId u32, extId u32] per entry
...     blobLen        Backend blob (PNCK-less, raw pikelet_export bytes)
```

`import()` validates magic, version (1/2/3 accepted, ≥4 rejected), and that the
embedded **dim / metric / quantized** match the target index — mismatches throw
before the WASM import runs, preventing silent memory corruption. It also parses
the embedded raw backend header (for enveloped and bare blobs alike) and
validates its construction fields against the target, including
`count ≤ maxElements`. For v3 it validates the mapping table pre-import — the
entry count must equal the vector count declared in the backend header, internal
ids must fall in `[0, count)`, external ids must be unique and non-negative, and
`nextExtId` must exceed every mapped id — then commits the restored maps
(`pikelet-core.js:686–718`). A bare backend blob with no envelope is imported
with identity id mappings.

### 9.4 Untrusted-snapshot hardening (backend deserialize)

The JS envelope checks in §9.3 are the *outer* gate. The backend
`deserialize()` in each `*.hpp` parses an attacker-controlled byte buffer
directly (anything reaching `index.import()` or the raw-blob path), so it is
hardened to fail closed rather than corrupt memory or abort the instance:

- **Bounds checks use subtraction, not addition.** `size_t` is 32-bit under
  Emscripten (wasm32), so an `offset + len > data_size` test could wrap and pass
  while the following `memcpy` ran out of bounds. Every block-size check is
  written as `offset > data_size || data_size - offset < len`, and the float
  backend adds an explicit `count_*dims_` multiply-overflow guard before sizing
  the vector store. (`float_hnsw.hpp:638`, `uint8_float_hnsw.hpp:791`.)
- **The HNSW level count is capped** at `MAX_DESERIALIZE_LEVEL` (64). An
  unbounded `max_level` read from a snapshot would otherwise drive a
  multi-gigabyte per-node `upper_[i].resize()`, throwing `length_error` /
  `bad_alloc`. 64 levels covers any realistic element count.
  (`uint8_float_hnsw.hpp:158`.)
- **Quantization scales are validated** `> 0` (and finite, and `≤ 1e20`). A
  zero/negative stored scale would collapse a vector to a constant and poison
  every distance to it; `insert()` never produces one, so a snapshot may not
  carry one either. (`uint8_float_hnsw.hpp:215` for the insert-side guard the
  importer mirrors.)
- **Exceptions are contained** at the `pikelet_import` boundary (§6.4): any
  remaining oversized allocation returns `-1` rather than unwinding out of the
  WASM module.

Per-edge neighbor ids are also validated `< count_`, and vector/scale/offset
components are rejected if non-finite (bit-level exponent check, since
`std::isfinite` is unreliable under `-ffast-math`).

The graph's levels must also be consistent: the entry point must sit at
`max_level`, and every level-`l` edge must name a node whose own top level is
at least `l`. Traversal indexes a node's upper-level edge list by level
without a bounds check, so either inconsistency would read (and `insert()`
would write) past that node's `upper_` vector. A snapshot failing either
check is refused like any other malformed one.

## 10. Build Pipeline (WASM and Native)

### 10.1 WASM (`scripts/build-engine.mjs`)

Single translation unit (`engine/engine.cpp`) compiled with Emscripten.
`./build.sh` is a thin shim that execs `node scripts/build-engine.mjs`; the
flags, export list, and env-var handling all live in the script. Key flags:

- **Optimization:** `-O3` (release) / `-O2 -gsource-map` (debug). Speed, not size
  — the binary is small enough that the speed trade wins.
- **SIMD:** `-msimd128` by default. `WASM_RELAXED_SIMD=1` adds `-mrelaxed-simd`
  (opt-in; the default build stays on plain SIMD so the checked-in artifact is
  broadly compatible and bit-reproducible). Also `-mnontrapping-fptoint`,
  `-msign-ext`, `-mbulk-memory`.
- **Runtime:** `MODULARIZE=1 EXPORT_NAME="P"`, `ENVIRONMENT='web,node'`,
  `ALLOW_MEMORY_GROWTH=1`, `INITIAL_MEMORY=16MB`, `STACK_SIZE=64KB`,
  `MALLOC=emmalloc`, `WASM_BIGINT=1` (64-bit ids across the boundary),
  `FILESYSTEM=0`, `DYNAMIC_EXECUTION=0`, `ASSERTIONS=0`,
  `DISABLE_EXCEPTION_CATCHING=0` (C++ exceptions on).
- **Exports:** the 22-function list in Appendix A; runtime methods
  `ccall, cwrap, HEAPF32, HEAPU8, HEAPU32, HEAP32`.
- **Output:** `dist/engine.js` (~17 KB) + `dist/engine.wasm` (~141 KB;
  ~50 KB gzipped).

A post-build `scripts/patch_engine.py` rewrites the Emscripten-generated environment
detection, forcing `ENVIRONMENT_IS_NODE = false` in `engine.js` so the modular
factory loads cleanly across Node, browser, and Workers rather than taking
Emscripten's CommonJS auto-path. (`scripts/patch_engine.py`.)

**Scalar fallback.** `npm run build:all` (`scripts/build-all.mjs`) builds the
SIMD engine above and then re-runs the same compile with `WASM_SIMD=0` to emit
`dist/engine.scalar.{js,wasm}`, a non-SIMD engine for runtimes without WASM
SIMD. The JS loaders probe `WebAssembly.validate` for SIMD support and pick the
scalar artifact when it is absent. Both engines compile from the same source, so
`prepublishOnly` runs `build:all` first to keep the shipped SIMD and scalar
artifacts in lockstep with the current `engine/`.

### 10.2 Native builds of the backend headers

The backend headers also compile natively, outside the package: the engine
benchmarks and the pybind11 binding that ANN-Benchmarks and VIBE load
(`benchmarks/engine/vibe/pikelet_py.cpp`) build them with
`-DPIKELET_ENABLE_AVX512_SIMD -DPIKELET_ENABLE_AVX2_SIMD
-DPIKELET_ENABLE_SSE2_SIMD` and the matching `-m` flags. The kernels are
compile-time gated on `__AVX512F__` (plus `__AVX512BW__` for uint8), so a host
without AVX-512 falls back to AVX2. CI's engine ISA sweep compiles the headers
under each define combination, AVX-512 included, so no path stops compiling
unnoticed. Recall and graph structure match the WASM build; only runtime
overhead differs. (An N-API addon, `native/`, did this until 0.16; it is
archived in [`archive/v0/` at the v0.17.0 tag](https://github.com/mcn92/pikelet/tree/v0.17.0/archive/v0/packages/pikelet-wasm/native).)

---

## 11. Configuration Reference

### 11.1 `Pikelet.create(opts)` — JS defaults (the effective ones)

| Option | Default | Notes |
|--------|---------|-------|
| `dim` | required | positive integer |
| `maxElements` | `100000` | capacity, pre-allocated |
| `metric` | `'cosine'` | `'cosine'` or `'l2'` |
| `quantized` | `true` | uint8 backend when true |
| `M` | `12` | |
| `efConstruction` | `75` | |
| `efSearch` | `100` | valid range 1–4096; mutable via `setEfSearch()` or overridden per query |
| `seed` | `108` | deterministic HNSW level-assignment seed |

Removed options (`compressed`, `varianceSample`) throw if passed.

### 11.2 C ABI fallback defaults (direct-ABI callers only)

`M=12`, `ef_construction=75`, `ef_search=100`, `max_elements=100000`, and
`seed=108`, applied only when a non-positive value reaches `pikelet_init`.
Normal JS callers already pass these explicitly.

### 11.3 Build constants

`MAX_HANDLES=64`, `INVALID_HANDLE=0xFFFFFFFF` (engine.cpp);
`INITIAL_MEMORY=16MB`, `STACK_SIZE=64KB` (scripts/build-engine.mjs).

---

## 12. Invariants

- **I1 — Handle validity.** A handle is valid from `pikelet_init` until
  `pikelet_dispose`; range and null checks guard every ABI call. Max 64 live.
- **I2 — Single-threaded.** All access to a WASM instance must be from one
  thread; enforced by the WASM model, not the code. Each worker_thread or
  Worker isolate needs its own instance.
- **I3 — Insert ids are sequential and unique** within a handle (`count_++`),
  until compaction renumbers survivors (transparent through the JS id map).
- **I4 — Capacity is hard.** Insert at `count == max_elements` returns
  `UINT32_MAX` and mutates nothing.
- **I5 — Delete is immediate and permanent** (no undelete); the node is skipped
  from the next search on.
- **I6 — Compact preserves the live set**, rebuilds the graph (quality may shift),
  and renumbers survivors in old-id order. (The JS layer does not rely on the
  renumbering rule — it consumes the `compact_remap` out-map.)
- **I7 — Deletion state is not serialized.** Import returns all vectors live;
  compact before export to persist deletes. JS `export()` enforces
  `ghostCount===0`.
- **I8 — Envelope validation on import.** dim/metric/quantized mismatches (and,
  for v3, mapping-count / nextExtId inconsistencies) throw before the WASM import.
- **I9 — Export pointer lifetime.** The `pikelet_export` pointer is valid only
  until the next export on that handle or dispose; copy immediately.

---

## 13. Limitations and Non-Goals

- **No metadata storage.** The index stores vectors + graph only. *Filtered*
  search exists (`searchFiltered`), but the caller supplies the allowed-id set
  and owns all id→metadata mapping.
- **No server-side persistence in Node.** In-memory only; persistence is
  `export()`/`import()` that the application drives.
- **No concurrency within an instance.** Single-threaded by design.
- **No cross-handle / multi-index query merge.** Each handle is independent.
- **No incremental serialization.** `export` writes the whole index.
- **No automatic compaction.** The host triggers it.
- **No dimensionality reduction.** Vectors arrive at their final dimension.
- **Backend code is duplicated, not shared.** float and uint8 backends repeat the
  graph algorithm; a change to HNSW logic must be made in both.
- **Relaxed SIMD is non-deterministic** and therefore opt-in; the default build
  is the reproducible one.

---

## Appendix A: WASM Export Inventory

23 functions exported by `scripts/build-engine.mjs` (`-s EXPORTED_FUNCTIONS`):

**Index API:** `_pikelet_init`, `_pikelet_add`, `_pikelet_bulk_insert`,
`_pikelet_query`, `_pikelet_query_filtered`, `_pikelet_delete`,
`_pikelet_compact`, `_pikelet_compact_remap`, `_pikelet_count`,
`_pikelet_memory`, `_pikelet_ghost_count`, `_pikelet_ghost_ratio`,
`_pikelet_export`, `_pikelet_import`, `_pikelet_dispose`,
`_pikelet_dimension`, `_pikelet_shutdown_all`, `_shutdown_all`.

**Stateless kernels:** `_pikelet_sketch_scan` — brute-force top-C scan over
affine-u8 sketch rows (used by the `.pikelet` reader's resident scan; no
handle involved).

**Utilities:** `_emsc_malloc`, `_emsc_free`, `_pikelet_profile_print`,
`_pikelet_profile_reset`.

**Runtime methods:** `ccall`, `cwrap`, `HEAPF32`, `HEAPU8`, `HEAPU32`, `HEAP32`.

Selected signatures:

| Export | Signature → returns |
|--------|---------------------|
| `_pikelet_init` | `(dim, max_elem, quantized, metric, M, ef_c, ef_s, seed)` → handle / `0xFFFFFFFF` (non-positive `M`/`ef_*`/`seed` select the defaults) |
| `_pikelet_add` | `(handle, vec_ptr)` → id / `0xFFFFFFFF` |
| `_pikelet_bulk_insert` | `(handle, vecs_ptr, n)` → inserted count |
| `_pikelet_query` | `(handle, q_ptr, k, ef_search, ids_ptr, dists_ptr)` → count |
| `_pikelet_query_filtered` | `(handle, q_ptr, k, ef_search, ids_ptr, dists_ptr, bitset_ptr, bitset_len)` → count |
| `_pikelet_compact_remap` | `(handle, out_buf, out_capacity)` → pre-compaction count |
| `_pikelet_export` | `(handle, out_size_ptr)` → data_ptr / null |
| `_pikelet_import` | `(handle, data_ptr, size)` → `0` / `-1` |
| `_pikelet_sketch_scan` | `(sketches_ptr, scales_ptr, offsets_ptr, count, dims, query_ptr, metric, top_c, out_ids_ptr, out_dists_ptr)` → count written |

---

## Appendix B: Serialization Byte Layouts

### FloatHNSW blob — magic `0x464C4831` ("FLH1"), version 1

```
0   u32   magic 0x464C4831
4   u32   dims
8   u32   version (1)
12  u32   count
16  u32   entry_point
20  u32   max_level
24  u32   M
28  u32   M0
32  u32   metric (0=L2, 1=Cosine)
36  u32   ef_construction
40  count×dims×f32   vectors (raw or normalized)
... per node: u32 level, then per level: u32 edge_count, edge_count×u32 neighbor ids
```

Deletion state not serialized.

### Uint8FloatHNSW blob — magic `0x49384831` ("I8H1"), version 2

```
0   u32   magic 0x49384831
4   u32   dims
8   u32   version (2)
12  u32   count
16  u32   entry_point
20  u32   max_level
24  u32   M
28  u32   M0
32  u32   metric
36  u32   ef_construction
40  count×f32   scales
... count×f32   offsets
... count×dims×u8   quantized data
... per node: u32 level, u32 base_edge_count, base edges (u32 neighbor + f32 dist),
              then per upper level: u32 edge_count, edges (u32 neighbor + f32 dist)
```

`sum_q`/`sum_q2` are recomputed on load, not stored. Pre-v2 blobs omit edge
distances and have them recomputed on import. Deletion state not serialized.

### JS export envelope (v3) — magic `0x504E434B` ("PNCK")

See §9.3. 32-byte header + `[intId,extId]` mapping table + backend blob.

---

*End of document.*
