/**
 * pikelet-wasm/complete — reader for complete .pikelet artifacts
 * (spec/COMPLETE_PROFILE.md, profile pikelet-complete-v2). Opens either
 * encoder kind (3 inline-transformer, the default; 2 host-supplied encoder)
 * from a file path in Node or a range source anywhere. Files from before
 * 0.17 (format 1, Pancake-era profiles, the student encoder) are refused.
 */

/** A byte-range source: local file, HTTP, memory, or anything else. */
export interface CompleteRangeSource {
  /** Total bytes, when known. Verified against the header when present. */
  size?: number;
  preferredParallelism?: number;
  preferredGapBytes?: number;
  read(offset: number, length: number): Promise<Uint8Array | ArrayBufferLike>;
  close?(): Promise<void>;
}

export interface HttpRangeSourceStats {
  requests: number;
  bytes: number;
  acceptRanges: string | null;
  etag: string | null;
  fullFallback: boolean;
  /** Transient-status (429/502/503/504) retries issued, across all reads. */
  retries: number;
  /**
   * Redirect hops resolved while pinning the final URL. A redirecting host
   * (GitHub release assets) is resolved once and range reads go straight
   * to the target, so its rate-limited front door is charged per mount,
   * not per read; expired signed URLs (401/403) re-resolve automatically.
   */
  redirects: number;
}

export interface HttpRangeSource extends CompleteRangeSource {
  stats: HttpRangeSourceStats;
  /** The URL as given, before any redirect; a layer's parent locator resolves against it. */
  url: string;
  init(): Promise<void>;
}

export declare function httpRangeSource(url: string, options?: {
  preferredParallelism?: number;
  /**
   * Rows of the vector rerank closer than this many bytes are fetched in
   * one request, reading the bytes between them. Default 256 KiB, or 64 KiB
   * from the Node entry ('pikelet-wasm/complete' under Node). A pack's
   * manifest recommendedGap applies only when it is wider.
   */
  preferredGapBytes?: number;
  /** Cap on the one-time full download when a host ignores Range, enforced on received bytes. Default 64 MiB. */
  maxFullFallbackBytes?: number;
  /**
   * Query parameter appended per range read so each read gets its own HTTP
   * cache key (defeats Chromium's same-URL cache-entry lock). Default 'r',
   * except from the Node entry, where it defaults to null; pass null for
   * hosts that sign the full query string (presigned URLs) — range reads
   * then share the unmodified URL.
   */
  cacheKeyParam?: string | null | false;
  /**
   * Retries per read for transient statuses (429/502/503/504), with capped
   * exponential backoff (Retry-After honored when sane). Default 6; 0
   * disables. CDNs rate-limit the parallel range bursts a query issues.
   */
  maxRetries?: number;
  /**
   * How long, in milliseconds, each wait on the host (response headers, then
   * each body chunk) may go without progress before the read fails with code
   * ETIMEDOUT and the request is aborted. Default 30000; 0 disables. Retry
   * sleeps do not count.
   */
  idleTimeoutMs?: number;
  /**
   * Called with each redirect target before it is followed; throw to refuse
   * the hop. When set, range reads never auto-follow redirects. A chain walk
   * sets it for a parent named by a layer's locator, confining every hop to
   * the child's origin and directory (LAYERED_PROFILE.md 5.1.1).
   */
  redirectGuard?: (target: string) => void;
  /**
   * The fetch used for every request. Default nodeFetch under Node
   * (the package's node export condition), else globalThis.fetch. A runtime
   * whose fetch transparently decodes response bodies can pass one that does
   * not.
   */
  fetch?: (input: string, init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: 'follow' | 'manual' | 'error';
    /** Aborted when a request makes no progress for idleTimeoutMs. */
    signal?: unknown;
  }) => Promise<any>;
}): HttpRangeSource;

/**
 * Node only (the 'node' export condition): a fetch over node:http/node:https
 * that never decompresses, sends Accept-Encoding: identity and refuses any
 * other Content-Encoding. httpRangeSource defaults to it under Node.
 */
export declare function nodeFetch(input: string, init?: {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  redirect?: 'follow' | 'manual' | 'error';
  signal?: unknown;
  /** Inflate a gzip/deflate body a server sent despite identity (crawled HTML); Brotli/zstd still refused. */
  inflateGzip?: boolean;
  /**
   * Milliseconds the connection may sit idle (no response headers, or a gap
   * in the body) before the request fails with code ETIMEDOUT. Default
   * 30000; 0 disables. Time queued for a socket does not count.
   */
  idleTimeoutMs?: number;
}): Promise<any>;

