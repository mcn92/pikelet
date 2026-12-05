// Type-conformance checks for the shipped .d.ts files. Compiled by
// `npm run test:types` (tsc --noEmit); nothing here runs. Each block asserts
// that the declarations match the documented runtime surface — including
// what must NOT type-check, via @ts-expect-error.

import Pikelet, { PikeletError, PIKELET_ERROR_CODES } from 'pikelet-wasm/hnsw';
import WebPikelet from 'pikelet-wasm/hnsw/web';
// The internal artifact module (no package export subpath), by path.
import {
  PikeletSketchArtifact as SketchArtifactCtor,
  NodeFileRangeSource,
  buildSketchArtifactFile,
  exportSketchArtifact,
  parseUint8Snapshot,
  createSketchScanner,
} from '../../packages/pikelet-wasm/src/artifact/pikelet-artifact.js';
import type {
  PikeletIndex,
  PikeletSketchArtifact,
  SearchResult,
  SketchArtifactSearchResult,
  SketchStageEvent,
  SketchTier,
} from 'pikelet-wasm/hnsw';

import { fuseCandidates, FUSION_DEFAULTS, openPack } from 'pikelet-wasm/complete';
import type { FusionOptions, CompleteQueryResult, CompleteSearch, PikeletChain } from 'pikelet-wasm/complete';

// The entrypoints provide PikeletError / PIKELET_ERROR_CODES as named runtime
// exports, but NOT the artifact classes — those are properties of the API
// object. Importing the name only yields a type; using it as a value must not
// compile.
import { PikeletSketchArtifact as NotAValue } from 'pikelet-wasm/hnsw';

function fusionSurface(): void {
  // fuseCandidates is generic over the hit type: it returns the caller's own
  // objects, so extra fields survive the reorder.
  const pool = [{ id: 1, distance: 0.2, title: 'a' }, { id: 2, distance: 0.3, title: 'b' }];
  const fused = fuseCandidates(pool, [2], { rrfK: 60, lexicalWeight: 0.5, guardMargin: 0.05 });
  fused[0]?.title.toUpperCase();
  const opts: FusionOptions = { guardMargin: FUSION_DEFAULTS.guardMargin };
  fuseCandidates(pool, [], opts);
  // @ts-expect-error hits need an id and a distance
  fuseCandidates([{ id: 1 }], []);
  // @ts-expect-error lexical ids are numbers
  fuseCandidates(pool, ['2']);
  // @ts-expect-error the defaults are read-only
  FUSION_DEFAULTS.rrfK = 10;
}

async function nodeSurface(): Promise<void> {
  const index: PikeletIndex = await Pikelet.create({ dim: 8, metric: 'l2', maxElements: 100 });
  const hits: SearchResult[] = index.search(new Float32Array(8), 3, { efSearch: 50 });
  hits[0]?.distance.toFixed(3);
  index.dispose();

  // Staged sketch open with residency callbacks.
  const artifact: PikeletSketchArtifact = await Pikelet.openSketchArtifactFile('x.pikelet-sketch', {
    staged: true,
    onStage: (event: SketchStageEvent) => {
      const tier: SketchTier = event.tier;
      void tier;
      event.residentBytes.toFixed(0);
    },
  });
  const tier: SketchTier = artifact.tier;
  void tier;
  artifact.microDims.toFixed(0);
  artifact.microBits.toFixed(0);
  const settled: PikeletSketchArtifact = await artifact.fullyResident;
  void settled;

  const micro = await Pikelet.createSketchScanner(artifact, { tier: 'micro', maxRerank: 512 });
  micro.sketchDims.toFixed(0);
  const microTier: SketchTier = micro.tier;
  void microTier;

  const result: SketchArtifactSearchResult = await artifact.search(new Float32Array(artifact.dim), 5, {
    rerank: 200,
    microBoost: 4,
    microScanner: micro,
  });
  const servedBy: SketchTier = result.tier;
  void servedBy;
  result.rerank.toFixed(0);
  micro.dispose();
  await artifact.close();

  // Build options carry the micro-tier geometry; the manifest reports it.
  const manifest = Pikelet.buildSketchArtifactFile('snap.pnck', 'out.pikelet-sketch', {
    sketchDims: 192,
    sketchBits: 4,
    microDims: 48,
    microBits: 4,
  });
  if (manifest.micro) manifest.micro.stage1Bytes.toFixed(0);

  // @ts-expect-error search results always carry a tier field
  const missingTier: SketchArtifactSearchResult = { results: [], rerank: 0 };
  void missingTier;
}

