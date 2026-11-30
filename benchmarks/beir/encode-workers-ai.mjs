#!/usr/bin/env node
// Encode a BEIR dataset's corpus + test queries with BGE-small-en-v1.5
// through the CLI's own inline-transformer kernel and the pinned u8 blob
// (PINNED_ENCODERS in packages/pikelet/src/complete-build.mjs): config I on
// the ladder, next to the inline MiniLM (B-F) and Arctic-XS (G-H) rows.
//
// The file and output names keep "workers-ai" because this config began as
// the scaffold's workers-ai mode, which embedded passages locally with this
// blob and queries with Cloudflare's hosted copy of the same model. That mode
// is gone; the vectors here are the kernel's for both halves, and existing
// runs (--vectors workersai) stay comparable. Before 0.12.0 this script
// encoded with transformers.js's ONNX export; kernel passage vectors scored
// against live Workers AI query vectors gave SciFact nDCG@10 0.6991, against
// 0.6992 before (0.12.0 CHANGELOG).
//
// BGE v1.5 retrieval depends on an asymmetric query-side instruction prefix
// and raw passages, so queries get the registry's queryPrefix and passages
// none. --no-prefix ablates it, the same way ablate-query-prefix.mjs does
// for Arctic-XS.
//
// Usage: node benchmarks/beir/encode-workers-ai.mjs <dataset> [--no-prefix]
// Reads:  work/<dataset>/records.jsonl, cache/<dataset>/queries.jsonl,
//         cache/<dataset>/qrels/test.tsv
// Writes: work/<dataset>/vectors-corpus-workersai.f32
//         work/<dataset>/vectors-queries-workersai[-noprefix].f32 (+ .ids.json)
//         work/<dataset>/encode-workers-ai[-noprefix].json