/** openPikeletFile's options.blobCache: bytes keyed by their sha256 (lowercase hex, 32-64 digits). */
export interface BlobCache {
  get(key: string): Promise<Uint8Array | null> | Uint8Array | null;
  put(key: string, bytes: Uint8Array): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
}

/**
 * Node only (the 'node' export condition): a BlobCache on disk under `dir`
 * (default defaultBlobCacheDir()). Entries of 64 KiB or more get a file each,
 * evicting least recently used past maxBytes (default 2 GiB). Smaller ones
 * (per-query rows, records, digest pages) go to append-only log generations
 * capped at smallMaxBytes in total (default 64 MiB; 0 disables them), the
 * oldest generation dropped whole. flush() settles pending writes; close()
 * releases the log's file handles.
 */
export declare function diskBlobCache(dir?: string, options?: { maxBytes?: number; smallMaxBytes?: number }): BlobCache & {
  dir: string;
  flush(): Promise<void>;
  close(): Promise<void>;
};
/** $PIKELET_CACHE_DIR/blobs, else $XDG_CACHE_HOME/pikelet/blobs, else ~/.cache/pikelet/blobs. */
export declare function defaultBlobCacheDir(env?: Record<string, string | undefined>): string;
export declare const DEFAULT_BLOB_CACHE_BYTES: number;
export declare const DEFAULT_SMALL_CACHE_BYTES: number;

export interface CompleteQueryResult {
  /**
   * Each result is the hydrated corpus record plus the search's `id` and
   * `distance`. Those two names are reserved: they always come from the
   * search, and a record field of the same name is overwritten, never the
   * other way round.
   */
  results: Array<{ id: number; distance: number } & Record<string, unknown>>;
  /**
   * Which of the query's content words the best of the top five passages
   * (the one containing the most of them) contains (covered) and lacks
   * (uncovered). Absent only when the query has no gradable word. An
   * asked-for value in `uncovered` is one the best passage does not state.
   */
  grounding?: {
    /** Id of the passage that covered the most query words. */
    recordId: number | null;
    /** Index of that passage in the fused (or distance-ordered) window. */
    passageIndex: number;
    /** Share of the query's content words the passage contains, 0-1 (a heading-only match counts half). */
    coverage: number;
    covered: string[];
    uncovered: string[];
  };
}

/** query()'s options, on a pack and a chain alike. */
export interface CompleteQueryOptions {
  k?: number;
  /**
   * Retrieval mode on artifacts carrying a lexical segment: 'hybrid'
   * (default — BM25 candidates join the rerank, RRF result order),
   * 'vector' (ignore the lexical index), 'lexical' (BM25 ranking only),
   * 'augmented' (BM25 candidates join the exact rerank but results stay
   * in pure distance order — the mode for workloads scored against
   * exact nearest neighbors, where RRF's reordering reads as loss by
   * definition; measured on the 456k wiki eval it lifts recall@10 from
   * 82.8% to 85.3% while RRF-ordered hybrid scores 45.9% on that
   * metric). Abstention scores identically in every mode.
   */
  retrieval?: 'hybrid' | 'vector' | 'lexical' | 'augmented';
  /**
   * Rank-fusion parameters for this call, merged over the pack's defaults
   * (info().fusion). Hybrid retrieval only.
   */
  fusion?: FusionOptions;
  /**
   * A precomputed query embedding (dim components, the pack's encoder with
   * its query prefix applied by the caller); the text still drives keyword
   * search, phrase pinning and grounding.
   */
  vector?: Float32Array | ArrayLike<number>;
  rerank?: number;
  parallelism?: number;
  gap?: number;
  maxRangeBytes?: number;
}

