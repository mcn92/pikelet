# pikelet-wasm API

This page lists what `pikelet-wasm` supports: the names a program may import,
their options, what they return and how they fail. Anything not listed here
is internal, even when it can be imported. Field-level detail lives in the
type declarations (`complete/index.d.ts`, `src/pikelet.d.ts`), which ship
with the package; this page says which parts of them are promised.

The file format is a separate promise: see [FORMAT.md](FORMAT.md).

## 1. Compatibility

- From 1.0.0, a supported name, option, return field or error code changes
  incompatibly only in a major release. A minor release may add names,
  options, fields and codes; programs should ignore fields they do not know.
- Before 1.0.0, a minor release may break the API. Each such change is listed
  first in that release's [CHANGELOG](CHANGELOG.md) entry.
- A supported name that is to go is first marked `@deprecated` in the type
  declarations and in the CHANGELOG, and keeps working for at least one minor
  release before a major release removes it.
- Error messages are for people and may change in any release. Programs
  that branch on a failure use its `code` (section 5).
- Defaults marked here as tuning (read sizes, gaps, parallelism, caches) may
  change in a minor release. They change speed and bytes read, never which
  results a query returns.

## 2. Entry points

| Import | Status | What it is |
|---|---|---|
| `pikelet-wasm` | supported | The pack reader (section 3). |
| `pikelet-wasm/complete` | supported | The same module as `pikelet-wasm`. |
| `pikelet-wasm/hnsw` | supported | The HNSW vector index engine (section 4). |
| `pikelet-wasm/hnsw/web` | supported | The engine for bundlers, browsers and Workers. |
| `pikelet-wasm/hnsw/node` | supported | The engine's Node entry. |
| `pikelet-wasm/complete/builder` | internal | Writes pack files, for the `pikelet` CLI. |
| `pikelet-wasm/complete/*.mjs` | internal | Layer, format and transport modules, for the `pikelet` CLI. |
| `pikelet-wasm/engine.wasm` | internal | The engine binary, for bundlers that copy assets. |

The internal entry points work with the `pikelet` release of the same
version, which pins `pikelet-wasm` exactly. They may change in any release.

The reader resolves by export condition: `node` gets the Node entry, which
adds the Node-only names below and defaults `httpRangeSource` to `nodeFetch`;
`browser`, `workerd` and everything else get the portable entry.

## 3. The pack reader

### 3.1 Names

| Name | Runtimes | Purpose |
|---|---|---|
| `openPack(location, options?)` | all | Open a pack or an updated pack (a chain of layers). |
| `openPikeletFile(input, options?)` | all | Open one compiled pack file. |
| `httpRangeSource(url, options?)` | all | A range source over HTTP, for either open function. |
| `SUPPORTED_PROFILES` | all | Header format version → manifest profile this reader opens (`{ 2: 'pikelet-complete-v2' }`). |
| `FUSION_DEFAULTS` | all | Default rank-fusion parameters (`rrfK` 60, `lexicalWeight` 0.5, `guardMargin` 0.05). |
| `ENCODER_FUSION_DEFAULTS` | all | Per-encoder-model overrides of `FUSION_DEFAULTS`. |
| `fusionDefaultsFor(model)` | all | The fusion parameters a pack with that encoder model uses. |
| `fuseCandidates(vectorOrder, lexicalIds, options?)` | all | The reader's rank fusion, for callers fusing their own result lists. |
| `nodeFetch(url, init?)` | Node | A `fetch` that never decompresses; the Node default transport. |
| `diskBlobCache(dir?, options?)` | Node | A verified-bytes cache on disk, for the `blobCache` option. |
| `defaultBlobCacheDir(env?)` | Node | The cache directory `diskBlobCache` uses by default. |
| `DEFAULT_BLOB_CACHE_BYTES`, `DEFAULT_SMALL_CACHE_BYTES` | Node | `diskBlobCache`'s default size caps. |

The fusion values are tuning in the sense of section 1 only for their
defaults: `rrfK`, `lexicalWeight` and `guardMargin` are stable names.

### 3.2 Opening

`openPack(location, options?)` takes a file path, an `http(s)` URL, a range
source, or an array of members base first. It resolves to a `CompleteSearch`
for a compiled pack, or a `PikeletChain` for an updated one; tell them apart
by `info().profile` (`'pikelet-complete-v2'` or `'pikelet-layer-v1'`). A layer
is followed to its base through its parent locators.

