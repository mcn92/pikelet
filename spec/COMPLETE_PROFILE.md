# Pikelet Complete Search Artifact Profile

Copyright 2026 Matthew Noonan. This specification is part of the Pikelet
project and is licensed under the Apache License 2.0 (see `LICENSE`).

**Status:** Frozen. This document defines `.pikelet` format 2
([FORMAT.md](../FORMAT.md#format-2-is-frozen)): every future reader opens
every file it describes, and the meaning of an existing byte, field or
segment version will not change. Section 9 says what may still be added.
Sections 3, 4, 5 and 9 are normative, except where section 4 marks reader
behaviour; sections 2, 7 and 8 are design record. Since 0.17 readers
refuse format 1, a format-1 embedded sketch, query-interpretation kind 1
and the Pancake-era profile strings, and the calibration region is
reserved (section 3.6).
**Profile of:** the Search Artifact Contract (`SEARCH_ARTIFACT_CONTRACT.md`, section 9.4)
**File extension:** `.pikelet`
**Magic:** `PSF1` (`0x31465350`, little-endian u32)

## 1. Purpose

One file that is a search engine for one corpus. A complete artifact carries
the contract's corpus, index, encoder and evaluation components under a
single content-addressed identity, so that a reader can answer
natural-language queries with hydrated, grounded results using nothing but
the file and byte-range reads against it. (It carried a fifth, a fitted
calibration, until 0.17; section 3.6.)

The profile composes formats this repository has already frozen rather than
inventing new ones: the index segment is a complete `.pikelet-sketch`
artifact embedded verbatim, and the query-interpretation segment carries the
encoder. The container contributes
identity, addressing, and the corpus layout — the three things the
2026-08-13 composition spike (`examples/one-file-search/`) identified as
missing between the components.

## 2. Design decisions (resolved 2026-08-13)

1. **Compile-time identity mapping.** Index row `i` IS corpus record `i`.
   The compiler renumbers when assembling the file; the container carries no
   id map and readers perform no id translation. A producer packing a
   snapshot with a non-identity internal/external id map MUST renumber the
   corpus to match the index's internal order (or rebuild) at compile time.
2. **Embedded sketch artifact as the index segment.** The index segment's
   bytes are a valid `.pikelet-sketch` file (SKETCH_PROFILE.md), opened by
   the existing sketch reader at `indexOffset`. Depth-1 execution, staged
   boot, and resident-hash verification are inherited, not re-specified.
3. **One query-interpretation unit.** Encoder and calibration share a
   segment and a version, because calibration may consume the encoder's
   feature stream and hidden state, not only its output vector. They cannot
   version independently. (Since 0.17 the calibration region is reserved;
   the segment layout is unchanged.)
4. **Three query-interpretation kinds.** Kinds 1 and 2 were added
   2026-08-14 for the wiki-scale compile: inline student encoders (kind 1)
   and pinned external encoders with verification vectors (kind 2,
   contract section 4.4 mode 2). Kind 3 (inline transformer, section 3.6)
   followed and is the product default — `pikelet compile`
   emits it. The three are not generations of one idea but corners of a
   trade-off: each picks two of self-contained, small, and teacher-quality
   (kind 3 gives up small — its encoder bytes are ~24 MB; kind 1 gives up
   teacher quality; kind 2 gives up self-contained). A conforming reader
   supports kinds 2 and 3; kind 1 was retired in 0.17 and readers MUST
   refuse it.

## 3. File layout

All integers little-endian. All offsets absolute. Segments begin at
16-byte-aligned offsets; inter-segment padding MUST be zero bytes.

```
[0, 64)       header
[64, ...)     manifest        canonical JSON, manifestBytes long
[...]         segment table   segmentCount x 48-byte entries
[...]         segments        in table order, 16-byte aligned
```

### 3.1 Header

| Offset | Type | Field | Notes |
| ---: | --- | --- | --- |
| 0 | u32 | magic | `0x31465350` (`PSF1`) |
| 4 | u32 | formatVersion | `2` (corpus layout v2, profile `pikelet-complete-v2`); readers MUST reject other values, including `1` (corpus layout v1, profile `pikelet-complete-v1`, written through 0.4.0 and refused since 0.17) |
| 8 | u32 | manifestBytes | length of the canonical manifest JSON (readers MUST reject > 16 MiB) |
| 12 | u32 | segmentCount | number of segment-table entries |
| 16 | u64 | fileBytes | total file size; MUST match |
| 24 | 32 bytes | manifestSha256 | digest of the manifest bytes |
| 56 | 8 bytes | reserved | producers MUST write zero; readers MUST ignore |

The **artifact identity** (contract section 4.1) is `manifestSha256`. The
manifest commits to every segment's digest, so the identity transitively
commits to all content. `fileBytes` and the header itself are addressing
convenience, not identity: two files with identical manifests and segments
but different segment order have different bytes and the same identity.

### 3.2 Manifest

Canonical JSON (UTF-8, sorted keys, no insignificant whitespace — the byte
serialization the digest is computed over is the one in the file). Required
fields:

```jsonc
{
  "profile": "pikelet-complete-v2",                    // readers MUST refuse pikelet-complete-v1 and pancake-complete-v1/-v2
  "corpus": {
    "records": 208,
    "provenance": { "source": "folder", "name": "docs", "license": "CC-BY-4.0" },  // contract 4.3; license set by compile --license, omitted otherwise; null in pre-0.7.0 files
    // OPTIONAL: how the records were made (LAYERED_PROFILE.md 6.1); written by compile since 0.9.2, absent before.
    // A layer appended to this base must chunk under it. Readers that do not append ignore it.
    "ingest": { "chunker": "pikelet-section-v1", "targetTokens": 256, "overlapPercent": 15, "minTokens": 25 },
    // layout v2 (section 3.5):
    "layout": "records-v2",
    "pageRecords": 256,
    "pages": 1,
    "recordDigest": "sha256",
    "pageTableSha256": "..."                            // digest of the page table bytes
  },
  "dim": 384,
  "metric": "cosine",
  // format 2 only: SHA-256 of the index segment's first 256 bytes (the
  // embedded sketch's header — section 3.4). REQUIRED on format 2.
  "index": { "headerSha256": "..." },
  "encoder": { /* identity, preprocessing, dims, normalization — contract 4.4 list */ },
  "segments": [
    { "kind": "index",       "sha256": "...", "bytes": 126400 },
    { "kind": "corpus",      "sha256": "...", "bytes": 167994 },
    { "kind": "query-interp","sha256": "...", "bytes": 1208893 },
    { "kind": "evaluation",  "sha256": "...", "bytes": 190192 }
  ],
  "sampleQueries": [ "..." ]
}
```

Segment order in `segments` MUST match the segment table. Unknown manifest
fields MUST be ignored by readers (and are covered by the identity digest).

### 3.3 Segment table entry (48 bytes)

| Offset | Type | Field |
| ---: | --- | --- |
| 0 | u32 | kind (`1` index, `2` corpus, `3` query-interp, `4` evaluation, `5` lexical, `8` row map) |
| 4 | u32 | reserved (producers write zero; readers ignore) |
| 8 | u64 | offset (16-byte aligned) |
| 16 | u64 | bytes |
| 24 | 24 bytes | reserved (producers write zero; readers ignore) |

Exactly one segment of each kind 1–3 is REQUIRED; evaluation (kind 4) is
REQUIRED for conformance but a reader MAY serve queries without reading it.
At most one lexical segment (kind 5, section 3.8) MAY be present, and at
most one row map (kind 8, section 3.9). Kinds 6 and 7 belong to the layered
profile.
Unknown kinds MUST be skipped (they are still committed via the manifest).

### 3.4 Index segment (kind 1)

A byte-for-byte valid `.pikelet-sketch` artifact (magic `PSA1`), row ids
`[0, count)` binding positionally to corpus records — unless a row map
(section 3.9) groups the rows into records, in which case `count` is the
row map's row count instead of `corpus.records`. Readers open it with
the sketch reader against a range source offset by the segment's `offset`;
`staged` open is RECOMMENDED for interactive hosts.

The segment is deliberately lazy, so the container's whole-segment digest
is not checked at open — which means the sketch's *self*-checks
(`residentSha256`/`vectorsSha256`, held in its own header) are not by
themselves authentication: an attacker who rewrites the segment also
rewrites those fields. Format 2 therefore commits to the sketch's 256-byte
header in the manifest (`index.headerSha256`, REQUIRED): a reader MUST
verify the header against it at open, which anchors the header's metric /
dim / count and its `residentSha256` / `vectorsSha256` — and through them
the resident prefix and the lazy rows — to the artifact identity without a
whole-segment read. On every format a reader MUST also cross-check the
sketch header's metric, dim, and count against the identity-verified
manifest.

### 3.5 Corpus segment (kind 2)

The contract's section 4.8 id-to-byte-range requirement, with each
record read range-verifiable (contract sections 4.1 and 7). Format 2
uses layout `records-v2` (manifest `corpus.layout`); offsets are
relative to the segment start:

```
[0, 4)                 u32 count
[4, 8)                 u32 pageRecords (P)        1 <= P <= 65536; 256 by default
[8, 8 + 8*(count+1))   u64 offsets[count+1]       record i = [offsets[i], offsets[i+1])
[A, A + 32*pages)      pageSha256[pages]          pages = ceil(count / P); entry p is the
                                                  SHA-256 of recordSha256[p*P, min(count,(p+1)*P))
[B, B + 32*count)      recordSha256[count]        SHA-256 of each record's bytes
[C, ...)               records                    UTF-8 JSON, one object each; offsets[0] MUST equal C
```

Record objects carry at minimum `title`, `text`, `sourcePath`; `preview`,
`anchor`, and `url` are OPTIONAL. Hydrating result id `i` is one range read
of `[offsets[i], offsets[i+1])` — resident cost is the offsets array
(`8*(count+1)` bytes, ~1.6 MB at 200k records). Readers MAY cache records;
cache state MUST NOT change results.

The manifest commits to the page table (`corpus.pageTableSha256`, together
with `pageRecords`, `pages`, and `recordDigest: "sha256"`), so the
verification chain is: identity → page table (read at open, 32 bytes per
`P` records — 57 KB at 456k records) → one page of record digests (one read
of `32*P` bytes the first time a record in that page is hydrated; readers
SHOULD cache verified pages) → the record. A reader MUST verify the page
table against the manifest at open, and each hydrated record against its
digest (after verifying that digest's page) before returning it; a mismatch
MUST fail the hydration, not degrade it. Per-record reads stay one range
read plus, per page touched, one small read.

Files MUST use layout v2 and header `formatVersion` 2. A reader MUST
reject a manifest whose layout does not match its header version. (Layout
v1, with no per-record digests, was format 1's; readers refuse it since
0.17.)

### 3.6 Query-interpretation segment (kind 3)

```
[0, 4)    u32 version          shared encoder+calibration version
[4, 8)    u32 kind             2 = external-transformers-v1, 3 = inline-transformer-v1,
                               4 = inherited-v1 (layers only; LAYERED_PROFILE.md 4.5);
                               1 = student-inline-v1 is refused since 0.17
[8, 12)   u32 encoderBytes
[12, 16)  u32 calibrationBytes
[16, ...) encoder              per kind, below
[...]     calibration          reserved (below)
```

**kind 1 — student-inline-v1 (retired in 0.17):** encoder bytes were a
distilled student model and the calibration region its abstention model.
Readers MUST refuse it, telling the user to recompile from source.

**kind 2 — external-transformers-v1:** the contract's section 4.4 mode 2
(pinned external encoder). The encoder bytes are a UTF-8 JSON *declaration*
pinning the model (id, pooling, normalization policy, max tokens) and
carrying verification test vectors — query texts with their expected
embeddings at a declared tolerance — so a host-supplied encoder can be
checked against the artifact before serving. A reader without a host encoder for the
declared model MUST surface the artifact as requiring one, not fall back
silently. A reader given a host encoder MUST run it against every
verification vector before serving the first query — dimension equal to
the manifest's, every component within the vector's declared tolerance —
and MUST refuse the open on disagreement (encoder/index skew is a contract
violation, section 4.4). A verification vector's expected embedding MUST
itself be validated before comparison — exactly `dim` finite numbers — and
a malformed expectation MUST fail the verification rather than skip it
(NaN comparisons are never "within tolerance"). A kind-2 declaration
without verification vectors
is incomplete: a reader MUST refuse to serve it as verified and MAY serve
it only when the host explicitly accepts an unverified encoder, reporting
that state (the reference reader: `allowUnverifiedEncoder`,
`info().encoderVerified === false`).

**kind 3 — inline-transformer-v1:** the pinned teacher compiled into the
artifact as data. The encoder bytes are three length-prefixed regions:

```
[0, 4)   u32 declBytes      [4, 8)  u32 vocabBytes   [8, 12) u32 blobBytes
[12, ..) declaration        UTF-8 JSON: model identity, license
                            and attribution (the corpus-provenance rule of
                            contract 4.3 applied to weights), pooling,
                            normalization, max tokens, prefix policy,
                            test vectors and the blob layout (3.6.1)
[...]    vocab              UTF-8, one WordPiece token per line; line n
                            (from 0) is token id n
[...]    weight blob        block-quantized matrices and f32 parameters
                            (3.6.2)
```

`12 + declBytes + vocabBytes + blobBytes` MUST equal `encoderBytes`.

Weights are data; the kernels that execute them ship with the READER, never
inside the artifact (a reader MUST NOT execute code from artifact bytes —
contract section 7). A reader without transformer kernels for the declared layout MUST
surface the artifact as unsupported. Sections 3.6.1 to 3.6.5 define what a
kind-3 encoder computes, so that a reader with its own kernels can run
it; its test vectors (3.6.5) are the check that it does.

**The calibration region is reserved.** Through 0.16 it could hold a
fitted `retrieval-signals-v1` model (distance signals plus a
corpus-vocabulary bloom filter) that scored each query into a
`matchQuality` verdict. Since 0.17 a reader MUST NOT interpret the region,
whatever it holds, and verifies it only as part of the segment digest: a
reader MUST NOT refuse a file, or change a result, because of what the
region holds, including bytes that are not JSON. This holds for every
format-2 file; removing the region would be a new format version
(section 9). A producer writes `{"kind":"retrieval-signals-v1","asset":null,"vocabBloomBase64":""}`,
the bytes the reference compiler has written since 0.15, so pack
identities did not change when the verdict was removed.

#### 3.6.1 Kind-3 declaration

UTF-8 JSON. The fields a reader uses:

| Field | Meaning |
| --- | --- |
| `model` | the source model's name, e.g. `sentence-transformers/all-MiniLM-L6-v2`; informational, though a reader MAY key reader behaviour on it (the reference reader picks its rank-fusion defaults by model) |
| `license`, `attribution` | the weights' license and credit (contract 4.3) |
| `dim` | MUST be 384 |
| `pooling` | `mean` (the default when absent) or `cls` (3.6.3) |
| `maxTokens` | the window, in tokens including `[CLS]` and `[SEP]`: an integer from 8 to 512; 512 when absent |
| `prefixPolicy` | `{ passage, query }`: strings prepended to text before tokenization; `query` for queries, `passage` for what the producer indexed; absent means empty |
| `layout` | `{ V, P, T, D, F, H, L, B, Q }`: V = 30522, P = 512, T = 2, D = 384, F = 1536, H = 12; L from 1 to 12; Q absent or 8 with B = 64 (u8 weights), or Q = 4 with B = 32 (u4 weights) |
| `testVectors` | verification vectors (3.6.5) |

`normalized` and `longInputs` are informational: 3.6.3 always scales the
vector to unit length, and `pooling` decides how long inputs are handled. A reader MUST refuse a declaration whose `dim`, `maxTokens`
or `layout` lies outside the values above, and a blob whose length differs
from the length 3.6.2 gives for the declared layout.

#### 3.6.2 Weight blob

A sequence of entries with no padding, in this order:

```
word embeddings          matrix V x D
position embeddings      matrix P x D
token-type embeddings    matrix T x D
embedding LayerNorm      f32 gamma[D], f32 beta[D]
L times:
  Wq (D x D), f32 bq[D]   Wk (D x D), f32 bk[D]   Wv (D x D), f32 bv[D]
  Wo (D x D), f32 bo[D]
  LayerNorm 1             f32 gamma[D], f32 beta[D]
  Wu (F x D), f32 bu[F]
  Wd (D x F), f32 bd[D]
  LayerNorm 2             f32 gamma[D], f32 beta[D]
```

All floats are IEEE-754 binary32, little-endian. A matrix `R x C` (R output
rows, C inputs; an embedding table's row is the token, position or type
id) is stored as its weights, then `R*C/B` f32 scales, then `R*C/B` f32
offsets. Row `r` holds blocks `k = r*(C/B) .. (r+1)*(C/B) - 1`, block `k`
covering columns `(k mod (C/B))*B` onward, and

```
W[r][c] = q(r, c) * scale[k] + offset[k],   k = r*(C/B) + floor(c/B)
```

With Q = 8, `q(r, c)` is the byte at `r*C + c`. With Q = 4, block `k`
occupies the 16 bytes from `k*16`: its weight `j` (0 to 15) is the low
nibble of byte `j`, and its weight `j + 16` the high nibble.

#### 3.6.3 Forward pass, pooling and windows

A BERT encoder with post-LayerNorm blocks, run on one window of `n` token
ids (`n <= maxTokens`):

1. `x[t] = LN_emb(word[id_t] + position[t] + type[0])` for t in 0..n-1.
2. Each layer: `q, k, v = Wq x + bq, Wk x + bk, Wv x + bv`; H = 12 heads,
   head `h` on dimensions `32h .. 32h + 31`; every token attends to every
   token of the window (no mask) with weights `softmax(q·k / sqrt(32))`;
   `x = LN1(x + Wo context + bo)`; `x = LN2(x + Wd GELU(Wu x + bu) + bd)`.
3. LayerNorm normalizes over D with the mean and the biased variance,
   epsilon 1e-12, then applies gamma and beta. GELU is the exact form,
   `0.5 v (1 + erf(v / sqrt 2))`.

Text is tokenized (3.6.4) into `[CLS] w... [SEP]`. The interior tokens
are split into consecutive windows of `maxTokens - 2`, each framed again
by `[CLS]` and `[SEP]`; text with no interior tokens is one window. With
`mean` pooling the vector is the sum of the final hidden states of every
token of every window, `[CLS]` and `[SEP]` included, divided by the total
token count. With `cls` pooling it is the first window's `[CLS]` state,
and later windows are not run. Either way the vector is then scaled to
unit L2 norm.

The reference kernels compute in binary32 and are bit-identical across
Node and the three major browser engines. Another implementation need not
match their bits: it MUST pass the declaration's test vectors (3.6.5).

#### 3.6.4 Tokenization

BERT's uncased WordPiece, with character classes fixed at **Unicode
14.0** so that every runtime gives the same ids:

1. **Normalize** the text, leaving runs of code points that are unassigned
   in Unicode 14.0 (general category Cn) untouched: map U+03A3 to U+03C3,
   apply NFD, remove nonspacing marks (category Mn in 14.0), and apply the
   full default lowercase mapping.
2. **Remove** these code points: U+0000–0008, U+000B, U+000C,
   U+000E–001F, U+007F–009F, U+00AD, U+0600–0605, U+061C, U+06DD,
   U+070F, U+180E, U+200B–200F, U+202A–202E, U+2060–2064, U+2066–206F,
   U+E000–F8FF, U+FEFF, U+FFF9–FFFB, U+FFFD, U+110BD, U+1BCA0–1BCA3,
   U+1D173–1D17A, U+E0001, U+E0020–E007F, U+F0000–FFFFD,
   U+100000–10FFFD, and lone surrogates. These are the controls other
   than tab, line feed and carriage return, the format and private-use
   characters of older Unicode tables, and U+FFFD; the format characters
   U+0890, U+0891, U+08E2, U+110CD and U+13430–13438 are not removed.
3. **Split** code point by code point: a CJK ideograph (U+4E00–9FFF,
   U+3400–4DBF, U+20000–2A6DF, U+2A700–2B73F, U+2B740–2B81F,
   U+2B920–2CEAF, U+F900–FAFF, U+2F800–2FA1F) is a word on its own; a
   code point unassigned in 14.0 joins the current word; whitespace
   (ECMAScript `\s`) ends the current word; punctuation (ASCII `!`–`/`,
   `:`–`@`, `[`–`` ` ``, `{`–`~`, or general category P in 14.0) is a word on
   its own; anything else joins the current word.
4. **Pieces:** a word of more than 100 UTF-16 code units is `[UNK]`.
   Otherwise take the longest vocabulary entry that prefixes it, then
   repeatedly the longest entry `##` + prefix of the remainder; if any
   position has no match, the whole word is `[UNK]`.
5. **Frame** the ids as `[CLS]`, the pieces, `[SEP]`. Ids are vocabulary
   line numbers (the last such line, if a token repeats).

The Unicode 14.0 tables are `complete/unicode-tables.mjs`, generated by
`scripts/gen-unicode-tables.py`. Step 1's NFD and lowercase mappings come
from the runtime, applied only to code points assigned in 14.0, whose
mappings Unicode's stability policies keep fixed; the reference reader
gives identical ids for every code point on Node 18, 22 and 24 (Unicode
15.1 to 17.0). Hugging Face's `BertTokenizer` differs for about 490 code
points, where its older tables classify a mark or punctuation character
differently.

#### 3.6.5 Test vectors

`testVectors` is an array of `{ text, embedding, tolerance, windows }`:
`embedding` is the `dim`-component vector the producer's encoder gave for
`text` (embedded as is, without a prefix), `tolerance` the largest
allowed difference in any component (0 < tolerance < 1; 1e-3 when
absent), and `windows` (optional) the window count 3.6.3 gives for the
text. Before embedding any of them, a reader MUST refuse a declaration
with more than 8 vectors, a vector spanning more than 2 windows, or more
than 1,024 tokens of vector text in all. Before the first query result it
MUST embed every vector and refuse to serve if a component differs by
more than its tolerance or the window count differs; a malformed expected
embedding fails, as for kind 2. A declaration without test vectors MAY be
served, reported as unverified (`info().encoderVerified === false`);
`pikelet compile` writes three.

### 3.7 Evaluation segment (kind 4)

A UTF-8 JSON object; a reader that reads it MUST verify its digest and
refuse anything but an object. `goldenQueries` is an array of the pack's
own tests, each `{ text, ... }` with one expectation: `expectId` (that
record id among the top 10), `expectTitle` (a record with that title
among the top 10) or `expectedTopId` (that record first); a golden with
none passes when the query returns anything. It MAY be empty: `pikelet
compile` keeps only goldens the assembled pack passes. `rerankSweep`
records the measurement that chose `recommendedRerank`. Other fields are
informational; packs compiled by 0.14.0 and earlier also carry
match-quality labels and calibration metrics, unused since 0.17. A layer's
evaluation segment is defined in `LAYERED_PROFILE.md` 4.7.

### 3.8 Lexical index segment (kind 5, OPTIONAL)

A static BM25 inverted index over the corpus records, for hybrid
retrieval. At most one lexical segment MAY be present; readers that
predate the kind skip it (section 3.3) and serve vector-only queries from
the same file. Layout `bm25-v1`:

```
[0,4)   u32 version = 1
[4,8)   u32 docCount        MUST equal manifest corpus.records
[8,12)  u32 termCount
[12,20) u64 totalTokens
[20,24) u32 doclenOffset    absolute within the segment (= 64)
[24,28) u32 termTableOffset
[28,32) u32 postingsOffset
[32,40) u64 postingsBytes
[40,64) reserved, zero
doclens    u32[docCount]     indexed tokens per record
termTable  termCount x 24 B  u32 hashLo, u32 hashHi, u64 postingsOffset
                             (relative), u32 postingsBytes, u32 df —
                             sorted by (hashHi, hashLo)
postings   per term          varint docId (first absolute, then deltas),
                             varint tf, repeated df times
```

Terms are addressed by hash only — fnv1a-32 of the lowercase token with
seeds `0` and `0x9e3779b9` — so a reader searches the fixed-width table
without materializing term strings. The sorted uniform hashes make the
table an implicit interpolation index, which is how the reference reader
serves segments above 8 MiB lazily: header and doclens resident, term
windows and postings fetched per query. A segment up to 8 MiB is read
whole and verified against its digest at open. Above that, the reference
reader's lazy reads are bounded to the segment but not verified one by
one; section 6 states what that allows and how a host closes it.
Hash collisions merge two terms' postings; over realistic vocabularies the
probability is negligible and the failure mode is a slightly-wrong lexical
score, never corruption. Terms are runs of lowercase `[a-z0-9']`, 2–32
characters long, after lowercasing the text; a reader tokenizes queries
the same way. Builders MAY skip function words; readers need no knowledge
of the builder's stopword list, because an unindexed query token simply
finds no postings. The segment stores term frequencies and document
lengths, not scores: the scoring function is reader behaviour (the
reference reader: BM25 with k1 = 1.2, b = 0.75,
idf = ln(1 + (N − df + 0.5)/(df + 0.5))).

The regions MUST tile the segment exactly in the order above; a reader
MUST reject a segment whose offsets disagree with its counts, whose
postings run past `postingsBytes`, or whose doc ids reach `docCount`.

### 3.9 Row map segment (kind 8, OPTIONAL)

Present when the index holds several vectors per corpus record: the
reference builder's `sentence-windows-v1` policy indexes each chunk's own
vector followed by one vector per run of `n` consecutive sentences of that
chunk (`compile --sentence-windows n`), so a single answering sentence is
not averaged away by the rest of its chunk. Records stay the unit of
results, citations and the corpus; only the index has more rows.

```
[0,4)   u32 version = 1
[4,8)   u32 records    MUST equal manifest corpus.records
[8,12)  u32 rows       MUST equal the index segment's row count
[12,16) reserved, zero
offsets u32[records + 1]
```

Record `i` owns rows `[offsets[i], offsets[i+1])`; `offsets[0]` is 0,
`offsets[records]` is `rows`, and offsets strictly increase, so every
record owns at least one row and every row maps to exactly one record. The
manifest MUST declare the policy that produced the rows as
`index.rowMap` (`{ kind, sentences, rows }`), and a reader MUST refuse a
file where a row map segment and `index.rowMap` are not both present or
both absent, or whose segment disagrees with the counts above. The segment
is small (4 bytes per record) and read eagerly with its digest verified.

Query semantics (section 4) apply to records: the scan and rerank run over
rows; a lexical candidate joins the rerank with every row its record owns;
an excluded record masks all of its rows before the top-C cut; and the
distance-ordered rerank output collapses to records, each at its best
row's distance, before fusion, abstention and hydration. A reader that
predates kind 8 skips the segment (3.3) and then fails the row-count
cross-check in 3.4, so it refuses the file rather than misreading it. The
layered profile does not yet define rows; producers and chain readers MUST
refuse to layer a member that carries a row map.

## 4. Execution semantics

`open(source)`:

1. Read header (64 bytes); check magic, version `2`, sane counts
   (`manifestBytes` ≤ 16 MiB, 1 ≤ `segmentCount` ≤ 64, `fileBytes` a safe
   integer equal to the source size when the source reports one).
2. Read manifest + segment table; verify `manifestSha256`; parse; verify
   table/manifest agreement (kinds, packed 16-byte-aligned offsets within
   file, byte lengths, one segment per known kind, unknown kinds skipped),
   and the profile/layout against the header version.
3. Read the query-interpretation segment and verify its digest. A reader
   MAY defer a large kind-3 encoder region instead of reading it at open
   (the reference reader defers above 4 MiB): it reads the 16-byte
   segment header eagerly, fetches the full segment before the first
   query needs the encoder (prefetching in the background by default),
   verifies the whole-segment digest then, and MUST byte-compare the
   header it used at open against the verified segment before any query
   result is returned — a
   mismatch fails every query, never degrades one. Until the encoder
   arrives, `info()` serves the identity-verified manifest declaration
   and reports encoder verification as unknown. Eager readers read the
   segment in one request and verify
   its digest; check its version word; load the encoder; for
   kind 2 with a host encoder, verify the host encoder (section 3.6).
4. Open the index segment with the sketch reader (staged or full); read the
   corpus tables (count + offsets, plus the page table on layout v2) in one
   read; check the count words against the manifest, the offsets
   (monotonic, starting exactly where the tables end, ending inside the
   segment), and on layout v2 the page table's digest.
5. The artifact is now serving. Total cold-open transfer at the reference
   corpus: header + manifest + query-interp + sketch stage-1 — under 2 MB.

Every read in steps 1–4 (and every lazy read below) is issued only after
its `(offset, length)` has been validated — safe non-negative integers, no
overflow, within `fileBytes`, within the source's size when known, and
within the reader's per-read budget (the reference reader: 256 MiB per
open-path read, configurable; 16 MiB per corpus record; 2 GiB absolute) —
and MUST return exactly the bytes requested. A short read is a failure, not
a partial success. u64 fields above `2^53 - 1` are rejected.

`query(text, k)`:

1. Encode: text → vector.
2. Search: sketch scan + one parallel rerank fetch round (SKETCH_PROFILE.md
   section 3). The manifest MAY carry fetch hints (`recommendedRerank`,
   `recommendedGap`) that readers SHOULD apply when the caller does not
   override: a producer that laid rows out in cluster order chooses the
   coalescing gap that matches its cluster geometry, and a reader using a
   narrower gap forfeits the layout's request savings. `recommendedGap` is
   a floor: a reader MAY coalesce at a wider gap (the reference reader uses
   its source's preferred gap when that is wider, 256 KiB over HTTP), since
   a wider gap merges a superset of the same runs and trades bytes for
   requests. When the artifact carries a lexical segment (3.8), a reader
   MAY add its keyword matches to the rerank as extra candidates, scored
   by exact vector distance like any candidate; that is what recovers a
   known-item lookup the sketch scan's top C missed. **Reader behaviour,
   not format:** how results are then ordered (rank fusion, its
   constants and weights, cut-offs) may differ between readers and
   releases. The reference reader fuses the distance and keyword rankings
   by weighted reciprocal rank (`complete/fusion.mjs`) and also offers
   pure distance order with keyword candidates added.
3. Hydrate: one range read per result id via the corpus offsets; on layout
   v2, verify the record against its digest (fetching and verifying that
   digest's page on first use). A record that fails verification fails the
   query rather than being returned.
4. Ground (**reader behaviour, not format**): grade the query's content words against the first five
   passages in returned order and report the passage that contains the
   most of them, with the words it contains and lacks. This needs only the
   passages' text, so it runs for every pack; it is absent only when the
   query has no gradable word.

Result shape: `{ results: [{ id, distance,
title, text, sourcePath, ... }], grounding: { recordId, passageIndex,
coverage, covered, uncovered } }` — ids, distances, and hydrated records
in one response; returning bare ids does not satisfy this profile. `id`
and `distance` are reserved result names: they MUST come from the search,
and a corpus record carrying fields of those names MUST NOT replace them
(records are application data; the binding between a record and the row
that matched is the reader's to assert). A reader MUST validate `k`
(positive integer, capped to the corpus size) and MUST refuse queries
after `close()`; `close()` MUST be idempotent.

## 5. Conformance

- **The format-2 conformance set** ([`conformance/`](../conformance/)):
  committed packs (kind 2, both metrics, a layer) and a kind-3 pack
  published as a release asset, never rebuilt, with the identities,
  record digests and vector-search results (ids, and distances within
  `distanceTolerance`) a reader must reproduce. A reader that passes it
  reads format 2; it is run by `npm test`, and with the release asset by
  `npm run test:conformance`.
- **Fixtures:** `test/complete_profile.mjs` (run by `npm test`, so by CI)
  builds every fixture deterministically in-process — no downloads, no
  model weights — and is the reference reader's conformance suite:
  (A) a seeded kind-2 format-2 artifact with a deterministic host encoder,
  covering open/query/hydrate, host-encoder verification, per-record and
  page-table tamper detection, structural rejection of hostile headers,
  tables, and offsets, read budgets, truncation and short reads, unknown
  and duplicate segments, and format-version bounds; (B) refusal of every
  pre-0.17 form: a format-1 header, a `pancake-complete-v2` profile, a
  kind-1 pack, a pack whose embedded sketch is format 1, and a sketch
  builder asked for `rowIntegrity: false`; (C) a kind-2 artifact compiled
  from the committed
  `test/fixtures/encoder-conformance` assets and host-encoded by the
  fixture's student model, whose hydration round-trips the source corpus
  and whose compile MUST be byte-deterministic. Kind 3 is covered by
  `test/build_encoder.mjs` (the pinned BGE encoder, compiled and queried
  in CI) and by `examples/one-file-search/test-inline.mjs` against the
  shelf's wiki pack.
- **Producer:** emits structurally valid files whose manifest digests
  verify, whose index segment passes sketch-profile conformance, whose
  corpus round-trips every record, and whose evaluation bounds hold under
  the reference reader.
- **Reader:** verifies identity before serving (manifest digest; segment
  digests for eagerly-read segments; sketch resident hash), rejects
  unsupported versions/encoders, executes section 4, and passes the golden
  fixtures.
- All artifact bytes are untrusted input: every offset/length/count is
  validated before allocation per the contract's section 7 rules, and reads
  respect the layered budgets the readers already enforce.

## 6. Integrity stance

Format 2 commits to every corpus record individually (section 3.5): a
hydrated record is verified on its own range read through the page table
the manifest commits to, which is contract section 4.1's range-verifiable
chunk commitment sized to the corpus's real read shape (one record). Eager
segments (manifest, query-interp, evaluation, corpus tables) verify whole.
The index segment is anchored through the manifest's header commitment
(section 3.4): the sketch header is verified at open, so its
`residentSha256` authenticates the resident prefix and its `vectorsSha256`
authenticates the lazy rows, both under the artifact identity.

With a **format-2 embedded sketch** (SKETCH_PROFILE.md section 2.4 —
interleaved per-row digest blocks anchored by a page-hash table in the
resident prefix, which `residentSha256` and therefore `index.headerSha256`
and the identity cover), every rerank row is verified on the read that
fetches it: nothing that influences a query goes unauthenticated, per
read. `info().indexRowIntegrity` reports `'per-row-sha256'`.

**The one exception is a lexical segment over 8 MiB** (3.8). Its lazy
reads are confined to the segment but not verified one by one, so until
a full pass a host that alters those bytes can change which authentic
records rank highly, and which are found at all; it cannot change what a
returned record says, since records and rows are still verified. A
reader MUST report this state (the reference reader:
`info().lexical.integrity === 'unverified-lazy-reads'` and `verified:
false`) and SHOULD offer a full verification pass (`verifyLexical()`)
and vector-only retrieval. Format 2 has no per-read commitment for this
segment; one would be an addition under section 9.

Format 1 (whole-segment digests only) was every released artifact
through 0.4.0; since 0.17 readers refuse it.

## 7. Relationship to existing tooling

- **Compiler:** `pikelet`'s pipeline (ingest → chunk → embed
  → index) becomes the frontend; a `compile` step
  assembles its outputs into one `.pikelet`. Requires bytes-in/bytes-out
  builder variants (spike lesson) and compile-time renumbering.
- **Hosts:** a static page with the browser reader, a Worker, and Node all
  open the same file; the Worker example becomes one host among three.
- **Existing profiles:** `.pnck` and `.pikelet-sketch` remain valid
  standalone profiles; this container embeds the sketch profile.
  (`.pikelet-range` was later retired, in 0.16; contract section 9.2.)

## 8. Open questions

1. ~~Corpus compression (per-record or segment-level) — record-granular
   range reads argue for per-record; measure before deciding.~~
   **Resolved: not adopted.** Measured 2026-09-12 on the wiki corpus
   (456,153 records, 332 MB raw) against the real 200-query eval
   ground-truth access pattern
   (`docs/measurements/corpus-compression/`). Per-record compression
   works cleanly — gzip and brotli both compress every record
   independently with zero page amplification by construction (one
   range read still hydrates exactly one record) and a real ~40-50%
   byte reduction (brotli: wire 3,143 B vs. raw 5,933 B per query, mean
   over the eval set). Segment/page-level compression was rejected by
   measurement the same way corpus-v2's digest geometry was in question
   6: even the smallest page size tested (16 records) already costs
   5.2–5.6x amplification per query (fetching+decompressing a whole
   page to hydrate a handful of scattered ids), rising to 130–156x at
   512 records/page — the corpus-size win doesn't survive contact with
   real hydration, which touches records too scattered for a page to
   amortize. So per-record was the size/latency winner either way. Not
   adopted anyway: brotli decode has no standard programmatic browser
   API (only transparent HTTP-layer decoding), so shipping it as a
   corpus codec means bundling a WASM brotli decoder for the browser
   target; gzip decode is free everywhere via `DecompressionStream`/
   `node:zlib`, but the byte win it alone provides (~40%) wasn't judged
   worth taking on a new codec dependency against this project's
   no-native-dependencies, runs-everywhere position. Corpus records
   stay raw UTF-8 JSON (section 3.5, unchanged).
2. ~~Whether `sampleQueries` belongs in the manifest or the evaluation
   segment (identity implications of moving it).~~ **Resolved: manifest**
   (already the shipped behavior — section 3.2, read at
   `packages/pikelet-wasm/complete/index.mjs:980`; this entry just records the reasoning).
   Evaluation (kind 4) is required for conformance but a reader MAY
   serve queries without ever reading it (section 3.3) — sampleQueries
   is example-query text a host may want to show before a user has
   searched at all (empty-state UI, docs), so it has to be reachable
   from the manifest, which is always resident, independent of whether
   the evaluation segment is fetched. Moving it to the evaluation
   segment would tie its availability to a segment reads can skip.
5. ~~Browser reader packaging (the encoder runs in plain JS today;
   confirm no Node-only dependencies before freezing the host story).~~
   **Resolved: confirmed.** `complete/*.mjs` (the reader/encoder path)
   has zero `require('fs')`/Node-only calls — every `fs` use in the
   package is confined to the Node-side artifact builders and local
   file source (`pikelet-artifact-*.js`), which correctly aren't part
   of the browser bundle. The CLI has no model-runtime dependency
   (`@xenova/transformers` was removed in 0.12.0), and a real browser
   build already ships and runs the full encoder path, WASM engine
   included (`examples/one-file-search/web/playground-dist/`).
3. Signatures over the identity (contract section 10, question 7).
4. A `filters` or metadata-index segment — out of contract today
   (section 8), revisit only with a concrete host need.
6. ~~Per-row vector commitments (closing section 6's transitional gap per
   read).~~ **Resolved and shipped as SKETCH_PROFILE.md's format 2**,
   default since 0.5.0 (2026-08-26) — kept here as the design record.
   Measured 2026-08-25 on the wiki workload — byte/run model,
   adversarial dispersion, and real-HTTP wall-clock replay
   (`docs/measurements/row-commitments/ROW_COMMITMENT_MEASUREMENT.md`).
   Outcome, for SKETCH_PROFILE.md's next revision: **interleaved digest
   blocks** — each 16-row group stores a 16-byte-per-row truncated
   SHA-256 digest page inline ahead of its rows, with 32-byte page
   hashes in the resident prefix (891 KiB at wiki scale,
   identity-covered via `residentSha256`). Measured: ~0% query-latency
   overhead on HTTP/1.1 and HTTP/2 at 20/80 ms RTT (digests ride inside
   the reader's existing coalesced row runs — zero extra requests),
   ~3× byte inflation on the rerank's cold reads (~230 ms at 50 Mbps
   when bandwidth, not RTT, dominates), +4.2% file size,
   adversarial-safe (degrades linearly). Rejected by measurement:
   corpus-v2's 256-row/32-byte geometry (4–6× byte amplification),
   lazily fetched separate-region tables (~2× wall-clock on *both*
   protocols — request count dominates even under h2 multiplexing), and
   Merkle-per-run proofs (perpetual ≥0.75× byte cost, no cache
   convergence). Verify-everything hosts warm the ~7 MB digest region
   once instead of today's 167 MB full-vectors pass (~24× less
   transfer).
   (The outcome above was written before that revision; it is now
   `SKETCH_PROFILE.md` 2.4.)

## 9. Versioning, unknown values and additions

Format 2 is the set of version values `FORMAT.md` lists under
[Versioning](../FORMAT.md#versioning): container version 2 with profile
`pikelet-complete-v2` or `pikelet-layer-v1`, corpus layout `records-v2`,
sketch version 2, query-interpretation version 1 with kinds 2, 3 and 4,
lexical layout `bm25-v1` (segment version 1), and version 1 of the
tombstone, lineage and row-map segments.

- **Unknown versions refuse.** A reader MUST refuse a header
  `formatVersion`, profile, corpus layout or segment version word it does
  not know, and a query-interpretation kind it does not support (section
  3.6), rather than guess at the bytes.
- **Unknown additions are skipped.** A reader MUST skip a segment kind it
  does not know and ignore a manifest field it does not know; both stay
  covered by the identity. Reserved bytes are written as zero and
  ignored on read. Format 2 has no flag fields.
- **What may be added.** A new segment kind or manifest field that a
  reader which does not know it can skip and stay correct. A file that
  uses one is still format 2. An addition a file depends on is allowed
  only if a reader that predates it refuses such a file rather than
  misreads it (as a row map does, through the row-count check of 3.4);
  every file without it keeps opening everywhere.
- **What may not change.** The meaning of any existing byte, field, kind
  or version value. Such a change is a new format version, which readers
  open alongside format 2, never instead of it.
- **What is not format.** Ranking beyond the vector distance, grounding,
  the scoring of the lexical index and the rerank depth a reader chooses
  (section 4), and the chunking a producer applies.
