// The hybrid configurations (E, H): build a real .pikelet from a dataset's
// cached vectors and texts, open it with the shipped reader, and rank every
// test query through its query(). Keyword candidates, fusion and phrase
// pinning are therefore the reader's own code, so a change to retrieval
// changes the benchmark with it.
//
// The pack is what `pikelet compile` writes except for its query encoder: it
// declares a host encoder (kind 2) and each query passes its cached vector,
// because the vectors are encoded once by the encode-*.mjs scripts.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openPikeletFile } from 'pikelet-wasm/complete';
import {
  assemblePikeletFile, buildCorpusSegment, buildLexicalSegment, buildQueryInterpSegment,
  exportSketchArtifact, quantizeRows, PROFILE_V2,
} from 'pikelet-wasm/complete/builder';
import { provenance } from './provenance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const K = 100;

// Split on \n only: readline also breaks on U+2028 and U+2029, which JSON
// strings may hold unescaped (FiQA's do).
const readJsonl = (file) => readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

function loadVectors(vecPath, idsPath) {
  const { ids, dim } = JSON.parse(readFileSync(idsPath, 'utf8'));
  const buf = readFileSync(vecPath);
  const flat = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  if (flat.length !== ids.length * dim) throw new Error(`${vecPath}: ${flat.length} floats for ${ids.length} ids of dim ${dim}`);
  return { ids, dim, count: ids.length, row: (i) => flat.subarray(i * dim, (i + 1) * dim) };
}

/**
 * @param {object} args
 * @param {string} args.dataset
 * @param {string} args.label      configuration name; names the run file
 * @param {string} args.vectors    vectors-{corpus,queries}-<vectors>.f32
 * @param {string} args.model      the encoder the pack declares, which picks
 *   the reader's fusion defaults
 * @param {string} args.encodeWith the script that writes those vectors
 * @param {string} args.description
 * @param {object|null} [args.fusion]  query({ fusion }) override
 * @param {boolean} [args.jsScan]  keep the reader on its JS sketch scan
 */
export async function runHybrid({ dataset, label, vectors, model, encodeWith, description, fusion = null, jsScan = false }) {
  const workDir = path.join(HERE, 'work', dataset);
  const cacheDir = path.join(HERE, 'cache', dataset);
  const config = JSON.parse(readFileSync(path.join(HERE, 'config.json'), 'utf8'));
  const files = {
    corpusVec: path.join(workDir, `vectors-corpus-${vectors}.f32`),
    corpusIds: path.join(workDir, 'vectors-corpus-float32.ids.json'), // shared row order
    queryVec: path.join(workDir, `vectors-queries-${vectors}.f32`),
    queryIds: path.join(workDir, `vectors-queries-${vectors}.ids.json`),
    records: path.join(workDir, 'records.jsonl'),
    queries: path.join(cacheDir, 'queries.jsonl'),
    qrels: path.join(cacheDir, 'qrels', 'test.tsv'),
  };
  for (const p of Object.values(files)) {
    if (!existsSync(p)) {
      console.error(`missing ${p} — run: node benchmarks/beir/${encodeWith} ${dataset} first`);
      process.exit(1);
    }
  }
  const corpus = loadVectors(files.corpusVec, files.corpusIds);
  const queries = loadVectors(files.queryVec, files.queryIds);
  const records = readJsonl(files.records); // row order, as corpus.ids
  if (records.length !== corpus.count) throw new Error(`${records.length} records for ${corpus.count} vectors`);
  const queryText = new Map(readJsonl(files.queries).map((q) => [q._id, q.text]));
  const testIds = new Set(readFileSync(files.qrels, 'utf8').split('\n').slice(1).map((l) => l.split('\t')[0]).filter(Boolean));

  const buildT0 = performance.now();
  const { dim } = corpus;
  const rows = quantizeRows(Array.from({ length: corpus.count }, (_, i) => corpus.row(i)), { dim, metric: 'cosine' });
  const sketch = exportSketchArtifact(rows, null, { recommendedRerank: config.candidateCount });
  const corpusSegment = buildCorpusSegment(records.map((r) => Buffer.from(JSON.stringify({ title: r.title, text: r.text }), 'utf8')));
  const lexical = buildLexicalSegment(records.map((r) => r.text || ''));
  const packPath = path.join(workDir, `pack-${label}.pikelet`);
  const encoder = { kind: 'external', model, dim };
  const { identity } = assemblePikeletFile({
    profile: PROFILE_V2,
    corpus: { ...corpusSegment.corpus, provenance: { source: 'beir', name: dataset } },
    dim,
    metric: 'cosine',
    encoder,
    recommendedRerank: config.candidateCount,
    lexical: lexical.meta,
    sampleQueries: [],
  }, [
    { kind: 'index', bytes: Buffer.from(sketch.bytes) },
    { kind: 'corpus', bytes: corpusSegment.bytes },
    { kind: 'query-interp', bytes: buildQueryInterpSegment(2, Buffer.from(JSON.stringify(encoder), 'utf8')) },
    { kind: 'lexical', bytes: lexical.bytes },
  ], packPath);
  const buildMs = performance.now() - buildT0;
  console.error(`${packPath}: ${records.length} records, built in ${(buildMs / 1000).toFixed(1)}s, identity ${identity}`);

  const pack = await openPikeletFile(packPath, jsScan ? { sketchScanner: false } : {});
  const results = {};
  const latencies = [];
  let info;
  try {
    // A large sketch gets the engine's SIMD scan, staged in the background
    // after open. Rankings are the same before and after; wait for it so the
    // latencies describe one path.
    for (let i = 0; !jsScan && i < 40 && pack.info().residentScan !== 'engine'; i++) await new Promise((r) => setTimeout(r, 50));
    info = pack.info();
    for (let qi = 0; qi < queries.count; qi++) {
      const qid = queries.ids[qi];
      if (!testIds.has(qid)) continue;
      const t0 = performance.now();
      const out = await pack.query(queryText.get(qid), {
        k: K, vector: queries.row(qi), rerank: config.candidateCount, ...(fusion ? { fusion } : {}),
      });
      latencies.push(performance.now() - t0);
      // pytrec_eval ranks by score, so the score encodes the served rank;
      // 1 - distance would score the run in vector order.
      results[qid] = out.results.map((h, rank) => ({ score: K - rank, distance: h.distance, beirId: corpus.ids[h.id] }));
    }
  } finally {
    await pack.close();
  }

  latencies.sort((a, b) => a - b);
  const at = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))];
  const servedFusion = { ...info.fusion, ...(fusion || {}) };
  const run = {
    benchmark: 'BEIR',
    dataset,
    configuration: label,
    description,
    ...await provenance({
      inputs: Object.values(files),
      packHash: identity,
      settings: { k: K, rerank: config.candidateCount, fusion: servedFusion, encoder: model, vectors },
    }),
    system: {
      node: process.version,
      platform: process.platform,
      build_ms: buildMs,
      rerank: config.candidateCount,
      fusion: servedFusion,
      resident_scan: info.residentScan,
      median_ms: at(0.5),
      p95_ms: at(0.95),
      p99_ms: at(0.99),
      num_queries: latencies.length,
    },
    results,
  };
  const runPath = path.join(workDir, `run-${label}.json`);
  writeFileSync(runPath, JSON.stringify(run));
  console.log(`${dataset} ${label}: ${latencies.length} queries, median ${at(0.5).toFixed(1)}ms, p95 ${at(0.95).toFixed(1)}ms -> ${runPath}`);
}
