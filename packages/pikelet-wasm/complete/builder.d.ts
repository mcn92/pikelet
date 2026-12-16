/**
 * pikelet-wasm/complete/builder — Node-only assembly of complete .pikelet
 * artifacts (spec/COMPLETE_PROFILE.md). The wire-format constants here are
 * the same objects the reader uses (complete/format.mjs).
 */

import type { SketchArtifactBuildManifest, SketchArtifactBuildOptions } from '../src/pikelet.js';
import type { SketchRowSource } from '../src/artifact/pikelet-artifact.js';

/** Build a sketch index (spec/SKETCH_PROFILE.md) from uint8 engine snapshot bytes. */
export declare function buildSketchArtifactBytes(
  snapshot: Uint8Array | ArrayBufferLike,
  options?: SketchArtifactBuildOptions
): { bytes: Uint8Array; manifest: SketchArtifactBuildManifest };
/** Build a sketch index from quantized rows; with outPath null, returns its bytes. */
export declare function exportSketchArtifact(
  index: SketchRowSource,
  outPath: string | null,
  options?: SketchArtifactBuildOptions
): SketchArtifactBuildManifest | { bytes: Uint8Array; manifest: SketchArtifactBuildManifest };
/** Ceiling on a sketch header's recommendedRerank (readers' default rerank depth). */
export declare const MAX_RECOMMENDED_RERANK: number;
/**
 * Quantize float vectors to per-row u8 (scale, offset) rows exactly as the
 * engine's insert path does (cosine rows normalized first), for
 * exportSketchArtifact. Throws on a vector of the wrong length, a
 * non-finite component, or (cosine) a zero norm.
 */
export declare function quantizeRows(
  vectors: ArrayLike<ArrayLike<number>>,
  options: { dim: number; metric: 'cosine' | 'l2' }
): { dim: number; count: number; metric: 0 | 1; qdata: Uint8Array; scales: Float32Array; offsets: Float32Array };
/** The sketch reader, for searching an index built in memory. */
export { PikeletSketchArtifact } from '../src/artifact/pikelet-artifact.js';

export declare const MAGIC: number;
export declare const HEADER_BYTES: number;
export declare const TABLE_ENTRY_BYTES: number;
export declare const KINDS: Record<string, number>;
export declare const KIND_NAMES: Record<number, string>;

export declare function sha256(bytes: Uint8Array | Buffer): Buffer;
export declare function canonicalJson(value: unknown): string;
export declare const align16: (n: number) => number;

/** Manifest profile strings and the header formatVersion each one implies. */
export declare const PROFILE_V2: 'pikelet-complete-v2';
export declare const FORMAT_VERSIONS: Record<string, number>;
/** Corpus layout name for format 2 (per-record digests behind a page table). */
export declare const CORPUS_LAYOUT_V2: 'records-v2';
export declare const DEFAULT_CORPUS_PAGE_RECORDS: number;

/**
 * The query-interp segment: header, encoder region, then the reserved
 * calibration region (readers ignore it; omit it to write the default).
 */
export declare function buildQueryInterpSegment(kind: number, encoderBytes: Buffer | Uint8Array, calibrationBytes?: Buffer | Uint8Array): Buffer;
/**
 * Corpus layout v2 (format 2): count, pageRecords, offsets, a page table of
 * SHA-256s over runs of record digests, one SHA-256 per record, then the
 * records. Spread the returned `corpus` block into manifest.corpus.
 */
export declare function buildCorpusSegment(records: Array<Buffer | Uint8Array>, options?: { pageRecords?: number }): {
  bytes: Buffer;
  corpus: {
    records: number;
    layout: 'records-v2';
    pageRecords: number;
    pages: number;
    recordDigest: 'sha256';
    pageTableSha256: string;
  };
};
export declare function buildInlineTransformerEncoderSegment(input: {
  declaration: Record<string, unknown>;
  vocabBytes: Buffer | Uint8Array;
  weightBytes: Buffer | Uint8Array;
}): Buffer;
/**
 * Writes the container (header format version 2). manifestFields.profile is
 * PROFILE_V2 with a buildCorpusSegment() corpus, or a layer profile;
 * mismatches throw. Segments with a kind this
 * spec does not name must carry an explicit kindNumber (readers skip them).
 */
export declare function assemblePikeletFile(
  manifestFields: Record<string, unknown> & { profile: string; corpus: { records: number } & Record<string, unknown> },
  segments: Array<{ kind: string; bytes: Buffer | Uint8Array; kindNumber?: number }>,
  outPath: string
): { outPath: string; fileBytes: number; formatVersion: number; identity: string; manifest: Record<string, unknown> };

/** Measured recall-vs-rerank operating point (SKETCH_PROFILE.md section 5). */
export declare function measureRecommendedRerank(input: {
  /** The sketch artifact module (default: this package's own). */
  artifactModule?: unknown;
  sketchBytes: Uint8Array | ArrayBufferLike;
  queryVectors?: Float32Array[] | null;
  snapshotBytes?: Uint8Array | ArrayBufferLike | null;
  /** Quantized rows to dequantize into self-queries, when there are no float vectors or snapshot. */
  rows?: { dim: number; count: number; qdata: Uint8Array; scales: Float32Array; offsets: Float32Array } | null;
  k?: number;
  targetRecall?: number;
  maxQueries?: number;
  sweep?: number[] | null;
}): Promise<{
  recommendedRerank: number;
  recall: number;
  /** False when no rung up to rerankCeiling reached targetRecall; recommendedRerank is then the ceiling. */
  targetReached: boolean;
  /** min(row count, MAX_RECOMMENDED_RERANK): the deepest rerank the sweep measures. */
  rerankCeiling: number;
  k: number;
  targetRecall: number;
  queries: number;
  querySource: string;
  curve: Array<{ rerank: number; recall: number }>;
}>;

/** Kind-3 kernel via the web glue with an explicit wasm binary (jiti-safe). */
export declare function loadInlineEncoderKernel(): Promise<() => unknown>;

// The kind-3 encoder's internals, for the pikelet CLI. Internal: not part
// of the supported API (API.md).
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
