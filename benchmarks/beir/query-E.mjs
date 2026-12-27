#!/usr/bin/env node
// Configuration E — Pikelet encoder / affine-u8 sketch artifact + BM25, as
// the reader serves it by default (hybrid).
//
// A-D measure vector search alone; this measures what a query to a real
// .pikelet returns. hybrid-run.mjs builds the pack and ranks through its
// query(), so nothing about retrieval is restated here.
//
// Usage: node benchmarks/beir/query-E.mjs <dataset> [--fusion <json>] [--label <suffix>] [--vectors <name>] [--js-scan]
//   --fusion '{"lexicalWeight":1,"guardMargin":0}' overrides the encoder's
//     fusion defaults for an ablation
//   --label <suffix> writes run-E-<suffix>.json, which score.py scores as
//     configuration E-<suffix> beside the default E
//   --vectors <name> selects the encoder's vectors (default "pikelet", the
//     inline MiniLM); "workersai" scores what encode-workers-ai.mjs wrote. It
//     composes with --label: run-E-workersai-<label>.json
//   --js-scan keeps the reader on its JS sketch scan (same ranking, slower)
// Requires: work/<dataset>/vectors-{corpus,queries}-<name>.f32 (encode-pikelet.mjs)
//           work/<dataset>/records.jsonl (convert.mjs)
// Writes: work/<dataset>/run-E.json and pack-E.pikelet

import { runHybrid } from './hybrid-run.mjs';

const dataset = process.argv[2];
if (!dataset) {
  console.error('usage: node benchmarks/beir/query-E.mjs <dataset> [--fusion <json>] [--label <suffix>] [--vectors <name>] [--js-scan]');
  process.exit(1);
}
const argAfter = (flag) => { const i = process.argv.indexOf(flag); return i === -1 ? null : process.argv[i + 1]; };
const fusion = argAfter('--fusion') ? JSON.parse(argAfter('--fusion')) : null;
const vectors = argAfter('--vectors') || 'pikelet';
if (!/^[a-z0-9-]+$/.test(vectors)) {
  console.error('--vectors must be a lowercase slug, e.g. pikelet or workersai');
  process.exit(1);
}
const suffix = argAfter('--label');

await runHybrid({
  dataset,
  label: ['E', vectors === 'pikelet' ? null : vectors, suffix].filter(Boolean).join('-'),
  vectors,
  // The model the pack declares, from which the reader picks its fusion
  // defaults: BGE-small for "workersai" and the bgek-* sets, else MiniLM.
  model: vectors === 'workersai' || vectors.startsWith('bgek')
    ? 'BAAI/bge-small-en-v1.5'
    : 'sentence-transformers/all-MiniLM-L6-v2',
  encodeWith: vectors === 'workersai' ? 'encode-workers-ai.mjs' : 'encode-pikelet.mjs',
  description: fusion
    ? `Pikelet encoder / affine-u8 sketch artifact + BM25 (hybrid, fusion override ${JSON.stringify(fusion)})`
    : 'Pikelet encoder / affine-u8 sketch artifact + BM25 (hybrid, production default)',
  fusion,
  jsScan: process.argv.includes('--js-scan'),
});