export interface CompleteSearch {
  info(): {
    identity: string;
    /** Container header formatVersion (2). */
    formatVersion: number;
    /** Manifest profile: 'pikelet-complete-v2'. */
    profile: string;
    /**
     * Human-readable pack name from the identity-verified manifest
     * (compile records it under corpus.provenance.name); null when the
     * builder recorded none.
     */
    name: string | null;
    /**
     * Content license recorded at compile (SPDX id or free text) under
     * corpus.provenance.license; null when the builder recorded none.
     */
    license: string | null;
    records: number;
    /** Rows in the index: equal to records unless a row map groups several rows per record. */
    indexRows: number;
    /** The policy behind a multi-row index (COMPLETE_PROFILE.md 3.9), e.g. sentence windows; null otherwise. */
    rowMap: { kind: string; sentences: number; rows: number } | null;
    dim: number;
    metric: string | number;
    encoder: Record<string, unknown>;
    /**
     * Kind 2: true when the host encoder passed the declaration's verification
     * vectors, false when served unverified (verifyEncoder:false or
     * allowUnverifiedEncoder), null when no host encoder was supplied.
     * Kind 3: whether the inline encoder verified against its own vectors —
     * null while a lazily-opened encoder has not arrived yet (unknown, not
     * unverified; it resolves before the first query completes). While
     * deferred, `encoder` serves the identity-verified manifest declaration
     * with `deferred: true`, replaced by the full declaration on arrival.
     */
    encoderVerified: boolean | null;
    /**
     * The rank-fusion parameters query() applies by default: FUSION_DEFAULTS
     * overridden for the pack's encoder model (ENCODER_FUSION_DEFAULTS).
     */
    fusion: Readonly<Required<FusionOptions>>;
    /**
     * 'per-record-sha256': each hydrated record is verified on its own range
     * read ('per-record-sha256 (unverified by option)' with verifyRecords:
     * false).
     */
    corpusIntegrity: string;
    fileBytes: number;
    residentBytes: number;
    residentVerified: boolean;
    /**
     * True only after a full vectors pass (verifyIndexVectors at open, or
     * verifyVectors() later). Until then, lazily fetched rerank rows are
     * committed via the identity-anchored vectorsSha256 but not verified
     * per read.
     */
    vectorsVerified: boolean;
    /**
     * Present when the artifact carries a lexical index segment (kind 5):
     * queries run hybrid (BM25 candidates join the exact rerank; result
     * order fuses distance and BM25 rankings by reciprocal rank). Null on
     * vector-only artifacts.
     */
    lexical: {
        terms: number;
        docCount: number;
        /** 'segment-sha256' when read eagerly and verified whole; 'unverified-lazy-reads' for lazily opened segments. */
        integrity: 'segment-sha256' | 'unverified-lazy-reads';
        /** True once the whole segment matched its digest: at open when eager, after verifyLexical() when lazy. */
        verified: boolean;
        lazy?: true;
    } | null;
    /**
     * 'engine' once a WASM scan kernel serves the resident scan
     * (auto-staged or injected via options.sketchScanner); 'js' before
     * background staging resolves and forever if it fails or was disabled.
     */
    residentScan: 'engine' | 'js';
    sampleQueries: string[];
    /**
     * The file's parts in file order: 'header' (fixed header, manifest and
     * segment table) followed by each segment of a known kind ('index',
     * 'corpus', 'lexical', 'query-interp', 'evaluation', ...). Absolute
     * byte offsets.
     */
    layout: Array<{ kind: string; offset: number; length: number }>;
  };
  /**
   * Verify the index's lazy vector rows against the identity-anchored
   * vectorsSha256 (streamed where a streaming hash exists). Resolves true
   * on match; throws on mismatch.
   */
  verifyVectors(options?: { chunkBytes?: number }): Promise<true>;
  /**
   * Stream a lazily opened lexical segment against its identity-anchored
   * digest (an eager one was verified at open). Resolves false when the
   * pack has no lexical segment; rejects if the bytes do not match.
   */
  verifyLexical(options?: { chunkBytes?: number }): Promise<boolean>;
  query(text: string, options?: CompleteQueryOptions): Promise<CompleteQueryResult>;
  /** Hydrate one corpus record by id (verified per record on format 2). */
  record(id: number): Promise<Record<string, unknown>>;
  /** The absolute byte range one corpus record's stored bytes occupy in the file. */
  recordRange(id: number): { offset: number; length: number };
  /** The evaluation segment's JSON object, or null when the artifact carries none. */
  evaluation(): Promise<Record<string, unknown> | null>;
  close(): Promise<void>;
}