import { readFileSync, writeFileSync, existsSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import os from 'node:os';
import { PINNED_ENCODERS, resolvePinnedEncoderWeights } from '../../packages/pikelet/src/complete-build.mjs';
import { embedChunksWithInlineTransformer } from '../../packages/pikelet/src/embed.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const dataset = args[0];
const noPrefix = args.includes('--no-prefix');
if (!dataset || dataset.startsWith('--')) {
  console.error('usage: node benchmarks/beir/encode-workers-ai.mjs <dataset> [--no-prefix]');
  process.exit(1);
}

const BUILD_MODEL = 'BAAI/bge-small-en-v1.5';
const model = PINNED_ENCODERS[BUILD_MODEL];
if (!model) {
  console.error(`PINNED_ENCODERS has no ${BUILD_MODEL}; the CLI's registry changed — update this script.`);
  process.exit(1);
}
const DIM = model.dims;
const VOCAB = path.join(__dirname, '..', '..', 'packages', 'pikelet', 'src', 'inline-encoder', 'vocab.txt');

const workDir = path.join(__dirname, 'work', dataset);
const cacheDir = path.join(__dirname, 'cache', dataset);
for (const p of [path.join(workDir, 'records.jsonl'), path.join(cacheDir, 'queries.jsonl'), path.join(cacheDir, 'qrels', 'test.tsv')]) {
  if (!existsSync(p)) {
    console.error(`missing ${p} — run download.py and convert.mjs for ${dataset} first`);
    process.exit(1);
  }
}

async function readJsonl(filePath) {
  const rows = [];
  const rl = createInterface({ input: createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    const t = line.trim();
    if (t) rows.push(JSON.parse(t));
  }
  return rows;
}

function testQueryIds() {
  const text = readFileSync(path.join(cacheDir, 'qrels', 'test.tsv'), 'utf8');
  const ids = new Set();
  for (const line of text.split('\n').slice(1)) {
    const [qid] = line.split('\t');
    if (qid) ids.add(qid);
  }
  return ids;
}

const records = await readJsonl(path.join(workDir, 'records.jsonl')); // pikeletRow order
const queries = await readJsonl(path.join(cacheDir, 'queries.jsonl'));
const testIds = testQueryIds();
const testQueries = queries.filter((q) => testIds.has(q._id));

// embed.mjs pools/normalizes from the embedding config: mean + normalize.
// The prefixes are applied below, so the declaration's own prefixPolicy
// stays empty.
const POOLING = 'mean';
const NORMALIZE = true;
const weightsPath = await resolvePinnedEncoderWeights(BUILD_MODEL, (line) => console.error(line));
const embedConfig = {
  embedding: {
    mode: 'inline-transformer',
    dims: DIM,
    pooling: POOLING,
    normalize: NORMALIZE,
    prefixPolicy: { passage: '', query: '' },
  },
  runtime: {
    inlineEncoder: { model: model.model, license: model.license, maxTokens: model.maxTokens, layout: model.layout, vocabPath: VOCAB, weightsPath },
  },
};

async function embedTexts(texts, label) {
  const t0 = performance.now();
  const vectors = await embedChunksWithInlineTransformer(texts.map((text) => ({ text })), embedConfig, (line) => console.error(`${label}: ${line}`), workDir);
  if (vectors.length !== texts.length) {
    throw new Error(`${label}: expected ${texts.length} vectors, got ${vectors.length}`);
  }
  const flat = new Float32Array(texts.length * DIM);
  for (let i = 0; i < vectors.length; i++) {
    if (vectors[i].length !== DIM) throw new Error(`${label}: vector ${i} has ${vectors[i].length} dims, expected ${DIM}`);
    flat.set(vectors[i], i * DIM);
  }
  return { flat, ms: performance.now() - t0 };
}

// Passages raw, queries prefixed — the asymmetry is the contract.
const passagePrefix = '';
const queryPrefix = noPrefix ? '' : model.queryPrefix;

console.error(`encoding ${records.length} corpus records (passage prefix ${passagePrefix ? 'ENABLED' : 'none'})...`);
const corpus = await embedTexts(records.map((r) => `${passagePrefix}${r.text}`), 'corpus');

console.error(`encoding ${testQueries.length} test queries (query prefix ${noPrefix ? 'DISABLED (ablation)' : 'ENABLED'})...`);
const q = await embedTexts(testQueries.map((t) => `${queryPrefix}${t.text}`), 'queries');

const suffix = noPrefix ? '-noprefix' : '';
writeFileSync(path.join(workDir, 'vectors-corpus-workersai.f32'), Buffer.from(corpus.flat.buffer, corpus.flat.byteOffset, corpus.flat.byteLength));
writeFileSync(path.join(workDir, `vectors-queries-workersai${suffix}.f32`), Buffer.from(q.flat.buffer, q.flat.byteOffset, q.flat.byteLength));
writeFileSync(path.join(workDir, `vectors-queries-workersai${suffix}.ids.json`), JSON.stringify({ ids: testQueries.map((t) => t._id), dim: DIM, count: testQueries.length }));
writeFileSync(path.join(workDir, `encode-workers-ai${suffix}.json`), JSON.stringify({
  dataset,
  mode: 'inline-transformer',
  build_model: BUILD_MODEL,
  hf_model: model.model,
  hf_revision: model.hfRevision,
  build_weights: model.weights.file, // what encoded these vectors (u8 kernel)
  build_weights_sha256: model.weights.sha256,
  pooling: POOLING,
  normalize: NORMALIZE,
  passage_prefix: passagePrefix,
  query_prefix: queryPrefix,
  corpus_count: records.length,
  corpus_encode_ms: corpus.ms,
  query_count: testQueries.length,
  query_encode_ms: q.ms,
  cores: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
  node: process.version,
  platform: process.platform,
}, null, 2));

console.log(`${dataset} workers-ai${suffix}: corpus ${records.length} in ${(corpus.ms / 1000).toFixed(1)}s `
  + `(${(records.length / (corpus.ms / 1000)).toFixed(1)}/s), queries ${testQueries.length} in ${(q.ms / 1000).toFixed(1)}s`);
