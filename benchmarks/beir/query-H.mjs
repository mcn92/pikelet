#!/usr/bin/env node
// Configuration H — Arctic-XS encoder / affine-u8 sketch artifact + BM25,
// as the reader serves it by default (hybrid). Parallel to E (MiniLM +
// hybrid): packs are served hybrid, so an encoder decision made on G vs. D
// alone, without checking that a win survives fusion with BM25, would not be
// validated against what runs.
//
// Usage: node benchmarks/beir/query-H.mjs <dataset>
// Requires: work/<dataset>/vectors-{corpus,queries}-arctic.f32 (encode-pikelet-arctic.mjs, WITH prefix)
//           work/<dataset>/records.jsonl (convert.mjs)
// Writes: work/<dataset>/run-H.json and pack-H.pikelet

import { runHybrid } from './hybrid-run.mjs';

const dataset = process.argv[2];
if (!dataset) {
  console.error('usage: node benchmarks/beir/query-H.mjs <dataset>');
  process.exit(1);
}

await runHybrid({
  dataset,
  label: 'H',
  vectors: 'arctic',
  model: 'Snowflake/snowflake-arctic-embed-xs',
  encodeWith: 'encode-pikelet-arctic.mjs',
  description: 'Arctic-XS encoder / affine-u8 sketch artifact + BM25 (hybrid, production retrieval)',
});
