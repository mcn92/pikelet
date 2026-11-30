// Types for src/artifact/pikelet-artifact.js, the engine-free CJS module
// holding the sketch artifact reader, builders, and snapshot parser. It is
// internal (no package export subpath); unlike the entrypoints, it provides
// these as named exports.

import type {
  NodeFileRangeSourceConstructor,
  PikeletSketchArtifact,
  PikeletSketchArtifactConstructor,
  SketchArtifactBuildManifest,
  SketchArtifactBuildOptions,
  SketchScanner,
  SketchScannerOptions,
} from '../pikelet.js';

/** A parsed uint8 engine snapshot, as returned by {@link parseUint8Snapshot}. */
export interface Uint8SnapshotGraph {
  readonly kind: 'u8';
  readonly version: number;
  readonly dim: number;
  readonly count: number;
  readonly entryPoint: number;
  readonly maxLevel: number;
  readonly M: number;
  readonly M0: number;
  /** 0 = l2, 1 = cosine. */
  readonly metric: number;
  readonly efConstruction: number;
  readonly scales: Float32Array;
  readonly offsets: Float32Array;
  readonly qdata: Uint8Array;
  readonly levels: Uint16Array;
  readonly base: Uint32Array[];
  readonly upper: Uint32Array[][];
}

/**
 * Any index-like source of quantized rows: a {@link Uint8SnapshotGraph} or a
 * live quantized index exposing the same row fields.
 */
export interface SketchRowSource {
  readonly dim: number;
  readonly count: number;
  /** 0 = l2, 1 = cosine. */
  readonly metric: number;
  readonly qdata: Uint8Array;
  readonly scales: Float32Array;
  readonly offsets: Float32Array;
}

export declare const PikeletSketchArtifact: PikeletSketchArtifactConstructor;
export declare const NodeFileRangeSource: NodeFileRangeSourceConstructor;

/**
 * Raw scanner factory. The entrypoints curry the engine loader; here it must
 * be passed explicitly as the runtime's engine-module loader.
 */
export declare function createSketchScanner(
  loadEngine: () => Promise<unknown>,
  artifact: PikeletSketchArtifact,
  options?: SketchScannerOptions
): Promise<SketchScanner>;

export declare function buildSketchArtifact(
  snapshot: Uint8Array | ArrayBufferLike,
  outPath: string,
  opts?: SketchArtifactBuildOptions
): SketchArtifactBuildManifest;

export declare function buildSketchArtifactFile(
  snapshotPath: string,
  outPath: string,
  opts?: SketchArtifactBuildOptions
): SketchArtifactBuildManifest;

/** Write a sketch artifact directly from quantized rows. */
export declare function exportSketchArtifact(
  index: SketchRowSource,
  outPath: string,
  options?: SketchArtifactBuildOptions
): SketchArtifactBuildManifest;

/**
 * Ceiling on the header's recommendedRerank that readers use as their default
 * rerank depth. Producers should not declare more: a reader will not honor it
 * unless the caller passes an explicit rerank.
 */
export declare const MAX_RECOMMENDED_RERANK: number;

/** Parse and validate an untrusted uint8 engine snapshot (fails closed). */
export declare function parseUint8Snapshot(bytes: Uint8Array | ArrayBufferLike): Uint8SnapshotGraph;