/** openPikeletFile's options; openPack applies them to every member of a chain. */
export interface OpenPikeletFileOptions {
  /**
   * Required to serve kind-2 (declared external encoder) artifacts. It is
   * run against the declaration's verification vectors at open and the
   * open fails if any disagree beyond the declared tolerance.
   */
  encodeQuery?: (text: string) => Promise<Float32Array | number[]> | Float32Array | number[];
  /** Skip encoder verification (kind 2 host vectors, kind 3 inline vectors). Default true. */
  verifyEncoder?: boolean;
  /** Serve a kind-2 declaration that carries no verification vectors, marked unverified. Default false. */
  allowUnverifiedEncoder?: boolean;
  /** Verify each hydrated record against its digest on format 2. Default true. */
  verifyRecords?: boolean;
  /**
   * Pin the expected manifest identity (sha256 hex). Checked against the
   * header one 64-byte read in — a mismatched artifact is refused before
   * anything else is fetched; the manifest-hash verification then binds
   * the header's claim to the manifest bytes as always.
   */
  expectedIdentity?: string;
  /**
   * Kind-3 artifacts open lazily: the ~25 MiB inline-encoder region is not
   * read at open, and by default starts downloading in the background the
   * moment open resolves (the first query awaits it; the whole segment is
   * digest-verified on arrival, and the header read at open is
   * byte-compared against it before any result is returned).
   * Set false to defer the transfer entirely to the first query. Default
   * true.
   */
  prefetchEncoder?: boolean;
  /**
   * A store for bytes a pack commits to by sha256. At mount: the sketch's
   * resident prefix and the query-interp segment holding the inline
   * encoder, which dominate a cold URL mount. Per query: rerank vector
   * rows (format 2), corpus records, and the digest pages that verify
   * both. Keys are those digests in lowercase hex (a row's digest may be
   * truncated to 16-31 bytes), so entries never go stale. Every hit is
   * hashed and must match its key (a prefix, for a truncated key); a
   * mismatch is treated as a miss and deleted, so the store need not be
   * trusted, and get/put/delete faults never fail a read. Only reads that
   * are verified on their own use it: nothing when verification is off,
   * and never the lazy lexical index. diskBlobCache() (Node) is a ready
   * implementation.
   */
  blobCache?: BlobCache;
  /**
   * Fully verify the index's lazy vector rows at open (one streamed pass
   * against the identity-anchored vectorsSha256). Default false: without
   * it, rows that feed reranking are covered by the whole-segment
   * commitment but not verified per read until verifyVectors() runs —
   * the documented transitional stance (spec section 6).
   */
  verifyIndexVectors?: boolean;
  /**
   * Budget for any single open-path read (manifest, segment table,
   * query-interp, corpus tables, evaluation, digest pages), honored
   * strictly. Default 256 MiB; Infinity defers to the 2 GiB backstop.
   */
  maxReadBytes?: number;
  /** Budget for a single corpus record read. Default 16 MiB. */
  maxRecordBytes?: number;
  /**
   * Lexical segments larger than this open lazily: term table and
   * postings are read on demand and not verified per read until
   * verifyLexical() runs. Smaller ones are read and verified whole at
   * open. Default 8 MiB; Infinity reads every segment whole (up to
   * maxReadBytes).
   */
  lazyLexicalBytes?: number;
  /** Override the kind-3 wasm kernel loader. */
  createEncoder?: () => Promise<unknown> | unknown;
  /**
   * Resident-scan acceleration. Default (undefined): in Node, when the
   * corpus is large enough that the pure-JS sketch scan dominates query
   * time (~16M sketch cells), the engine's SIMD scan kernel is staged in
   * the background and serves queries once ready — the JS scan answers
   * identically until then and permanently if staging fails. Pass false
   * to force the JS scan; a ready scanner object (createSketchScanner's
   * shape — caller-owned, not disposed by close()); or an async factory
   * (sketchArtifact) => scanner, invoked once the sketch is fully
   * resident (the injection point for browser bundles, which cannot load
   * the Node engine entrypoint).
   */
  sketchScanner?: false | { scan: (pooledQuery: unknown, c: number) => unknown }
    | ((sketch: unknown) => unknown | Promise<unknown>);
  rerankParallelism?: number;
  /**
   * Read the records a query will probably show (its top lexical hits and
   * top scan candidates) while the rerank's rows are in flight, so a
   * remote query saves the round trip for the record reads. Default: on
   * when the source declares a `preferredGapBytes` above 0 (the HTTP
   * sources), off otherwise. Results are the same either way.
   */
  prefetchRecords?: boolean;
  rerankGap?: number;
  rerankMaxRangeBytes?: number;
}