`openPikeletFile(input, options?)` takes a path or a range source and opens a
compiled pack only. A layer passed to it is refused with code `PIKELET_LAYER`.

A range source is any object with `read(offset, length)` resolving to the
bytes asked for, and optionally `size`, `close()`, `preferredParallelism` and
`preferredGapBytes`.

Options (both functions; `openPack` applies them to every member):

| Option | Default | Effect |
|---|---|---|
| `expectedIdentity` | none | Refuse the file unless its manifest identity is this sha256 hex (code `IDENTITY_MISMATCH`). |
| `encodeQuery` | none | The host encoder; required for packs that declare an external encoder (kind 2). |
| `verifyEncoder` | `true` | Check the encoder against the declaration's verification vectors at open. |
| `allowUnverifiedEncoder` | `false` | Serve a kind-2 declaration that carries no verification vectors, marked unverified. |
| `verifyRecords` | `true` | Verify each record read against its digest. |
| `verifyIndexVectors` | `false` | Verify every index vector row at open, one streamed pass. |
| `prefetchEncoder` | `true` | Start fetching the built-in encoder as soon as open resolves. |
| `blobCache` | none | A store for bytes the pack commits to by digest; every hit is re-verified. |
| `lazyLexicalBytes` | 8 MiB | Keyword indexes larger than this open lazily (section 3.5). |
| `maxReadBytes` | 256 MiB | Largest single read while opening. |
| `maxRecordBytes` | 16 MiB | Largest single record read. |
| `prefetchRecords` | on for HTTP sources | Read the likely top records while the rerank is in flight. Tuning. |
| `rerankParallelism`, `rerankGap`, `rerankMaxRangeBytes` | see `query` | Defaults for `query()`'s fetch tuning. Tuning. |
| `sketchScanner` | auto in Node | Accelerate the resident scan with the engine's SIMD kernel; `false` uses the JS scan. Results are identical either way. |
| `createEncoder` | built in | Replace the built-in encoder's WASM kernel loader. |