async function webSurface(): Promise<void> {
  const artifact = await WebPikelet.SketchArtifact.open({
    async read(offset: number, length: number): Promise<Uint8Array> {
      void offset;
      return new Uint8Array(length);
    },
  });
  const searched = await artifact.search(new Float32Array(artifact.dim), 5);
  searched.results[0]?.distance.toFixed(3);
  await artifact.close();

  // @ts-expect-error the .pikelet-range reader was retired in 0.16
  WebPikelet.RangeArtifact;
  // @ts-expect-error and so were the Node range builders
  Pikelet.buildRangeArtifactFile;

  // @ts-expect-error the web surface has no Node file helpers
  WebPikelet.loadSnapshotFile;
}

async function artifactModule(): Promise<void> {
  const source = new NodeFileRangeSource('index.pikelet-sketch');
  const artifact = await SketchArtifactCtor.open(source);
  await artifact.close();

  const parsed = parseUint8Snapshot(new Uint8Array(0));
  parsed.scales.length.toFixed(0);
  const manifest = exportSketchArtifact(parsed, 'out.pikelet-sketch', { microDims: 24 });
  manifest.sizeBytes.toFixed(0);
  buildSketchArtifactFile('snap.pnck', 'out.pikelet-sketch');

  const sketch = await SketchArtifactCtor.openFile('out.pikelet-sketch');
  const scanner = await createSketchScanner(async () => ({}), sketch, { tier: 'full' });
  scanner.scan(new Float32Array(sketch.sketchDims), 100);
  scanner.dispose();
  await sketch.close();
}

// A query result carries grounding unless the query has no gradable word.
function completeQueryResult(out: CompleteQueryResult): string[] {
  const missing: string[] = out.grounding?.uncovered ?? [];
  const recordId: number | null | undefined = out.grounding?.recordId;
  void recordId;
  // @ts-expect-error grounding is optional: absent when no word is gradable
  const required: string[] = out.grounding.uncovered;
  void required;
  return missing;
}
void completeQueryResult;

void nodeSurface;
void webSurface;
void artifactModule;
// @ts-expect-error PikeletSketchArtifact is a type, not a value, on the entrypoints
void NotAValue;
void PikeletError;
void PIKELET_ERROR_CODES;

async function openPackSurface(): Promise<void> {
  // One call for a pack or the head of an updated pack; the common surface
  // needs no narrowing, and info().profile tells the two apart.
  const pack = await openPack('docs.pikelet', { expectedIdentity: 'a'.repeat(64), sketchScanner: false });
  const out = await pack.query('how do I verify a pack', { k: 5, retrieval: 'hybrid', vector: new Float32Array(384) });
  out.results[0]?.distance.toFixed(3);
  await pack.record(0);
  await pack.evaluation();
  await pack.verifyLexical();
  const info = pack.info();
  if (info.profile === 'pikelet-layer-v1') {
    const chain = pack as PikeletChain;
    const hits = await chain.query('q');
    hits.identity.toUpperCase();
    hits.results[0]?.layer.toFixed(0);
    const r = await chain.record(3);
    if (r.tombstoned && r.currentSuccessor !== null) r.currentSuccessor.toFixed(0);
    const c = chain.citation(hits.identity, 3);
    if (c.ok) c.depth.toFixed(0);
  } else {
    (pack as CompleteSearch).recordRange(0).offset.toFixed(0);
  }
  await openPack(['base.pikelet', 'layer.pikelet'], { maxDepth: 4, lineage: new Map([['a'.repeat(64), 'base.pikelet']]) });
  // @ts-expect-error query takes text first, never a vector
  await pack.query(new Float32Array(384), 5);
  await pack.close();
}
void openPackSurface;