export declare function openPikeletFile(
  input: string | CompleteRangeSource,
  options?: OpenPikeletFileOptions
): Promise<CompleteSearch>;

/** A chain's query result: a pack's, plus the owning layer and the head. */
export interface ChainQueryResult extends CompleteQueryResult {
  /** Each result also carries `layer`, the depth of the member that holds it (0 for the base). */
  results: Array<{ id: number; distance: number; layer: number } & Record<string, unknown>>;
  /** The head's identity: with a result's id, the citation of LAYERED_PROFILE.md 5.6. */
  identity: string;
}

/**
 * An updated pack: a base plus the layers `append` wrote, served as one
 * corpus (LAYERED_PROFILE.md 5). Ids are chain-global.
 */
export interface PikeletChain {
  info(): {
    profile: 'pikelet-layer-v1';
    /** The head's identity, which commits to every member. */
    identity: string;
    baseIdentity: string;
    /** The base's name and license: layers add records, not a new name. */
    name: string | null;
    license: string | null;
    /** Members, base included. */
    layers: number;
    searchTiers: number;
    /** Ids addressed, removed records included. */
    records: number;
    liveRecords: number;
    tombstones: number;
    supersessions: number;
    dim: number;
    metric: string;
    /** The base's encoder: a layer inherits it (4.5). */
    encoder: Record<string, unknown> | null;
    encoderVerified: boolean | null;
    fusion: Readonly<Required<FusionOptions>>;
    /** Chain-global BM25 statistics (5.4). */
    lexical: Record<string, unknown>;
    sampleQueries: string[];
    members: Array<{ depth: number; identity: string; records: number } & Record<string, unknown>>;
    corpusIntegrity: string;
    indexRowIntegrity: string;
    lexicalIntegrity: string | null;
  };
  query(text: string, options?: CompleteQueryOptions): Promise<ChainQueryResult>;
  /** A record by chain-global id, with its removal and supersession state (5.6). */
  record(id: number): Promise<Record<string, unknown> & {
    id: number;
    layer: number;
    tombstoned: boolean;
    supersededBy: number | null;
    successors: number[];
    currentSuccessor: number | null;
  }>;
  /** Resolve a citation (identity, id) along the mounted ancestry (5.6). */
  citation(identity: string, id: number): { ok: true; depth: number; id: number } | { ok: false; reason: string };
  /** The base's evaluation segment, tagged as the base's (6.2); null when it carries none. */
  evaluation(): Promise<(Record<string, unknown> & { evaluationScope: 'base'; evaluationIdentity: string }) | null>;
  verifyLexical(options?: { chunkBytes?: number }): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * Open a pack by one location, whether it is a compiled pack or the newest
 * layer of an updated one: a file path, an http(s) URL, a range source, or a
 * chain's members base-first. A layer is followed to its base through its
 * parent locators (LAYERED_PROFILE.md 5.1.1). Tell the two apart by
 * info().profile.
 */
export declare function openPack(
  location: string | CompleteRangeSource | Array<string | CompleteRangeSource>,
  options?: OpenPikeletFileOptions & {
    /** Deepest chain accepted (layers above the base). Default 16. */
    maxDepth?: number;
    /** Where each member lives, by identity: tried before a layer's own locator (5.1.1). */
    lineage?: Map<string, string>;
    /** The transport for URL members and for parents found over HTTP. */
    fetch?: (input: string, init?: {
      method?: string;
      headers?: Record<string, string>;
      redirect?: 'follow' | 'manual' | 'error';
      signal?: unknown;
    }) => Promise<any>;
    /** The source factory for URL members and parents found over HTTP. */
    httpRangeSource?: (url: string, options?: Record<string, unknown>) => CompleteRangeSource & { init?(): Promise<unknown> };
  }
): Promise<CompleteSearch | PikeletChain>;

/** Header formatVersion -> manifest profile accepted by this reader. */
export declare const SUPPORTED_PROFILES: Readonly<Record<number, string>>;

/** Rank-fusion parameters shared by the reader, the chain reader and the BEIR ladder. */
export interface FusionOptions {
  /** Reciprocal-rank-fusion constant (default 60). */
  rrfK?: number;
  /** Weight of the lexical (BM25) rank term relative to the vector term (default 0.5). */
  lexicalWeight?: number;
  /**
   * Relative distance margin (top-2 minus top-1, over top-1) at or above which
   * the vector top-1 keeps rank 1 (default 0.05; 0 disables the guard).
   */
  guardMargin?: number;
}
export declare const FUSION_DEFAULTS: Readonly<Required<FusionOptions>>;
/**
 * Per-encoder overrides of FUSION_DEFAULTS, keyed by the declared encoder
 * model (BAAI/bge-small-en-v1.5: lexicalWeight 0.25).
 */
export declare const ENCODER_FUSION_DEFAULTS: Readonly<Record<string, Readonly<FusionOptions>>>;
/** The fusion defaults for a pack whose encoder declares this model. */
export declare function fusionDefaultsFor(model: string | null | undefined): Readonly<Required<FusionOptions>>;
/**
 * Fuse the exact-reranked vector order (every lexical candidate included) with the BM25 order.
 * Returns the same hit objects, reordered.
 */
export declare function fuseCandidates<T extends { id: number; distance: number }>(
  vectorOrder: T[],
  lexicalIds: number[],
  options?: FusionOptions,
): T[];
export declare const CORPUS_LAYOUT_V2: 'records-v2';
/**
 * Check a host encoder against a kind-2 declaration's verification vectors
 * (contract 4.4 mode 2) without opening an artifact. Throws on dimension
 * or tolerance disagreement; resolves with the number of vectors checked.
 */
export declare function verifyHostEncoder(
  declaration: Record<string, unknown>,
  encodeQuery: (text: string) => Promise<Float32Array | number[]> | Float32Array | number[],
  dim: number
): Promise<{ checked: number }>;

/** Kernel layout compiled into the kind-3 encoder (mirrors encoder.cpp). */
export declare const KERNEL_LAYOUT: Record<'V' | 'P' | 'T' | 'D' | 'F' | 'L' | 'B' | 'H', number>;
/** Largest layer count (layout L) the kind-3 kernel runs; L may be 1 to this. */
export declare const KERNEL_MAX_LAYERS: number;
export declare function expectedBlobBytes(layout?: Record<string, number>): number;
export declare function parseInlineTransformerEncoder(encoderBytes: Uint8Array): {
  declaration: Record<string, unknown>;
  vocabText: string;
  blob: Uint8Array;
};
export declare function createInlineTransformerEmbedder(input: {
  declaration: Record<string, unknown>;
  vocabText: string;
  blob: Uint8Array;
  createEncoder: () => Promise<unknown> | unknown;
  verify?: boolean;
}): Promise<{
  declaration: Record<string, unknown>;
  dim: number;
  maxSeq: number;
  embed(text: string): Promise<{ vector: Float32Array; text: string; windows: number }>;
  /** Token count and kernel windows a text needs, without running the encoder. */
  measure(text: string): { tokens: number; windows: number };
  dispose(): void;
}>;
/**
 * Assert an expected verification-vector embedding is exactly dim finite
 * numbers; throws otherwise. Malformed expectations would otherwise make
 * every comparison NaN and "pass".
 */
export declare function validateExpectedEmbedding(values: unknown, dim: number, label: string): void;
/** Validate (or default to 1e-3) a verification vector's tolerance. */
export declare function validateTestVectorTolerance(tolerance: unknown, label: string): number;
export declare const INLINE_TEST_VECTOR_TEXTS: string[];
export declare function buildInlineTestVectors(embedder: unknown, texts?: string[]): Promise<Array<{
  text: string; windows: number; embedding: number[]; tolerance: number;
}>>;
export declare function verifyInlineTestVectors(embedder: unknown): Promise<{ checked: number }>;
/** Most verification vectors a declaration may carry (kind 2 and kind 3). */
export declare const MAX_TEST_VECTORS: number;
/** Most kernel windows one kind-3 verification vector may span. */
export declare const MAX_TEST_VECTOR_WINDOWS: number;
/** Most tokens all of a kind-3 declaration's verification vectors may total. */
export declare const MAX_TEST_VECTOR_TOKENS: number;
/** Most characters all of a kind-2 declaration's verification vectors may total. */
export declare const MAX_HOST_TEST_VECTOR_CHARS: number;