`openPack` adds `maxDepth` (default 16 layers), `lineage` (a map from
identity to location, tried before a layer's own locator), `fetch` and
`httpRangeSource` (the transport for URL members and parents).

### 3.3 Querying

`query(text, options?)` resolves to `{ results, grounding? }`.

| Option | Default | Effect |
|---|---|---|
| `k` | 5 | Results to return; a positive integer. |
| `retrieval` | `'hybrid'` | `'hybrid'`, `'vector'`, `'lexical'` or `'augmented'` (section 3.5). |
| `fusion` | `info().fusion` | Rank-fusion parameters for this call, merged over the pack's. |
| `vector` | none | A precomputed query embedding of `dim` finite numbers; the text still drives keyword search and grounding. |
| `rerank` | the pack's recommendation | Candidates rescored exactly. More finds more true neighbours and reads more bytes. |
| `parallelism`, `gap`, `maxRangeBytes` | 8, source/pack preference, 16 MiB | Rerank fetch tuning. |

Each result is the stored record plus `id` (the record id) and `distance`
(lower is closer). Those two names always come from the search. A chain's
results also carry `layer`, and its query result carries the head's
`identity`; `(identity, id)` is the citation of a result.

`grounding`, present when the query has a gradable word, reports which of the
query's content words the best of the top five passages contains
(`covered`) and lacks (`uncovered`), with that passage's `recordId`,
`passageIndex` and `coverage` (0 to 1).

### 3.4 The rest of a pack

On a `CompleteSearch`:

- `info()`: identity, profile, name, license, record and row counts, `dim`,
  `metric`, the encoder declaration and whether it verified, the fusion
  defaults, the integrity state of each part, and the file layout. The full
  field list is `CompleteSearch.info` in `complete/index.d.ts`; all of its
  fields are supported.
- `record(id)`: one record, verified against its digest.
- `recordRange(id)`: the byte range a record occupies in the file.
- `evaluation()`: the pack's evaluation JSON, or `null`.
- `verifyVectors()`: verify every index row; resolves `true` or rejects.
- `verifyLexical()`: verify a lazily opened keyword index; resolves `false`
  when the pack has none.
- `close()`: release the source. Every later call fails.

A `PikeletChain` has `info()`, `query()`, `record(id)` (which adds the
record's `layer`, `tombstoned`, `supersededBy`, `successors` and
`currentSuccessor`), `citation(identity, id)`, `evaluation()` (the base's,
tagged `evaluationScope: 'base'`), `verifyLexical()` and `close()`.

### 3.5 Retrieval modes and integrity

- `hybrid` adds the keyword index's candidates to the vector rerank and orders
  results by reciprocal-rank fusion. `vector` ignores the keyword index.
  `lexical` ranks by BM25 alone. `augmented` adds the keyword candidates but
  keeps pure distance order. A pack without a keyword index answers `hybrid`
  and `augmented` as `vector`, and `lexical` with no results.
- Every byte the reader uses is verified against the pack's identity before
  it is returned, with two stated exceptions, both reported in `info()`:
  index vector rows are verified only after `verifyVectors()` (or
  `verifyIndexVectors` at open), and a keyword index larger than
  `lazyLexicalBytes` only after `verifyLexical()`. A program that needs
  every byte verified runs both, or queries with `retrieval: 'vector'` after
  `verifyVectors()`.

### 3.6 HTTP

`httpRangeSource(url, options?)` returns a range source with `init()`,
`stats` and `url`. Its options are `fetch`, `maxRetries` (6, for statuses 429,
502, 503 and 504), `idleTimeoutMs` (30 s), `maxFullFallbackBytes` (64 MiB, the
most it will download whole from a host that ignores Range), `cacheKeyParam`
(`'r'` in browsers, `null` in Node; pass `null` for presigned URLs),
`redirectGuard`, `preferredParallelism` and `preferredGapBytes`. The numeric
defaults are tuning.

The source pins the file's ETag and size at the first response; a later
response that disagrees fails with code `ARTIFACT_CHANGED`. A URL that
redirected to a signed URL is resolved again when the signed URL expires
(401 or 403).

`nodeFetch(url, init?)` supports `GET` and `HEAD`, sends
`Accept-Encoding: identity`, refuses any other `Content-Encoding`, refuses
redirects from https to http, and accepts `idleTimeoutMs`.

## 4. The engine

`pikelet-wasm/hnsw` exports the engine as its default export, plus
`PikeletError` and `PIKELET_ERROR_CODES`. The portable surface
(`PikeletApi` in `src/pikelet.d.ts`) is `create`, `restore`,
`inspectSnapshot`, `withIndex`, `fromVectors`, `SketchArtifact` and
`createSketchScanner`, with the index methods of `PikeletIndex`. The Node
entries add `NodeFileRangeSource`, `buildSketchArtifact`,
`buildSketchArtifactFile`, `buildSketchArtifactBytes`,
`openSketchArtifactFile`, `loadJsonFile` and `loadSnapshotFile`
(`NodePikeletApi`). All of these, their options and their result shapes are
supported as declared. Sketch artifacts follow
[spec/SKETCH_PROFILE.md](spec/SKETCH_PROFILE.md).

## 5. Errors

Every failure rejects the promise (or throws, for synchronous calls) with an
`Error`. Arguments of the wrong type or range are refused with a `TypeError`
or an `Error` naming the argument. A file that is malformed, truncated, of
an unsupported version or profile, or whose bytes do not match their
digests, is refused; the reader never returns bytes that failed
verification.

Errors a program may branch on carry a `code`. These codes are supported:

| Code | Thrown by | Meaning |
|---|---|---|
| `IDENTITY_MISMATCH` | open | The file's identity is not `expectedIdentity`. The error carries the found `identity`. |
| `PIKELET_LAYER` | `openPikeletFile` | The file is a layer; open it with `openPack`. |
| `ARTIFACT_CHANGED` | HTTP source | The file changed on the host during the session. Reopen it. |
| `ETIMEDOUT` | HTTP source, `nodeFetch` | The host sent nothing for `idleTimeoutMs`. |
| the codes in `PIKELET_ERROR_CODES` | engine | `PikeletError`, with `code`, optional `details` and `cause`. |

Other reader failures (integrity mismatch, format errors, HTTP status
failures, closed reader) carry no code; their messages say what failed.
