#!/usr/bin/env node
'use strict';

/**
 * Pareto-Frontier Benchmark Harness (QPS-Recall)
 *
 * Produces, for one configured graph (M and ef_construction are CLI-tunable):
 *   1. A QPS-recall sweep for every library that exposes a query-time knob
 *      (ef_search swept across a standard range), and
 *   2. The Pareto frontier over each library's sweep (non-dominated points), and
 *   3. Interpolated equal-recall curves: QPS for every library at a common grid
 *      of recall targets, log-linearly interpolated along each frontier.
 *
 * Configs:
 *   pikelet-wasm   u8 / fp32   (Pikelet.create, setEfSearch per ef)
 *   pikelet-native u8 / fp32   (native.pikelet_*, native.pikelet_set_ef per ef)
 *   usearch-native i8 / f16 / f32 (build once and save; each ef loads the
 *                                  saved index into memory, since
 *                                  expansion_search is fixed at construction;
 *                                  --usearch-native-mode view memory-maps it
 *                                  instead, as runs before 2026-12-09 did)
 *   usearch-wasm   i8 / f32      (C ABI directly against the WASM artifact;
 *                                  f16 is opt-in via --configs — software
 *                                  fp16 makes it ~10x slower, see below)
 *   hnswlib        f32           (HierarchicalNSW.setEf per ef)
 *   edgevec        f32           (EdgeVec 0.9.0, Rust compiled to WASM;
 *                                  rebuilt per ef — see buildEdgevec)
 *
 * All libraries use the same M and ef_construction, and every config is swept
 * across the configured ef_search range.
 *
 * Measurement protocol (pareto-v2):
 *   - Queries: the first 10,000 unique query vectors the dataset provides (all
 *     of them when it provides fewer); --queries lowers it for smoke runs.
 *   - Ground truth: exact top-k with distances, computed on worker threads,
 *     cached by a digest of the base and query bytes, and checked against the
 *     dataset's own neighbour matrix when it ships one.
 *   - Recall: one pass per ef. Every result list is validated (at most k ids,
 *     no duplicates, ids within the base set) and scored tie-aware: a row
 *     within the k-th true distance counts, as in ann-benchmarks. id_recall,
 *     plain id overlap, is reported beside it. The first ef of each config is
 *     re-run on a sample to check that search is deterministic.
 *   - Throughput: separate repetitions of whole passes with no per-query
 *     timer, each at least --min-seconds (5); --min-reps (3) to --max-reps
 *     (10), stopping once the QPS coefficient of variation is under
 *     --target-cv (0.02). Nothing else runs while throughput is measured.
 *   - Graphs are saved under --cache-dir and reused while every input they
 *     depend on is unchanged (--rebuild-graphs, --no-graph-cache); each
 *     measured point is checkpointed, and --resume skips points measured under
 *     identical inputs on the same machine.
 *   - USearch int8 on an L2 dataset with varying norms is labelled: its
 *     float-to-i8 cast normalizes vectors, so it ranks by angle.
 *
 * Usage:
 *   node benchmarks/engine/pareto_frontier.js --dataset dbpedia
 *   node benchmarks/engine/pareto_frontier.js --dataset sift
 *   node benchmarks/engine/pareto_frontier.js --dataset nytimes
 *   node benchmarks/engine/pareto_frontier.js --dataset glove
 *   node benchmarks/engine/pareto_frontier.js --dataset mnist
 *   node benchmarks/engine/pareto_frontier.js --dataset custom --base-file base.fvecs --query-file query.fvecs --metric l2
 *   node benchmarks/engine/pareto_frontier.js --dataset custom --hdf5-file glove-100-angular.hdf5 --metric cosine
 *   node benchmarks/engine/pareto_frontier.js --dataset dbpedia --data-dir ./dbpedia
 *   node benchmarks/engine/pareto_frontier.js --count 50000
 *   node benchmarks/engine/pareto_frontier.js --ef-search-values 10,50,100,200
 *   node benchmarks/engine/pareto_frontier.js --regenerate-gt
 *   node benchmarks/engine/pareto_frontier.js --dataset nytimes --zero-vector-policy fail
 *   node benchmarks/engine/pareto_frontier.js --dataset nytimes --library pikelet
 *   node benchmarks/engine/pareto_frontier.js --dataset nytimes --configs pikelet-wasm-u8,pikelet-wasm-fp32
 *   node benchmarks/engine/pareto_frontier.js --dataset nytimes --resume
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Pikelet = require('pikelet-wasm/hnsw');
const { parseBenchmarkArgs, resolveSingleValue, resolveSweepValues } = require('./bench_args');
const {
  validateResult, scoreQuery, uniqueQueries, digestVectors, exactDistance, squaredNorm, tieThreshold,
} = require('./lib/bench_eval');
const groundTruthLib = require('./lib/ground_truth');

// --- Optional libraries (each is independently optional; missing => skipped) ---
let native;
try { native = require('../../packages/pikelet-wasm/native'); }
catch (e) { console.warn('WARN: pikelet native binding not found (the N-API addon was archived in 0.16; see archive/v0 at the v0.17.0 tag) — skipping pikelet-native configs.'); }

let usearch;
try { usearch = require('usearch'); }
catch (e) { console.warn('WARN: usearch not installed — skipping usearch configs.'); }

const DEFAULT_USEARCH_WASM_PATHS = {
  i8: path.join(__dirname, '..', 'external', 'usearch-wasm', 'USearch', 'build_wasm_pikelet_1gb_growth', 'usearch_wasm.wasm'),
  f16: path.join(__dirname, '..', 'external', 'usearch-wasm', 'USearch', 'build_wasm_pikelet_1gb_growth', 'usearch_wasm.wasm'),
  f32: path.join(__dirname, '..', 'external', 'usearch-wasm', 'USearch', 'build_wasm_pikelet_2gb_growth', 'usearch_wasm.wasm'),
};

let HierarchicalNSW;
try { HierarchicalNSW = require('hnswlib-node').HierarchicalNSW; }
catch (e) { console.warn('WARN: hnswlib-node not installed — skipping hnswlib config.'); }

let edgevec;
try {
  edgevec = require('edgevec/edgevec.js');
  edgevec.initSync({ module: fs.readFileSync(require.resolve('edgevec/edgevec_bg.wasm')) });
} catch (e) {
  edgevec = null;
  console.warn('WARN: edgevec not installed — skipping edgevec config.');
}

// --- Args / config ---
const parsedArgs = parseBenchmarkArgs();
const rawArgs = process.argv.slice(2);
function getIntArg(name, defaultVal) {
  const idx = rawArgs.indexOf('--' + name);
  return idx >= 0 && idx + 1 < rawArgs.length ? parseInt(rawArgs[idx + 1], 10) : defaultVal;
}
function getStrArg(name, defaultVal) {
  const idx = rawArgs.indexOf('--' + name);
  return idx >= 0 && idx + 1 < rawArgs.length ? rawArgs[idx + 1] : defaultVal;
}
function getBoolArg(name) {
  return rawArgs.includes('--' + name);
}
function hasArg(name) {
  return rawArgs.includes('--' + name);
}
function getCsvArg(name) {
  const raw = getStrArg(name, '');
  return raw.split(',').map(v => v.trim()).filter(Boolean);
}
const REGENERATE_GT = rawArgs.includes('--regenerate-gt');
// How the native USearch configs search their saved index. 'load' reads it
// into memory, as every other library here searches a resident index.
// 'view' memory-maps the file (the harness's behaviour until 2026-12-09):
// kept only to measure what that cost, since page faults and the file's
// filesystem then enter the timed loop for USearch alone.
const USEARCH_NATIVE_MODE = getStrArg('usearch-native-mode', 'load');
if (!['load', 'view'].includes(USEARCH_NATIVE_MODE)) {
  console.error(`Unsupported --usearch-native-mode ${USEARCH_NATIVE_MODE}. Use load or view.`);
  process.exit(1);
}
const USEARCH_WASM_OVERRIDE_PATH = hasArg('usearch-wasm') ? path.resolve(getStrArg('usearch-wasm', '')) : null;
function getUsearchWasmPath(dtype) {
  return USEARCH_WASM_OVERRIDE_PATH || path.resolve(DEFAULT_USEARCH_WASM_PATHS[dtype]);
}

// --- Dataset selection ---------------------------------------------------
// Built-in datasets use fvecs/ivecs files checked into the expected local
// folders. Custom mode accepts explicit fvecs paths and optionally an ivecs
// ground-truth file; without a GT file the harness computes and caches brute
// force ground truth for the selected metric.
const DATASET = getStrArg('dataset', 'dbpedia').toLowerCase();
const DATASETS = {
  dbpedia: {
    dir: path.join(__dirname, '..', '..', 'dbpedia'),
    baseFile: (n) => (n <= 5000 ? 'dbpedia_base_5k.fvecs' : 'dbpedia_base_100k.fvecs'),
    queryFile: 'dbpedia_query.fvecs',
    gtFile: null,
    defaultCount: 50_000,
    metric: 'l2',
  },
  // Same DBpedia OpenAI embedding files as `dbpedia`, evaluated under cosine.
  // The upstream dataset is angular (dbpedia-openai-1000k-angular); the
  // `dbpedia` entry keeps the historical L2 evaluation, this entry scores and
  // builds ground truth with cosine. Caches are keyed per dataset name and
  // metric, so the two never share ground-truth entries.
  'dbpedia-cosine': {
    dir: path.join(__dirname, '..', '..', 'dbpedia'),
    baseFile: (n) => (n <= 5000 ? 'dbpedia_base_5k.fvecs' : 'dbpedia_base_100k.fvecs'),
    queryFile: 'dbpedia_query.fvecs',
    gtFile: null,
    defaultCount: 50_000,
    metric: 'cosine',
  },
  sift: {
    dir: path.join(__dirname, '..', '..', 'sift'),
    baseFile: () => 'sift_base.fvecs',
    queryFile: 'sift_query.fvecs',
    gtFile: 'sift_groundtruth.ivecs',  // precomputed, read from disk
    defaultCount: 1_000_000,
    metric: 'l2',
  },
  nytimes: {
    dir: path.join(__dirname, '..', '..', 'nytimes'),
    baseFile: () => 'nytimes_base.fvecs',
    queryFile: 'nytimes_query.fvecs',
    gtFile: 'nytimes_groundtruth.ivecs',
    defaultCount: 290_000,
    metric: 'cosine',
  },
  glove: {
    dir: path.join(__dirname, '..', '..', 'glove'),
    hdf5File: 'glove-100-angular.hdf5',
    defaultCount: null,
    metric: 'cosine',
  },
  mnist: {
    dir: path.join(__dirname, '..'),
    imageFile: 'train-images-idx3-ubyte',
    defaultCount: 50_000,
    metric: 'l2',
  },
};
if (!DATASETS[DATASET] && DATASET !== 'custom') {
  console.error(`Unknown --dataset ${DATASET}. Use ${Object.keys(DATASETS).join(', ')} or custom.`);
  process.exit(1);
}
const CUSTOM_BASE_FILE = getStrArg('base-file', null);
const CUSTOM_QUERY_FILE = getStrArg('query-file', null);
const CUSTOM_GT_FILE = getStrArg('gt-file', null);
const CUSTOM_HDF5_FILE = getStrArg('hdf5-file', null);
const CUSTOM_METRIC = getStrArg('metric', null);
const DS = DATASET === 'custom'
  ? {
      dir: process.cwd(),
      baseFile: () => CUSTOM_BASE_FILE,
      queryFile: CUSTOM_QUERY_FILE,
      gtFile: CUSTOM_GT_FILE,
      hdf5File: CUSTOM_HDF5_FILE,
      defaultCount: null,
      metric: CUSTOM_METRIC || 'l2',
    }
  : DATASETS[DATASET];
if (DATASET === 'custom' && !CUSTOM_HDF5_FILE && (!CUSTOM_BASE_FILE || !CUSTOM_QUERY_FILE)) {
  console.error('custom dataset requires either --hdf5-file or both --base-file and --query-file');
  process.exit(1);
}
if (!['l2', 'cosine'].includes(DS.metric)) {
  console.error(`Unsupported metric '${DS.metric}'. Use l2 or cosine.`);
  process.exit(1);
}
const DATA_DIR = path.resolve(getStrArg('data-dir', DS.dir));

const COUNT_LIMIT = hasArg('count') ? getIntArg('count', null) : DS.defaultCount;
const N_BASE = COUNT_LIMIT || Number.MAX_SAFE_INTEGER;
const READ_LIMIT = COUNT_LIMIT || undefined;
// Recall is measured over STANDARD_QUERIES unique queries when the dataset
// provides that many (every ann-benchmarks set ships 10,000), else over all
// it provides. --queries lowers it for smoke runs; the output records it.
const STANDARD_QUERIES = 10_000;
const N_QUERIES = hasArg('queries') ? getIntArg('queries', STANDARD_QUERIES) : STANDARD_QUERIES;
const K = 10;
const METRIC = DS.metric;

// Fixed graph parameters, per request.
const M = resolveSingleValue(parsedArgs.m, 12);
const EF_CONSTRUCTION = resolveSingleValue(parsedArgs.efConstruction, 75);
// ef_search sweep — includes 100 (the requested operating point) plus the
// surrounding range needed to trace a QPS-recall frontier.
const EF_SEARCH_VALUES = resolveSweepValues(parsedArgs, [10, 20, 40, 60, 80, 100, 150, 200, 300, 500, 800]);

// Measurement protocol (recorded in every output and in checkpoint keys).
//   recall      one validated pass over every query per ef; search is
//               deterministic, which the first ef of each config checks
//   throughput  separate repetitions, each running whole passes over the
//               queries with no per-query timer until at least
//               THROUGHPUT_MIN_SECONDS have elapsed; repetitions continue from
//               MIN_REPS until the QPS coefficient of variation is under
//               TARGET_CV, or MAX_REPS
const PROTOCOL_VERSION = 'pareto-v2';
const WARMUP_QUERIES = 200;
const THROUGHPUT_MIN_SECONDS = Number(getStrArg('min-seconds', '5'));
const MIN_REPS = getIntArg('min-reps', 3);
const MAX_REPS = getIntArg('max-reps', 10);
const TARGET_CV = Number(getStrArg('target-cv', '0.02'));
const DETERMINISM_SAMPLE = 1000;
const GRAPH_CACHE = !getBoolArg('no-graph-cache');
const REBUILD_GRAPHS = getBoolArg('rebuild-graphs');
const RESUME = getBoolArg('resume');
const GT_THREADS = getIntArg('gt-threads', os.cpus().length);
// Fraction of queries whose dataset-provided neighbours may disagree with the
// computed ground truth before the run stops (see verifyAgainstProvided).
const GT_MISMATCH_TOLERANCE = Number(getStrArg('gt-mismatch-tolerance', '0.001'));
if (!(THROUGHPUT_MIN_SECONDS > 0) || !(MIN_REPS >= 1) || !(MAX_REPS >= MIN_REPS) || !(TARGET_CV > 0)) {
  console.error('Invalid throughput protocol: need --min-seconds > 0, 1 <= --min-reps <= --max-reps, --target-cv > 0.');
  process.exit(1);
}
const WRITE_PLOT = !getBoolArg('no-plot');
const DEFAULT_ZERO_VECTOR_POLICY = METRIC === 'cosine' ? 'sentinel' : 'drop';
const ZERO_VECTOR_POLICY = getStrArg('zero-vector-policy', DEFAULT_ZERO_VECTOR_POLICY).toLowerCase();
if (!['drop', 'fail', 'sentinel'].includes(ZERO_VECTOR_POLICY)) {
  console.error(`Unsupported --zero-vector-policy ${ZERO_VECTOR_POLICY}. Use drop, fail, or sentinel.`);
  process.exit(1);
}

const CONFIG_FILTER_LABELS = new Set(getCsvArg('configs'));
const CONFIG_FILTER_LIBRARIES = new Set(getCsvArg('library'));
if (CONFIG_FILTER_LABELS.size > 0 && CONFIG_FILTER_LIBRARIES.size > 0) {
  console.error('Use either --configs or --library, not both.');
  process.exit(1);
}

// --- Config table. Every config is ef-swept (no single-point libraries). ---
let CONFIGS = [];
CONFIGS.push({ label: 'pikelet-wasm-u8',   library: 'pikelet', runtime: 'wasm',   dtype: 'u8',  sweep: true });
CONFIGS.push({ label: 'pikelet-wasm-fp32',   library: 'pikelet', runtime: 'wasm',   dtype: 'f32', sweep: true });
if (native) {
  CONFIGS.push({ label: 'pikelet-native-u8', library: 'pikelet', runtime: 'native', dtype: 'u8',  sweep: true });
  CONFIGS.push({ label: 'pikelet-native-fp32', library: 'pikelet', runtime: 'native', dtype: 'f32', sweep: true });
}
if (usearch) {
  CONFIGS.push({ label: 'usearch-native-int8', library: 'usearch', runtime: 'native', dtype: 'i8',  sweep: true, searchMode: USEARCH_NATIVE_MODE, aliases: ['usearch-int8'] });
  CONFIGS.push({ label: 'usearch-native-f16',  library: 'usearch', runtime: 'native', dtype: 'f16', sweep: true, searchMode: USEARCH_NATIVE_MODE, aliases: ['usearch-f16'] });
  CONFIGS.push({ label: 'usearch-native-fp32', library: 'usearch', runtime: 'native', dtype: 'f32', sweep: true, searchMode: USEARCH_NATIVE_MODE, aliases: ['usearch-fp32'] });
}
for (const config of [
  { label: 'usearch-wasm-int8', dtype: 'i8' },
  // f16 is opt-in, not part of the default sweep: WASM has no hardware fp16
  // path, so every distance pays a per-element software conversion. Measured
  // 2026-08-12 (dbpedia 1536D, count=2000): build 16.1s vs i8's 1.7s, and
  // 465 vs 4455 qps at ef=10 — ~10x slower across the board and dominated by
  // both i8 and fp32 on the frontier. At default counts the silent build
  // phase looks like a hang. Request it explicitly with
  // --configs usearch-wasm-f16 when the software-fp16 datapoint is wanted.
  { label: 'usearch-wasm-f16', dtype: 'f16', optIn: true },
  { label: 'usearch-wasm-fp32', dtype: 'f32' },
]) {
  if (config.optIn && !CONFIG_FILTER_LABELS.has(config.label)) continue;
  const wasmPath = getUsearchWasmPath(config.dtype);
  if (fs.existsSync(wasmPath)) {
    CONFIGS.push({ label: config.label, library: 'usearch-wasm', runtime: 'wasm', dtype: config.dtype, wasmPath, sweep: true });
  } else {
    console.warn(`WARN: usearch WASM artifact not found at ${wasmPath} — skipping ${config.label}.`);
  }
}
if (edgevec) {
  CONFIGS.push({ label: 'edgevec-wasm-fp32', library: 'edgevec', runtime: 'wasm', dtype: 'f32', sweep: true });
}
if (HierarchicalNSW) {
  CONFIGS.push({ label: 'hnswlib-fp32', library: 'hnswlib', dtype: 'f32', sweep: true });
}
const CONFIG_ALIAS_TO_LABEL = new Map();
for (const c of CONFIGS) {
  CONFIG_ALIAS_TO_LABEL.set(c.label, c.label);
  for (const alias of c.aliases || []) CONFIG_ALIAS_TO_LABEL.set(alias, c.label);
}
const AVAILABLE_CONFIG_LABELS = new Set(CONFIG_ALIAS_TO_LABEL.keys());
const AVAILABLE_CONFIG_LIBRARIES = new Set(CONFIGS.map(c => c.library));
if (CONFIG_FILTER_LABELS.size > 0) {
  const unknown = [...CONFIG_FILTER_LABELS].filter(label => !AVAILABLE_CONFIG_LABELS.has(label));
  if (unknown.length > 0) {
    console.error(`Unknown --configs value(s): ${unknown.join(', ')}`);
    console.error(`Available configs: ${[...AVAILABLE_CONFIG_LABELS].join(', ')}`);
    process.exit(1);
  }
  const selectedLabels = new Set([...CONFIG_FILTER_LABELS].map(label => CONFIG_ALIAS_TO_LABEL.get(label)));
  CONFIGS = CONFIGS.filter(c => selectedLabels.has(c.label));
}
if (CONFIG_FILTER_LIBRARIES.size > 0) {
  const unknown = [...CONFIG_FILTER_LIBRARIES].filter(library => !AVAILABLE_CONFIG_LIBRARIES.has(library));
  if (unknown.length > 0) {
    console.error(`Unknown --library value(s): ${unknown.join(', ')}`);
    console.error(`Available libraries: ${[...AVAILABLE_CONFIG_LIBRARIES].join(', ')}`);
    process.exit(1);
  }
  CONFIGS = CONFIGS.filter(c => CONFIG_FILTER_LIBRARIES.has(c.library));
}
if (CONFIGS.length === 0) {
  console.error('No benchmark configs selected.');
  process.exit(1);
}

// --- Output paths ---
const RESULTS_DIR = path.resolve(getStrArg('output-dir', path.join(__dirname, '..', 'results', 'raw')));
if (!fs.existsSync(RESULTS_DIR)) fs.mkdirSync(RESULTS_DIR, { recursive: true });
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const outputStem = `pareto_${DATASET}_${timestamp}`;
const LOG_PATH      = path.join(RESULTS_DIR, `${outputStem}.log`);
const JSON_PATH     = path.join(RESULTS_DIR, `${outputStem}.json`);
const CSV_PATH      = path.join(RESULTS_DIR, `${outputStem}.csv`);
const FRONTIER_CSV  = path.join(RESULTS_DIR, `${outputStem}_frontier.csv`);
const EQRECALL_CSV  = path.join(RESULTS_DIR, `${outputStem}_equalrecall.csv`);
const PNG_PATH      = path.join(RESULTS_DIR, `${outputStem}.png`);
const logStream = fs.createWriteStream(LOG_PATH);
function log(msg = '') { console.log(msg); logStream.write(msg + '\n'); }
function resolveDatasetPath(filePath) {
  if (!filePath) return null;
  return path.isAbsolute(filePath) ? filePath : path.join(DATA_DIR, filePath);
}

// --- .fvecs reader ---
function readFvecs(filePath, maxVectors) {
  log(`  Loading ${filePath}${maxVectors ? ` (first ${maxVectors.toLocaleString()})` : ''}...`);
  const buf = fs.readFileSync(filePath);
  const vectors = [];
  let offset = 0;
  while (offset < buf.length) {
    const dim = buf.readInt32LE(offset); offset += 4;
    const vec = new Float32Array(dim);
    for (let d = 0; d < dim; d++) { vec[d] = buf.readFloatLE(offset); offset += 4; }
    vectors.push(vec);
    if (maxVectors && vectors.length >= maxVectors) break;
  }
  return { vectors, dim: vectors[0].length };
}

// --- .ivecs reader (int32 ground-truth neighbor IDs) ---
// Reads the first `maxRows` rows, keeping the first K neighbor IDs per row.
function readIvecs(filePath, maxRows) {
  log(`  Loading ${filePath} (ground truth)...`);
  const buf = fs.readFileSync(filePath);
  const rows = [];
  let offset = 0;
  while (offset < buf.length) {
    const dim = buf.readInt32LE(offset); offset += 4;
    const row = new Array(Math.min(dim, K));
    for (let d = 0; d < dim; d++) {
      const v = buf.readInt32LE(offset); offset += 4;
      if (d < K) row[d] = v;
    }
    rows.push(row);
    if (maxRows && rows.length >= maxRows) break;
  }
  return rows;
}

function readIdxImages(filePath, maxTrain, maxQueries) {
  log(`  Loading ${filePath} (IDX images)...`);
  const buf = fs.readFileSync(filePath);
  if (buf.length < 16) throw new Error(`IDX image file is truncated: ${filePath}`);
  const magic = buf.readUInt32BE(0);
  const count = buf.readUInt32BE(4);
  const rows = buf.readUInt32BE(8);
  const cols = buf.readUInt32BE(12);
  if (magic !== 2051) throw new Error(`Unsupported IDX image magic ${magic}; expected 2051`);
  const dim = rows * cols;
  const expectedBytes = 16 + count * dim;
  if (buf.length < expectedBytes) {
    throw new Error(`IDX image file is truncated: expected ${expectedBytes} bytes, got ${buf.length}`);
  }

  const trainCount = Math.min(maxTrain || count, count);
  const queryStart = trainCount;
  const queryCount = Math.min(maxQueries || 0, Math.max(0, count - queryStart));
  if (trainCount === 0) throw new Error('IDX image dataset has no base vectors');
  if (queryCount === 0) {
    throw new Error(`IDX image dataset has no query vectors after selecting ${trainCount.toLocaleString()} base vectors`);
  }

  const readRows = (start, n) => {
    const vectors = new Array(n);
    for (let i = 0; i < n; i++) {
      const vec = new Float32Array(dim);
      const rowOffset = 16 + (start + i) * dim;
      for (let d = 0; d < dim; d++) vec[d] = buf[rowOffset + d] / 255;
      vectors[i] = vec;
    }
    return vectors;
  };

  const train = readRows(0, trainCount);
  const test = readRows(queryStart, queryCount);
  log(`  IDX images: ${count.toLocaleString()} total, ${rows}x${cols} -> ${dim}D`);
  log(`  IDX split:  ${train.length.toLocaleString()} base, ${test.length.toLocaleString()} queries`);
  return { train, test, groundTruth: null, dim };
}

function readFloatMatrix(buf, offset, rows, dim) {
  const vectors = new Array(rows);
  for (let i = 0; i < rows; i++) {
    const vec = new Float32Array(dim);
    for (let d = 0; d < dim; d++) {
      vec[d] = buf.readFloatLE(offset);
      offset += 4;
    }
    vectors[i] = vec;
  }
  return { vectors, offset };
}

function readNeighborMatrix(buf, offset, rows) {
  const neighbors = new Array(rows);
  for (let i = 0; i < rows; i++) {
    const row = new Array(K);
    for (let j = 0; j < K; j++) {
      row[j] = buf.readInt32LE(offset);
      offset += 4;
    }
    neighbors[i] = row;
  }
  return neighbors;
}

function loadHdf5Dataset(filePath, maxTrain, maxQueries) {
  log(`  Loading ${filePath} (HDF5)...`);
  const tmpPy = path.join(os.tmpdir(), `pareto_hdf5_${process.pid}_${Date.now()}.py`);
  const tmpBin = path.join(os.tmpdir(), `pareto_hdf5_${process.pid}_${Date.now()}.bin`);
  const script = `
import h5py, json, struct, sys
src, dst = sys.argv[1], sys.argv[2]
max_train, max_queries, k = int(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
with h5py.File(src, "r") as f:
    train_total = int(f["train"].shape[0])
    query_total = int(f["test"].shape[0])
    train_count = train_total if max_train <= 0 else min(max_train, train_total)
    query_count = query_total if max_queries <= 0 else min(max_queries, query_total)
    train = f["train"][:train_count].astype("float32")
    test = f["test"][:query_count].astype("float32")
    has_neighbors = "neighbors" in f and train_count == train_total
    neighbors = f["neighbors"][:query_count, :k].astype("int32") if has_neighbors else None
    info = {
        "n_train": int(train.shape[0]),
        "n_test": int(test.shape[0]),
        "dim": int(train.shape[1]),
        "train_total": train_total,
        "has_neighbors": bool(has_neighbors),
    }
with open(dst, "wb") as out:
    info_bytes = json.dumps(info).encode()
    out.write(struct.pack("<I", len(info_bytes)))
    out.write(info_bytes)
    out.write(train.tobytes())
    out.write(test.tobytes())
    if neighbors is not None:
        out.write(neighbors.tobytes())
print(json.dumps(info))
`;

  try {
    fs.writeFileSync(tmpPy, script);
    const result = spawnSync('python3', [tmpPy, filePath, tmpBin, String(maxTrain || 0), String(maxQueries || 0), String(K)], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    if (result.status !== 0) {
      const detail = (result.stderr || result.error || '').toString().trim();
      throw new Error(`Failed to load HDF5 dataset${detail ? `: ${detail}` : ''}`);
    }

    const info = JSON.parse(result.stdout.trim().split(/\r?\n/).filter(Boolean).pop());
    const buf = fs.readFileSync(tmpBin);
    let offset = 0;
    const infoLen = buf.readUInt32LE(offset); offset += 4;
    offset += infoLen;

    const trainData = readFloatMatrix(buf, offset, info.n_train, info.dim);
    offset = trainData.offset;
    const testData = readFloatMatrix(buf, offset, info.n_test, info.dim);
    offset = testData.offset;
    const groundTruth = info.has_neighbors ? readNeighborMatrix(buf, offset, info.n_test) : null;

    log(`  HDF5 train: ${info.n_train.toLocaleString()} vectors, ${info.dim}D`);
    log(`  HDF5 test:  ${info.n_test.toLocaleString()} queries`);
    if (groundTruth) log(`  HDF5 ground truth: ${groundTruth.length.toLocaleString()} rows, first ${K} neighbors each`);
    else log('  HDF5 ground truth: not used; computing for selected subset');

    return { train: trainData.vectors, test: testData.vectors, groundTruth, dim: info.dim };
  } finally {
    for (const tmp of [tmpPy, tmpBin]) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    }
  }
}

// --- Caches: ground truth, graphs, checkpoints ---
const CACHE_DIR = path.resolve(getStrArg('cache-dir', path.join(RESULTS_DIR, 'cache')));

function vectorStatus(vec, dim) {
  let normSq = 0;
  for (let d = 0; d < dim; d++) {
    const value = vec[d];
    if (!Number.isFinite(value)) return { ok: false, reason: 'non-finite' };
    normSq += value * value;
  }
  if (METRIC === 'cosine' && (!(normSq > 0) || !Number.isFinite(normSq))) {
    return { ok: false, reason: 'zero-norm' };
  }
  return { ok: true, reason: null };
}

function sentinelVector(dim) {
  const v = new Float32Array(dim);
  v[0] = 1;
  return v;
}

function prepareIndexableVectors(vectors, dim, label) {
  const kept = [];
  const dropped = [];
  const replaced = [];
  for (let i = 0; i < vectors.length; i++) {
    const status = vectorStatus(vectors[i], dim);
    if (status.ok) {
      kept.push(vectors[i]);
    } else if (METRIC === 'cosine' && status.reason === 'zero-norm' && ZERO_VECTOR_POLICY === 'sentinel') {
      kept.push(sentinelVector(dim));
      replaced.push(i);
    } else if (ZERO_VECTOR_POLICY === 'fail' || ZERO_VECTOR_POLICY === 'sentinel') {
      log(`ERROR: ${label} vector ${i} is not indexable for ${METRIC} (${status.reason}).`);
      if (ZERO_VECTOR_POLICY === 'sentinel' && status.reason !== 'zero-norm') {
        log('  --zero-vector-policy sentinel only repairs zero-norm cosine vectors; non-finite vectors still fail.');
      }
      process.exit(1);
    } else {
      dropped.push(i);
    }
  }
  if (dropped.length > 0) {
    log('  Dropped ' + dropped.length.toLocaleString() + ' non-indexable ' + label + ' vector(s) for ' + METRIC + '.');
    log('  First dropped ' + label + ' row(s): ' + dropped.slice(0, 8).join(', ') + (dropped.length > 8 ? ', ...' : ''));
  }
  if (replaced.length > 0) {
    log('  Replaced ' + replaced.length.toLocaleString() + ' zero-norm ' + label + ' vector(s) with a deterministic cosine sentinel.');
    log('  First replaced ' + label + ' row(s): ' + replaced.slice(0, 8).join(', ') + (replaced.length > 8 ? ', ...' : ''));
  }
  return { vectors: kept, dropped, replaced };
}

// --- Metric helpers ---
function percentile(sorted, p) { return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]; }
function mean(arr) { return arr.reduce((a, b) => a + b, 0) / arr.length; }
function stddev(arr) { const m = mean(arr); return Math.sqrt(arr.reduce((a, b) => a + (b - m) ** 2, 0) / arr.length); }
function nativeMetricValue() { return METRIC === 'l2' ? 0 : 1; }
function usearchMetricValue() { return METRIC === 'l2' ? 'l2sq' : 'cos'; }
function hnswlibMetricValue() { return METRIC === 'l2' ? 'l2' : 'cosine'; }
function bytesToMB(bytes) { return bytes == null ? null : bytes / 1024 / 1024; }
function forceGc() { if (global.gc) global.gc(); }
function measureRssBytes() {
  forceGc();
  return process.memoryUsage().rss;
}
function rssDeltaBytes(before, after) {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return null;
  return Math.max(0, after - before);
}
function formatMB(bytes) {
  const mb = bytesToMB(bytes);
  return mb == null ? 'n/a' : mb.toFixed(1) + ' MB';
}
function pikeletWasmHeapBytes(index) {
  return index.memoryUsage?.wasmHeapBytes ?? null;
}
function systemInfo() {
  const cpus = os.cpus() || [];
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cpu: cpus[0]?.model || 'unknown',
    logicalCpus: cpus.length,
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
    hostname: os.hostname(),
  };
}
function logSystemInfo(info) {
  log('System: ' + info.platform + '/' + info.arch + ', Node ' + info.node);
  log('CPU: ' + info.cpu + ' (' + info.logicalCpus + ' logical), RAM ' + formatMB(info.totalMemoryBytes));
}
function compactCountLabel(n) {
  if (n >= 1_000_000 && n % 1_000_000 === 0) return (n / 1_000_000) + 'M';
  if (n >= 1_000 && n % 1_000 === 0) return (n / 1_000) + 'k';
  return n.toLocaleString();
}
function plotTitle({ train, test, dim }) {
  const dataset = DATASET.toUpperCase() + '-' + dim + 'D-' + METRIC.toUpperCase() + ' ' + compactCountLabel(train.length);
  const params = 'k=' + K + ', M=' + M + ', ef_construction=' + EF_CONSTRUCTION
    + ', ef_search=' + EF_SEARCH_VALUES[0] + '-' + EF_SEARCH_VALUES[EF_SEARCH_VALUES.length - 1]
    + ', queries=' + test.length.toLocaleString();
  return dataset + ' | ' + params;
}

// =====================================================================
// Per-library build + search adapters.
// Each build* returns a handle object. Each make*Searcher(built, ef) returns
//   prepare(vec)  per-query conversion, done once outside any timing
//   run(q)        one search; the only call timed
//   ids(raw)      the ids from run()'s result, read before the next run()
//   close()
// so recall, latency and throughput are measured by the same code
// (measurePoint) for every library.
// =====================================================================

// --- Pikelet WASM ---
async function buildPikeletWasm({ train, dim, dtype }) {
  const quantized = dtype === 'u8';
  log(`  [${dtype} wasm] build (M=${M}, ef_c=${EF_CONSTRUCTION}, metric=${METRIC})...`);
  const rssBefore = measureRssBytes();
  const index = await Pikelet.create({
    dim, maxElements: train.length, quantized, metric: METRIC,
    M, efConstruction: EF_CONSTRUCTION, efSearch: EF_SEARCH_VALUES[0],
  });
  const t0 = performance.now();
  const batchSize = 500;
  for (let start = 0; start < train.length; start += batchSize) {
    index.addBatch(train.slice(start, Math.min(start + batchSize, train.length)));
  }
  const buildMs = performance.now() - t0;
  const heapBytes = pikeletWasmHeapBytes(index);
  const rssDelta = rssDeltaBytes(rssBefore, measureRssBytes());
  log(`  [${dtype} wasm] build: ${(buildMs / 1000).toFixed(1)}s, logical index: ${formatMB(index.memory)} (wasm heap ${formatMB(heapBytes)}, rss +${formatMB(rssDelta)})`);
  return { index, buildMs, memBytes: index.memory, memorySource: 'logical_index', wasmHeapBytes: heapBytes, rssDeltaBytes: rssDelta };
}
function makePikeletWasmSearcher(built, ef) {
  built.index.setEfSearch(ef);
  return {
    prepare: (q) => q,
    run: (q) => built.index.search(q, K),
    ids: (raw) => raw.map(r => r.id),
    close() {},
  };
}

// --- Pikelet native ---
function buildPikeletNative({ train, dim, dtype }) {
  const quantized = dtype === 'u8' ? 1 : 0;
  log(`  [${dtype} native] build (M=${M}, ef_c=${EF_CONSTRUCTION}, metric=${METRIC})...`);
  const rssBefore = measureRssBytes();
  const h = native.pikelet_init(dim, train.length, quantized, nativeMetricValue(), M, EF_CONSTRUCTION, EF_SEARCH_VALUES[0], 108);
  if (h === 0xFFFFFFFF) throw new Error('Failed to init native index');
  const t0 = performance.now();
  const flat = new Float32Array(train.length * dim);
  for (let i = 0; i < train.length; i++) flat.set(train[i], i * dim);
  const batchSize = 10000;
  for (let start = 0; start < train.length; start += batchSize) {
    const end = Math.min(start + batchSize, train.length);
    native.pikelet_bulk_insert(h, flat.subarray(start * dim, end * dim), end - start);
  }
  const buildMs = performance.now() - t0;
  const memBytes = native.pikelet_memory(h);
  const rssDelta = rssDeltaBytes(rssBefore, measureRssBytes());
  log(`  [${dtype} native] build: ${(buildMs / 1000).toFixed(1)}s, logical index: ${formatMB(memBytes)} (rss +${formatMB(rssDelta)})`);
  return { handle: h, buildMs, memBytes, memorySource: 'logical_index', rssDeltaBytes: rssDelta };
}
function makePikeletNativeSearcher(built, ef) {
  native.pikelet_set_ef(built.handle, ef);
  return {
    prepare: (q) => q,
    run: (q) => native.pikelet_query(built.handle, q, K),
    ids: (raw) => Array.from(raw.ids),
    close() {},
  };
}

// --- USearch ---
// The JS binding only honors expansion_search at construction. We build once,
// save to disk, then view() with a fresh index per ef_search value.
function buildUsearch({ train, dim, dtype }) {
  const quantization = dtype;
  const metric = usearchMetricValue();
  log(`  [usearch-${dtype}] build (connectivity=${M}, expansion_add=${EF_CONSTRUCTION}, metric=${metric}, quantization=${quantization})...`);
  const rssBefore = measureRssBytes();
  const index = new usearch.Index({
    metric, connectivity: M, dimensions: dim,
    quantization, expansion_add: EF_CONSTRUCTION, expansion_search: EF_SEARCH_VALUES[0],
  });
  const t0 = performance.now();
  // threads=1: the binding reads an omitted count as "all cores" and starts
  // a thread pool on every call; every other engine here runs single-threaded.
  for (let i = 0; i < train.length; i++) index.add(BigInt(i), train[i], 1);
  const buildMs = performance.now() - t0;
  const rssDelta = rssDeltaBytes(rssBefore, measureRssBytes());
  const savePath = path.join(RESULTS_DIR, `_usearch_${dtype}_${timestamp}.bin`);
  index.save(savePath);
  const fileBytes = fs.statSync(savePath).size;
  log(`  [usearch-${dtype}] build: ${(buildMs / 1000).toFixed(1)}s, serialized index: ${formatMB(fileBytes)} (rss +${formatMB(rssDelta)}, saved to ${savePath})`);
  return { buildMs, memBytes: fileBytes, memorySource: 'serialized_index', rssDeltaBytes: rssDelta, savePath, quantization, dim, metric };
}
function makeUsearchSearcher(built, ef, mode) {
  const index = new usearch.Index({
    metric: built.metric, connectivity: M, dimensions: built.dim,
    quantization: built.quantization, expansion_search: ef,
  });
  if (mode === 'view') index.view(built.savePath);
  else index.load(built.savePath);
  return {
    prepare: (q) => q,
    run: (q) => index.search(q, K, 1), // single-threaded, as in buildUsearch
    ids: (raw) => Array.from(raw.keys, Number),
    close() {},
  };
}

// --- USearch WASM ---
// Built from the official WASM target. The generated JS glue does not expose
// heap accessors, so this adapter uses the exported C ABI directly.
const USEARCH_WASM_METRIC = { cos: 1, l2sq: 3 };
const USEARCH_WASM_SCALAR = { f32: 1, f16: 3, i8: 4 };
const USEARCH_WASM_OPTIONS_SIZE = 32;
const USEARCH_WASM_MINIFIED_EXPORTS_V26 = {
  usearch_init: 's',
  usearch_free: 't',
  usearch_serialized_length: 'u',
  usearch_save_buffer: 'y',
  usearch_view_buffer: 'A',
  usearch_reserve: 'F',
  usearch_add: 'G',
  usearch_search: 'J',
  emscripten_builtin_memalign: 'N',
};
const USEARCH_WASM_MINIFIED_EXPORTS_V226 = {
  usearch_init: 'v',
  usearch_free: 'w',
  usearch_serialized_length: 'x',
  usearch_save_buffer: 'C',
  usearch_view_buffer: 'E',
  usearch_reserve: 'U',
  usearch_add: 'V',
  usearch_search: 'Y',
  emscripten_builtin_memalign: 'ea',
};

function makeUsearchWasmImports(memoryRef) {
  const errnoNosys = -52;
  const writeU32 = (ptr, value) => {
    if (!memoryRef.memory || !ptr) return;
    new DataView(memoryRef.memory.buffer).setUint32(ptr, value >>> 0, true);
  };
  const writeU64 = (ptr, value) => {
    if (!memoryRef.memory || !ptr) return;
    new DataView(memoryRef.memory.buffer).setBigUint64(ptr, BigInt(value), true);
  };
  const cxaThrow = () => { throw new Error('USearch WASM C++ exception'); };
  const fcntl64 = () => 0;
  const fstat64 = () => errnoNosys;
  const ioctl = () => errnoNosys;
  const newfstatat = () => errnoNosys;
  const openat = () => errnoNosys;
  const abortJs = () => { throw new Error('USearch WASM aborted'); };
  const mmapJs = () => 0;
  const munmapJs = () => 0;
  const heapMax = () => memoryRef.memory ? memoryRef.memory.buffer.byteLength : 0x7fffffff;
  const now = () => performance.now();
  const resizeHeap = (requestedSize) => {
    const memory = memoryRef.memory;
    if (!memory) return 0;
    const oldBytes = memory.buffer.byteLength;
    if (requestedSize <= oldBytes) return 1;
    const pageSize = 64 * 1024;
    const pages = Math.ceil((requestedSize - oldBytes) / pageSize);
    try {
      memory.grow(pages);
      return 1;
    } catch (_) {
      return 0;
    }
  };
  const fdClose = () => 0;
  const fdRead = (_fd, _iov, _iovcnt, pnum) => { writeU32(pnum, 0); return 0; };
  const fdSeek = (_fd, _offset, _whence, newOffset) => { writeU64(newOffset, 0); return 0; };
  const fdWrite = (_fd, iov, iovcnt, pnum) => {
    const memory = memoryRef.memory;
    if (!memory) { writeU32(pnum, 0); return 0; }
    const data = new DataView(memory.buffer);
    let written = 0;
    for (let i = 0; i < iovcnt; i++) {
      written += data.getUint32(iov + i * 8 + 4, true);
    }
    writeU32(pnum, written);
    return 0;
  };
  return {
    env: {
      __assert_fail: () => { throw new Error('USearch WASM assertion failed'); },
      __cxa_throw: cxaThrow,
      __syscall_openat: openat,
      __syscall_fcntl64: fcntl64,
      __syscall_ioctl: ioctl,
      __syscall_fstat64: fstat64,
      __syscall_stat64: fstat64,
      __syscall_newfstatat: newfstatat,
      __syscall_lstat64: fstat64,
      emscripten_get_now: now,
      _munmap_js: munmapJs,
      _mmap_js: mmapJs,
      _abort_js: abortJs,
      emscripten_resize_heap: resizeHeap,
      emscripten_get_heap_max: heapMax,
    },
    wasi_snapshot_preview1: {
      fd_close: fdClose,
      fd_read: fdRead,
      fd_seek: fdSeek,
      fd_write: fdWrite,
    },
    // Optimized Emscripten builds may minify imports into a single module.
    a: {
      a: cxaThrow,
      e: fcntl64,
      i: fstat64,
      k: ioctl,
      h: newfstatat,
      f: openat,
      m: abortJs,
      o: mmapJs,
      p: munmapJs,
      l: heapMax,
      b: now,
      n: resizeHeap,
      c: fdClose,
      j: fdRead,
      g: fdSeek,
      d: fdWrite,
    },
  };
}

async function loadUsearchWasmModule(wasmPath) {
  const memoryRef = { memory: null };
  const bytes = fs.readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes, makeUsearchWasmImports(memoryRef));
  memoryRef.memory = instance.exports.memory || instance.exports.q;
  const stackInit = instance.exports.emscripten_stack_init;
  if (stackInit) stackInit();
  (instance.exports.__wasm_call_ctors || instance.exports.r)();
  return { exports: instance.exports, memoryRef };
}

class UsearchWasmRuntime {
  constructor(module) {
    this.exports = module.exports;
    this.memoryRef = module.memoryRef;
    this.minified = !this.exports.usearch_init;
    this.minifiedExports = this.exports.ea ? USEARCH_WASM_MINIFIED_EXPORTS_V226 : USEARCH_WASM_MINIFIED_EXPORTS_V26;
    this.useBigIntKeys = null;
  }
  fn(name, minifiedName) {
    const candidates = [name, this.minifiedExports[name], minifiedName].filter(Boolean);
    for (const candidate of candidates) {
      if (this.exports[candidate]) return this.exports[candidate];
    }
    throw new Error(`USearch WASM export not found: ${name}`);
  }
  memory() { return this.memoryRef.memory; }
  u8() { return new Uint8Array(this.memory().buffer); }
  i32() { return new Int32Array(this.memory().buffer); }
  u32() { return new Uint32Array(this.memory().buffer); }
  f32() { return new Float32Array(this.memory().buffer); }
  dataView() { return new DataView(this.memory().buffer); }
  stackSave() { return this.exports.emscripten_stack_get_current ? this.exports.emscripten_stack_get_current() : 0; }
  stackAlloc(bytes) {
    return this.exports._emscripten_stack_alloc
      ? this.exports._emscripten_stack_alloc(bytes)
      : this.alloc(bytes);
  }
  stackRestore(ptr) {
    if (ptr && this.exports._emscripten_stack_restore) this.exports._emscripten_stack_restore(ptr);
  }
  alloc(bytes, alignment = 16) {
    const memalign = this.fn('emscripten_builtin_memalign', 'N');
    const ptr = memalign(alignment, bytes);
    if (!ptr) throw new Error(`USearch WASM allocation failed (${bytes} bytes)`);
    return ptr;
  }
  readCString(ptr) {
    if (!ptr) return '';
    const heap = this.u8();
    let end = ptr;
    while (end < heap.length && heap[end] !== 0) end++;
    return Buffer.from(heap.subarray(ptr, end)).toString('utf8');
  }
  resetError(errPtr) {
    this.u32()[errPtr >> 2] = 0;
  }
  checkError(errPtr, context) {
    const err = this.u32()[errPtr >> 2];
    if (err) throw new Error(`${context}: ${this.readCString(err) || `error pointer ${err}`}`);
  }
  writeOptions(ptr, { dim, ef, quantization }) {
    this.u8().fill(0, ptr, ptr + USEARCH_WASM_OPTIONS_SIZE);
    const words = this.i32();
    words[(ptr + 0) >> 2] = USEARCH_WASM_METRIC[usearchMetricValue()];
    words[(ptr + 4) >> 2] = 0; // custom metric function pointer
    words[(ptr + 8) >> 2] = quantization;
    words[(ptr + 12) >> 2] = dim;
    words[(ptr + 16) >> 2] = M;
    words[(ptr + 20) >> 2] = EF_CONSTRUCTION;
    words[(ptr + 24) >> 2] = ef;
    words[(ptr + 28) >> 2] = 0; // multi
  }
  initIndex(dim, ef, quantization, errPtr) {
    const sp = this.stackSave();
    try {
      const optsPtr = this.stackAlloc(USEARCH_WASM_OPTIONS_SIZE);
      this.writeOptions(optsPtr, { dim, ef, quantization });
      this.resetError(errPtr);
      const handle = this.fn('usearch_init', 's')(optsPtr, errPtr);
      this.checkError(errPtr, 'usearch_init');
      if (!handle) throw new Error('usearch_init returned null');
      return handle;
    } finally {
      this.stackRestore(sp);
    }
  }
  freeIndex(handle, errPtr) {
    if (!handle) return;
    this.resetError(errPtr);
    this.fn('usearch_free', 't')(handle, errPtr);
    this.checkError(errPtr, 'usearch_free');
  }
  add(handle, key, vecPtr, vectorKind, errPtr) {
    const addFn = this.fn('usearch_add', 'G');
    if (this.useBigIntKeys === true) return addFn(handle, BigInt(key), vecPtr, vectorKind, errPtr);
    if (this.useBigIntKeys === false) return addFn(handle, key, vecPtr, vectorKind, errPtr);
    try {
      const result = addFn(handle, key, vecPtr, vectorKind, errPtr);
      this.useBigIntKeys = false;
      return result;
    } catch (e) {
      if (!(e instanceof TypeError) || !/BigInt/i.test(String(e.message))) throw e;
      const result = addFn(handle, BigInt(key), vecPtr, vectorKind, errPtr);
      this.useBigIntKeys = true;
      return result;
    }
  }
}

async function buildUsearchWasm({ train, dim, dtype, wasmPath }) {
  if (!['i8', 'f16', 'f32'].includes(dtype)) throw new Error(`Unsupported usearch-wasm dtype: ${dtype}`);
  const metric = usearchMetricValue();
  const quantization = USEARCH_WASM_SCALAR[dtype];
  log(`  [usearch-wasm-${dtype}] build (connectivity=${M}, expansion_add=${EF_CONSTRUCTION}, metric=${metric}, quantization=${dtype}, wasm=${wasmPath})...`);
  const runtime = new UsearchWasmRuntime(await loadUsearchWasmModule(wasmPath));
  const rssBefore = measureRssBytes();
  const sp = runtime.stackSave();
  let handle = 0;
  try {
    const errPtr = runtime.stackAlloc(4);
    const vecPtr = runtime.stackAlloc(dim * 4);
    handle = runtime.initIndex(dim, EF_SEARCH_VALUES[0], quantization, errPtr);
    runtime.resetError(errPtr);
    runtime.fn('usearch_reserve', 'F')(handle, train.length, errPtr);
    runtime.checkError(errPtr, 'usearch_reserve');

    const t0 = performance.now();
    for (let i = 0; i < train.length; i++) {
      runtime.f32().set(train[i], vecPtr >> 2);
      runtime.resetError(errPtr);
      runtime.add(handle, i, vecPtr, USEARCH_WASM_SCALAR.f32, errPtr);
      runtime.checkError(errPtr, `usearch_add(${i})`);
    }
    const buildMs = performance.now() - t0;

    runtime.resetError(errPtr);
    const serializedBytes = runtime.fn('usearch_serialized_length', 'u')(handle, errPtr);
    runtime.checkError(errPtr, 'usearch_serialized_length');
    const snapshotPtr = runtime.alloc(Number(serializedBytes), 16);
    runtime.resetError(errPtr);
    runtime.fn('usearch_save_buffer', 'y')(handle, snapshotPtr, serializedBytes, errPtr);
    runtime.checkError(errPtr, 'usearch_save_buffer');

    const heapBytes = runtime.memory().buffer.byteLength;
    const rssDelta = rssDeltaBytes(rssBefore, measureRssBytes());
    log(`  [usearch-wasm-${dtype}] build: ${(buildMs / 1000).toFixed(1)}s, serialized index: ${formatMB(Number(serializedBytes))} (wasm heap ${formatMB(heapBytes)}, rss +${formatMB(rssDelta)})`);
    return {
      runtime, handle, snapshotPtr, snapshotBytes: Number(serializedBytes),
      buildMs, memBytes: Number(serializedBytes), memorySource: 'serialized_index',
      wasmHeapBytes: heapBytes, rssDeltaBytes: rssDelta, dim, metric, quantization, wasmPath,
    };
  } catch (e) {
    if (handle) {
      try {
        const errPtr = runtime.stackAlloc(4);
        runtime.freeIndex(handle, errPtr);
      } catch (_) {}
    }
    throw e;
  } finally {
    runtime.stackRestore(sp);
  }
}

function makeUsearchWasmSearcher(built, ef) {
  const runtime = built.runtime;
  const sp = runtime.stackSave();
  let viewHandle = 0;
  const free = () => {
    if (viewHandle) {
      try {
        const errPtr = runtime.stackAlloc(4);
        runtime.freeIndex(viewHandle, errPtr);
      } catch (_) {}
      viewHandle = 0;
    }
    runtime.stackRestore(sp);
  };
  try {
    const errPtr = runtime.stackAlloc(4);
    const queryPtr = runtime.stackAlloc(built.dim * 4);
    const keysPtr = runtime.stackAlloc(K * 8);
    const distancesPtr = runtime.stackAlloc(K * 4);
    viewHandle = runtime.initIndex(built.dim, ef, built.quantization, errPtr);
    runtime.resetError(errPtr);
    runtime.fn('usearch_view_buffer', 'A')(viewHandle, built.snapshotPtr, built.snapshotBytes, errPtr);
    runtime.checkError(errPtr, 'usearch_view_buffer');
    const searchFn = runtime.fn('usearch_search', 'J');
    return {
      prepare: (q) => q,
      run(q) {
        runtime.f32().set(q, queryPtr >> 2);
        runtime.resetError(errPtr);
        const count = searchFn(viewHandle, queryPtr, USEARCH_WASM_SCALAR.f32, K, keysPtr, distancesPtr, errPtr);
        runtime.checkError(errPtr, 'usearch_search');
        return Number(count);
      },
      ids(count) {
        const data = runtime.dataView();
        const ids = new Array(count);
        for (let j = 0; j < count; j++) ids[j] = Number(data.getBigUint64(keysPtr + j * 8, true));
        return ids;
      },
      close: free,
    };
  } catch (e) {
    free();
    throw e;
  }
}

// --- hnswlib-node ---
function buildHnswlib({ train, dim }) {
  const metric = hnswlibMetricValue();
  log(`  [hnswlib-f32] build (M=${M}, ef_c=${EF_CONSTRUCTION}, metric=${metric})...`);
  const rssBefore = measureRssBytes();
  const index = new HierarchicalNSW(metric, dim);
  index.initIndex(train.length, M, EF_CONSTRUCTION, 100);
  const t0 = performance.now();
  for (let i = 0; i < train.length; i++) index.addPoint(Array.from(train[i]), i);
  const buildMs = performance.now() - t0;
  const rssDelta = rssDeltaBytes(rssBefore, measureRssBytes());
  log(`  [hnswlib-f32] build: ${(buildMs / 1000).toFixed(1)}s, rss delta: ${formatMB(rssDelta)} (no index-size API)`);
  return { index, buildMs, memBytes: null, memorySource: null, rssDeltaBytes: rssDelta };
}
function makeHnswlibSearcher(built, ef) {
  built.index.setEf(ef);
  return {
    // hnswlib-node takes a plain array; converting is not part of the search.
    prepare: (q) => Array.from(q),
    run: (q) => built.index.searchKnn(q, K),
    ids: (raw) => raw.neighbors,
    close() {},
  };
}

// --- EdgeVec ---
// EdgeVec 0.9.0 fixes ef_search in its config when the index is created:
// its float search takes no ef, and nothing changes it afterwards. Its
// snapshot restore (EdgeVec.load) also fails in 0.9.0 ("Deserialization
// failed"), so a built graph cannot be reloaded under a new config either.
// Each ef therefore gets a fresh build over the same vectors in the same
// order. Construction does not read ef_search and was checked to be
// deterministic (500/500 identical result lists across two builds of
// 20,000 SIFT vectors), so every ef searches the same graph. The build
// time reported is the first build's. The npm package's WASM has no SIMD
// instructions (getSimdBackend() reports "scalar"); it is measured as
// shipped.
//
// EdgeVec 0.9.0's "cosine" (and "dot") metric ranks by raw dot product
// without normalizing and returns the LEAST similar rows first, whether
// set by string or by MetricType (checked on a controlled 8-d case: its
// top result had true cosine -0.72). Cosine datasets therefore give it
// unit-normalized rows and queries under its L2 metric, which ranks
// exactly as cosine does. The query is normalized inside the timed call,
// as hnswlib and Pikelet normalize inside theirs.
function unitCopy(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  if (s === 0) return Float32Array.from(v);
  const inv = 1 / Math.sqrt(s);
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] * inv;
  return out;
}
function edgevecIndex(dim, ef) {
  const config = new edgevec.EdgeVecConfig(dim);
  config.metric = 'l2'; // see above: cosine goes through L2 on unit vectors
  config.m = M;
  config.m0 = 2 * M;
  config.ef_construction = EF_CONSTRUCTION;
  config.ef_search = ef;
  return new edgevec.EdgeVec(config);
}
function buildEdgevecAt(train, dim, ef) {
  const index = edgevecIndex(dim, ef);
  for (let i = 0; i < train.length; i++) {
    // EdgeVec assigns ids from 1; the adapter maps them back to row numbers.
    const id = index.insert(METRIC === 'cosine' ? unitCopy(train[i]) : train[i]);
    if (id !== i + 1) throw new Error(`edgevec assigned id ${id} to row ${i}; expected ${i + 1}`);
  }
  return index;
}
function buildEdgevec({ train, dim }) {
  log(`  [edgevec-f32] build (m=${M}, m0=${2 * M}, ef_construction=${EF_CONSTRUCTION}, metric=${METRIC}, simd=${edgevec.getSimdBackend()})...`);
  const rssBefore = measureRssBytes();
  const t0 = performance.now();
  const index = buildEdgevecAt(train, dim, EF_SEARCH_VALUES[0]);
  const buildMs = performance.now() - t0;
  const rssDelta = rssDeltaBytes(rssBefore, measureRssBytes());
  const memBytes = index.memoryUsage();
  log(`  [edgevec-f32] build: ${(buildMs / 1000).toFixed(1)}s, reported memory: ${formatMB(memBytes)} (rss +${formatMB(rssDelta)}); rebuilt for each further ef`);
  return { index, ef: EF_SEARCH_VALUES[0], train, dim, buildMs, memBytes, memorySource: 'reported', rssDeltaBytes: rssDelta };
}
function makeEdgevecSearcher(built, ef) {
  if (built.ef !== ef) {
    built.index.free();
    built.index = null;
    const t0 = performance.now();
    built.index = buildEdgevecAt(built.train, built.dim, ef);
    built.ef = ef;
    log(`    [edgevec-f32] rebuilt for ef=${ef} in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
  }
  const index = built.index;
  return {
    prepare: (q) => q,
    run: METRIC === 'cosine' ? (q) => index.search(unitCopy(q), K) : (q) => index.search(q, K),
    ids: (raw) => raw.map(r => r.id - 1),
    close() {},
  };
}

// --- Dispatch ---
async function build(config, dataset) {
  const { train, dim } = dataset;
  switch (config.library) {
    case 'pikelet':
      return config.runtime === 'wasm'
        ? await buildPikeletWasm({ train, dim, dtype: config.dtype })
        : buildPikeletNative({ train, dim, dtype: config.dtype });
    case 'usearch': return buildUsearch({ train, dim, dtype: config.dtype });
    case 'usearch-wasm': return await buildUsearchWasm({ train, dim, dtype: config.dtype, wasmPath: config.wasmPath });
    case 'hnswlib': return buildHnswlib({ train, dim });
    case 'edgevec': return buildEdgevec({ train, dim });
  }
}
function makeSearcher(config, built, ef) {
  switch (config.library) {
    case 'pikelet':
      return config.runtime === 'wasm' ? makePikeletWasmSearcher(built, ef) : makePikeletNativeSearcher(built, ef);
    case 'usearch': return makeUsearchSearcher(built, ef, config.searchMode);
    case 'usearch-wasm': return makeUsearchWasmSearcher(built, ef);
    case 'hnswlib': return makeHnswlibSearcher(built, ef);
    case 'edgevec': return makeEdgevecSearcher(built, ef);
  }
  throw new Error(`no searcher for ${config.library}`);
}
function cleanup(config, built) {
  if (config.library === 'pikelet' && config.runtime === 'native') native.pikelet_dispose(built.handle);
  else if (config.library === 'usearch-wasm' && built.runtime && built.handle) {
    const sp = built.runtime.stackSave();
    try {
      const errPtr = built.runtime.stackAlloc(4);
      built.runtime.freeIndex(built.handle, errPtr);
    } finally {
      built.runtime.stackRestore(sp);
    }
  }
  else if (config.library === 'edgevec' && built.index) { built.index.free(); built.index = null; }
  else if (built.index && typeof built.index.dispose === 'function') built.index.dispose();
  if (built.savePath && !built.keepSavePath && fs.existsSync(built.savePath)) fs.unlinkSync(built.savePath);
}

// =====================================================================
// Graph cache
// A built graph is saved once and reused by later runs. Its key covers
// everything the graph depends on: the config, M, ef_construction, the
// metric, the base vectors' digest and the engine's own identity (package
// version and platform, or the WASM binary's sha256), so a changed engine
// rebuilds rather than reusing a graph it did not make. Build time and size
// are recorded when the graph is built and reported from that record.
// =====================================================================
const GRAPH_FORMAT = 'pareto-graph-v1';

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}
function packageRoot(name) {
  let dir = path.dirname(require.resolve(name));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest) && JSON.parse(fs.readFileSync(manifest, 'utf8')).name === name) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no package.json found for ${name}`);
    dir = parent;
  }
}
function packageVersion(name) {
  return JSON.parse(fs.readFileSync(path.join(packageRoot(name), 'package.json'), 'utf8')).version;
}
const engineFingerprints = new Map();
// null when the config's graphs are not cached (the archived native addon).
function engineFingerprint(config) {
  if (engineFingerprints.has(config.label)) return engineFingerprints.get(config.label);
  let fp = null;
  if (config.library === 'pikelet' && config.runtime === 'wasm') {
    const dist = path.join(packageRoot('pikelet-wasm'), 'dist');
    fp = `pikelet-wasm@${packageVersion('pikelet-wasm')} engine.wasm:${sha256File(path.join(dist, 'engine.wasm'))}`
      + ` engine.scalar.wasm:${sha256File(path.join(dist, 'engine.scalar.wasm'))}`;
  } else if (config.library === 'usearch') {
    fp = `usearch@${packageVersion('usearch')} ${process.platform}-${process.arch}`;
  } else if (config.library === 'usearch-wasm') {
    fp = `usearch-wasm ${sha256File(config.wasmPath)}`;
  } else if (config.library === 'edgevec') {
    fp = `edgevec@${packageVersion('edgevec')} ${sha256File(require.resolve('edgevec/edgevec_bg.wasm'))}`;
  } else if (config.library === 'hnswlib' && typeof HierarchicalNSW.prototype.writeIndexSync === 'function') {
    fp = `hnswlib-node@${packageVersion('hnswlib-node')} ${process.platform}-${process.arch}`;
  }
  engineFingerprints.set(config.label, fp);
  return fp;
}
// Identifies the graph a measurement ran on, whether or not it is cached.
function graphIdentity(config, dataset) {
  return crypto.createHash('sha256').update(JSON.stringify({
    format: GRAPH_FORMAT, label: config.label, library: config.library, runtime: config.runtime || null,
    dtype: config.dtype, M, efConstruction: EF_CONSTRUCTION, metric: METRIC,
    trainDigest: dataset.trainDigest, engine: engineFingerprint(config),
  })).digest('hex');
}

const GRAPH_STORES = {
  pikelet: {
    save: (built, file) => fs.writeFileSync(file, built.index.export()),
    load: async (config, file) => ({
      index: await Pikelet.restore(new Uint8Array(fs.readFileSync(file)), { efSearch: EF_SEARCH_VALUES[0] }),
    }),
  },
  usearch: {
    save: (built, file) => fs.copyFileSync(built.savePath, file),
    load: async (config, file, dataset) => ({
      savePath: file, keepSavePath: true, quantization: config.dtype, dim: dataset.dim, metric: usearchMetricValue(),
    }),
  },
  'usearch-wasm': {
    save: (built, file) => fs.writeFileSync(file, Buffer.from(built.runtime.memory().buffer, built.snapshotPtr, built.snapshotBytes)),
    load: async (config, file, dataset) => {
      const runtime = new UsearchWasmRuntime(await loadUsearchWasmModule(config.wasmPath));
      const bytes = fs.readFileSync(file);
      const snapshotPtr = runtime.alloc(bytes.length, 16);
      new Uint8Array(runtime.memory().buffer, snapshotPtr, bytes.length).set(bytes);
      return {
        runtime, handle: 0, snapshotPtr, snapshotBytes: bytes.length, dim: dataset.dim,
        metric: usearchMetricValue(), quantization: USEARCH_WASM_SCALAR[config.dtype], wasmPath: config.wasmPath,
      };
    },
  },
  hnswlib: {
    save: (built, file) => built.index.writeIndexSync(file),
    load: async (config, file, dataset) => {
      const index = new HierarchicalNSW(hnswlibMetricValue(), dataset.dim);
      index.readIndexSync(file);
      return { index };
    },
  },
};

async function getGraph(config, dataset) {
  const key = graphIdentity(config, dataset);
  const store = GRAPH_STORES[config.library];
  if (!GRAPH_CACHE || !store || engineFingerprint(config) == null) {
    return { built: await build(config, dataset), cached: false, key };
  }
  const file = path.join(CACHE_DIR, 'graphs', `${config.label}_${key.slice(0, 16)}.graph`);
  const metaFile = `${file}.json`;
  if (!REBUILD_GRAPHS && fs.existsSync(file) && fs.existsSync(metaFile)) {
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (meta.key === key) {
      log(`  [${config.label}] cached graph ${path.basename(file)} (built ${meta.builtAt}, ${(meta.buildMs / 1000).toFixed(1)}s)`);
      const loaded = await store.load(config, file, dataset);
      return {
        built: { ...loaded, buildMs: meta.buildMs, memBytes: meta.memBytes, memorySource: meta.memorySource,
          wasmHeapBytes: meta.wasmHeapBytes, rssDeltaBytes: meta.rssDeltaBytes },
        cached: true, key,
      };
    }
  }
  const built = await build(config, dataset);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await store.save(built, tmp);
  fs.renameSync(tmp, file);
  fs.writeFileSync(metaFile, JSON.stringify({
    key, label: config.label, engine: engineFingerprint(config), M, efConstruction: EF_CONSTRUCTION, metric: METRIC,
    trainDigest: dataset.trainDigest, buildMs: built.buildMs, memBytes: built.memBytes ?? null,
    memorySource: built.memorySource ?? null, wasmHeapBytes: built.wasmHeapBytes ?? null,
    rssDeltaBytes: built.rssDeltaBytes ?? null, builtAt: new Date().toISOString(),
  }, null, 2) + '\n');
  log(`  [${config.label}] graph saved to ${file}`);
  return { built, cached: false, key };
}

// =====================================================================
// Checkpoints
// Every measured (config, ef) point is appended to a JSONL file. Its key
// covers the protocol, the graph identity, the query and ground-truth sets
// and the machine, so --resume reuses a point only when nothing that
// produced it has changed.
// =====================================================================
const CHECKPOINT_PATH = path.join(CACHE_DIR, 'checkpoints', `pareto_${DATASET}_${METRIC}.jsonl`);
function machineIdentity() {
  const cpus = os.cpus() || [];
  return { hostname: os.hostname(), cpu: cpus[0]?.model || 'unknown', logicalCpus: cpus.length, node: process.version };
}
function pointKey(graphKey, ef, dataset, config) {
  return crypto.createHash('sha256').update(JSON.stringify({
    protocol: PROTOCOL_VERSION, graphKey, ef, k: K,
    // A point measured with the index memory-mapped is not the same
    // measurement as one searched from memory. Older checkpoints carry no
    // mode and match 'view', which is what they measured.
    ...(config.searchMode && config.searchMode !== 'view' ? { searchMode: config.searchMode } : {}), queryDigest: dataset.queryDigest, gtKey: dataset.gtKey,
    warmup: WARMUP_QUERIES, minSeconds: THROUGHPUT_MIN_SECONDS, minReps: MIN_REPS, maxReps: MAX_REPS,
    targetCv: TARGET_CV, machine: machineIdentity(),
  })).digest('hex');
}
function loadCheckpoints() {
  const map = new Map();
  if (!fs.existsSync(CHECKPOINT_PATH)) return map;
  for (const line of fs.readFileSync(CHECKPOINT_PATH, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const rec = JSON.parse(line); if (rec.key) map.set(rec.key, rec); } catch (_) { /* a torn last line */ }
  }
  return map;
}
function appendCheckpoint(rec) {
  fs.mkdirSync(path.dirname(CHECKPOINT_PATH), { recursive: true });
  fs.appendFileSync(CHECKPOINT_PATH, JSON.stringify(rec) + '\n');
}

// =====================================================================
// Sweep driver
// =====================================================================
// One (config, ef) measurement: a validated recall pass that also records
// per-query latency, a determinism check when asked, then throughput.
function measurePoint(config, searcher, dataset, ef, checkDeterminism) {
  const { train, test, gt, trainNorms, queryNorms } = dataset;
  const nq = test.length;
  const n = train.length;
  const prepared = test.map(searcher.prepare);
  for (let i = 0; i < WARMUP_QUERIES; i++) searcher.run(prepared[i % nq]);

  const latencies = new Float64Array(nq);
  let recallSum = 0;
  let idRecallSum = 0;
  let shortResults = 0;
  const sample = checkDeterminism ? [] : null;
  for (let i = 0; i < nq; i++) {
    const st = performance.now();
    const raw = searcher.run(prepared[i]);
    latencies[i] = performance.now() - st;
    const ids = validateResult(searcher.ids(raw), { k: K, n, context: `${config.label} ef=${ef} query ${i}` });
    if (ids.length < K) shortResults++;
    const score = scoreQuery(ids, {
      k: K, truthIds: gt.ids.subarray(i * K, (i + 1) * K), kthDistance: gt.dists[i * K + K - 1],
      metric: METRIC, query: test[i], queryNorm: queryNorms ? queryNorms[i] : undefined, train, trainNorms,
    });
    recallSum += score.recall;
    idRecallSum += score.idRecall;
    if (sample && i < DETERMINISM_SAMPLE) sample.push(ids);
  }
  if (sample) {
    for (let i = 0; i < sample.length; i++) {
      const again = validateResult(searcher.ids(searcher.run(prepared[i])), { k: K, n, context: `${config.label} ef=${ef} repeat ${i}` });
      if (again.length !== sample[i].length || again.some((id, j) => id !== sample[i][j])) {
        throw new Error(`${config.label} ef=${ef}: query ${i} returned different ids on a repeat; recall from one pass would not be reproducible`);
      }
    }
  }

  // Throughput: whole passes, no per-query timer, at least THROUGHPUT_MIN_SECONDS each.
  const reps = [];
  for (;;) {
    let queries = 0;
    let seconds = 0;
    const t0 = performance.now();
    do {
      for (let i = 0; i < nq; i++) searcher.run(prepared[i]);
      queries += nq;
      seconds = (performance.now() - t0) / 1000;
    } while (seconds < THROUGHPUT_MIN_SECONDS);
    reps.push({ qps: queries / seconds, seconds, queries });
    if (reps.length >= MAX_REPS) break;
    if (reps.length >= MIN_REPS) {
      const q = reps.map(r => r.qps);
      if (stddev(q) / mean(q) < TARGET_CV) break;
    }
  }
  const qps = reps.map(r => r.qps);
  const sorted = Array.from(latencies).sort((a, b) => a - b);
  return {
    ef_search: ef,
    recall_mean: recallSum / nq, recall_std: 0,
    id_recall: idRecallSum / nq,
    short_results: shortResults,
    queries: nq,
    qps_mean: mean(qps), qps_std: stddev(qps), qps_cv: stddev(qps) / mean(qps),
    throughput_reps: reps.length,
    mean_latency_ms: mean(Array.from(latencies)),
    p50_mean: percentile(sorted, 0.5), p95_mean: percentile(sorted, 0.95), p99_mean: percentile(sorted, 0.99),
    reps,
  };
}

async function sweepOne(config, dataset, checkpoints) {
  log(`\n${'='.repeat(70)}`);
  log(`Config: ${config.label}`);
  log('='.repeat(70));
  const modeNote = config.searchMode === 'view' ? 'searched memory-mapped (view)'
    : config.searchMode === 'load' ? 'searched loaded into memory'
    : config.library === 'edgevec' ? 'rebuilt per ef (ef_search is fixed at construction in 0.9.0); npm WASM build, no SIMD'
      + (METRIC === 'cosine' ? '; cosine via L2 on unit vectors (its cosine metric returns least-similar rows first in 0.9.0)' : '')
    : null;
  const note = [dataset.notes[config.label], modeNote].filter(Boolean).join('; ') || null;
  if (note) log(`  NOTE: ${note}`);

  const graphKey = graphIdentity(config, dataset);
  const keys = EF_SEARCH_VALUES.map(ef => pointKey(graphKey, ef, dataset, config));
  const resumed = keys.map(key => (RESUME ? checkpoints.get(key) : undefined));
  let graph = null;
  let graphMeta = resumed.find(Boolean)?.graph || null;
  const points = [];
  let determinismChecked = false;

  for (let e = 0; e < EF_SEARCH_VALUES.length; e++) {
    const ef = EF_SEARCH_VALUES[e];
    log(`\n  ef_search=${ef}`);
    if (resumed[e]) {
      points.push(resumed[e].point);
      log(`    resumed: recall=${(resumed[e].point.recall_mean * 100).toFixed(2)}%  qps=${resumed[e].point.qps_mean.toFixed(0)}`);
      continue;
    }
    if (!graph) {
      graph = await getGraph(config, dataset);
      graphMeta = {
        cached: graph.cached, buildMs: graph.built.buildMs, memBytes: graph.built.memBytes ?? null,
        memorySource: graph.built.memorySource ?? null, wasmHeapBytes: graph.built.wasmHeapBytes ?? null,
        rssDeltaBytes: graph.built.rssDeltaBytes ?? null,
      };
    }
    const searcher = makeSearcher(config, graph.built, ef);
    let point;
    try {
      point = measurePoint(config, searcher, dataset, ef, !determinismChecked);
    } finally {
      searcher.close();
    }
    determinismChecked = true;
    log(`    recall=${(point.recall_mean * 100).toFixed(2)}% (id ${(point.id_recall * 100).toFixed(2)}%)`
      + `  qps=${point.qps_mean.toFixed(0)} (cv ${(point.qps_cv * 100).toFixed(1)}%, ${point.throughput_reps} reps)`
      + `  p50=${point.p50_mean.toFixed(3)}ms  p99=${point.p99_mean.toFixed(3)}ms`
      + (point.short_results ? `  short lists: ${point.short_results}` : ''));
    appendCheckpoint({ key: keys[e], label: config.label, ef, graph: graphMeta, point, writtenAt: new Date().toISOString() });
    points.push(point);
  }
  if (graph) cleanup(config, graph.built);

  return {
    label: config.label, library: config.library, runtime: config.runtime || null,
    dtype: config.dtype, tunable: true,
    buildMs: graphMeta.buildMs,
    graphCached: graphMeta.cached,
    graphKey,
    memMB: bytesToMB(graphMeta.memBytes),
    memorySource: graphMeta.memorySource || (graphMeta.memBytes != null ? 'reported' : null),
    wasmHeapMB: bytesToMB(graphMeta.wasmHeapBytes),
    rssDeltaMB: bytesToMB(graphMeta.rssDeltaBytes),
    note,
    params: { M, ef_construction: EF_CONSTRUCTION, K },
    points,
  };
}

// =====================================================================
// Analysis: Pareto frontier + interpolated equal-recall curves
// =====================================================================

// A point dominates another if it has >= recall AND >= qps (and strictly better
// on at least one). The frontier is the set of non-dominated points.
function paretoFrontier(points) {
  const pts = points.map(p => ({ ef_search: p.ef_search, recall: p.recall_mean, qps: p.qps_mean }));
  const frontier = pts.filter(a =>
    !pts.some(b => b !== a && b.recall >= a.recall && b.qps >= a.qps && (b.recall > a.recall || b.qps > a.qps)));
  // Sort along recall for a clean curve.
  return frontier.sort((x, y) => x.recall - y.recall);
}

// Log-linear interpolation of QPS at a target recall along a frontier.
// Returns null if the target falls outside the frontier's recall span.
function qpsAtRecall(frontier, targetRecall) {
  if (frontier.length === 0) return null;
  if (frontier.length === 1) {
    return Math.abs(frontier[0].recall - targetRecall) < 1e-9 ? frontier[0].qps : null;
  }
  const lo = frontier[0].recall, hi = frontier[frontier.length - 1].recall;
  if (targetRecall < lo - 1e-9 || targetRecall > hi + 1e-9) return null;
  for (let i = 1; i < frontier.length; i++) {
    if (frontier[i].recall >= targetRecall) {
      const r0 = frontier[i - 1].recall, r1 = frontier[i].recall;
      const q0 = frontier[i - 1].qps, q1 = frontier[i].qps;
      if (r1 === r0) return Math.max(q0, q1);
      const t = (targetRecall - r0) / (r1 - r0);
      return Math.exp(Math.log(q0) + t * (Math.log(q1) - Math.log(q0))); // log-linear in QPS
    }
  }
  return frontier[frontier.length - 1].qps;
}

function recallSpan(frontier) {
  if (!frontier || frontier.length === 0) return null;
  return { lo: frontier[0].recall, hi: frontier[frontier.length - 1].recall };
}

function evenlySpacedTargets(lo, hi, count = 9) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
  if (hi < lo) return [];
  if (Math.abs(hi - lo) < 1e-9) return [hi];

  const targets = [];
  for (let i = 0; i < count; i++) targets.push(lo + ((hi - lo) * i) / (count - 1));
  return targets;
}

function uniqueSortedTargets(targets) {
  const sorted = targets
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const unique = [];
  for (const target of sorted) {
    if (unique.length === 0 || Math.abs(unique[unique.length - 1] - target) > 1e-9) {
      unique.push(target);
    }
  }
  return unique;
}

function buildRecallTargets(frontiers, labels) {
  const spans = labels.map(label => recallSpan(frontiers[label])).filter(Boolean);
  if (spans.length === 0) return [];

  const unionLo = Math.min(...spans.map(s => s.lo));
  const unionHi = Math.max(...spans.map(s => s.hi));
  const grid = evenlySpacedTargets(unionLo, unionHi);
  const observed = labels.flatMap(label =>
    (frontiers[label] || []).map(point => point.recall)
  );

  return uniqueSortedTargets([...grid, ...observed]);
}

function buildAnalysis(allResults) {
  const sweepable = allResults.filter(r => r.tunable && r.points.length >= 2);
  const frontiers = {};
  for (const r of allResults) frontiers[r.label] = paretoFrontier(r.points);

  // Common recall grid for equal-recall curves. Use the union of frontier
  // ranges so low-ceiling configs do not pin the comparison table; libraries
  // that cannot reach a target are left blank.
  const sweepableLabels = sweepable.map(r => r.label);
  const candidateTargets = buildRecallTargets(frontiers, sweepableLabels);
  const equalRecall = candidateTargets.map(target => {
    const row = { recall: target };
    for (const r of sweepable) row[r.label] = qpsAtRecall(frontiers[r.label], target);
    return row;
  });

  return { frontiers, equalRecall, sweepableLabels };
}

// =====================================================================
// Output writers
// =====================================================================
function writeRawCsv(allResults, p) {
  const rows = [['label', 'library', 'runtime', 'dtype', 'tunable', 'ef_search',
                 'recall', 'recall_std', 'qps', 'qps_std', 'p50_ms', 'p95_ms', 'p99_ms',
                 'build_s', 'memory_mb', 'memory_source', 'wasm_heap_mb', 'rss_delta_mb',
                 'id_recall', 'short_results', 'queries', 'qps_cv', 'throughput_reps', 'graph_cached', 'note']];
  for (const r of allResults) for (const pt of r.points) {
    rows.push([
      r.label, r.library, r.runtime || '', r.dtype, r.tunable, pt.ef_search,
      pt.recall_mean.toFixed(5), pt.recall_std.toFixed(5),
      pt.qps_mean.toFixed(2), pt.qps_std.toFixed(2),
      pt.p50_mean.toFixed(4), pt.p95_mean.toFixed(4), pt.p99_mean.toFixed(4),
      (r.buildMs / 1000).toFixed(3),
      r.memMB == null ? '' : r.memMB.toFixed(2),
      r.memorySource || '',
      r.wasmHeapMB == null ? '' : r.wasmHeapMB.toFixed(2),
      r.rssDeltaMB == null ? '' : r.rssDeltaMB.toFixed(2),
      pt.id_recall.toFixed(5), pt.short_results, pt.queries, pt.qps_cv.toFixed(4), pt.throughput_reps,
      r.graphCached ? 1 : 0, r.note ? `"${r.note.replace(/"/g, "'")}"` : '',
    ]);
  }
  fs.writeFileSync(p, rows.map(r => r.join(',')).join('\n') + '\n');
}

function writeFrontierCsv(frontiers, p) {
  const rows = [['label', 'ef_search', 'recall', 'qps']];
  for (const [label, fr] of Object.entries(frontiers))
    for (const pt of fr) rows.push([label, pt.ef_search, pt.recall.toFixed(5), pt.qps.toFixed(2)]);
  fs.writeFileSync(p, rows.map(r => r.join(',')).join('\n') + '\n');
}

function writeEqualRecallCsv(equalRecall, labels, p) {
  const rows = [['recall', ...labels]];
  for (const row of equalRecall)
    rows.push([row.recall.toFixed(3), ...labels.map(l => (row[l] == null ? '' : row[l].toFixed(2)))]);
  fs.writeFileSync(p, rows.map(r => r.join(',')).join('\n') + '\n');
}

function printFrontierTables(allResults, analysis) {
  log(`\n${'='.repeat(70)}`);
  log('Pareto frontiers (non-dominated QPS-recall points)');
  log('='.repeat(70));
  for (const r of allResults) {
    const fr = analysis.frontiers[r.label];
    log(`\n  ${r.label}`);
    log(`    ${'ef'.padStart(5)}  ${'recall'.padStart(8)}  ${'qps'.padStart(9)}`);
    for (const pt of fr)
      log(`    ${String(pt.ef_search).padStart(5)}  ${(pt.recall * 100).toFixed(2).padStart(7)}%  ${pt.qps.toFixed(0).padStart(9)}`);
  }

  log(`\n${'='.repeat(70)}`);
  log('Interpolated equal-recall QPS (log-linear along each frontier)');
  log('  Blank = recall target outside that library\'s frontier span.');
  log('='.repeat(70));
  const labels = analysis.sweepableLabels;
  log('\n  ' + 'recall'.padStart(7) + labels.map(l => l.padStart(20)).join(''));
  log('  ' + '-'.repeat(7 + labels.length * 20));
  for (const row of analysis.equalRecall) {
    let line = '  ' + `${(row.recall * 100).toFixed(1)}%`.padStart(7);
    for (const l of labels) line += (row[l] == null ? 'n/a' : row[l].toFixed(0)).padStart(20);
    log(line);
  }
}

function writePlot(title) {
  if (!WRITE_PLOT) {
    log('  plot:           skipped (--no-plot)');
    return false;
  }

  const script = path.join(__dirname, 'plot_pareto.py');
  const result = spawnSync('python3', [script, CSV_PATH, title], { encoding: 'utf8' });
  if (result.stdout) {
    for (const line of result.stdout.trim().split(/\r?\n/).filter(Boolean)) log(`  plot:           ${line}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.error || '').toString().trim();
    log(`  plot:           failed${detail ? `: ${detail}` : ''}`);
    return false;
  }
  return fs.existsSync(PNG_PATH);
}

// =====================================================================
// Main
// =====================================================================
async function main() {
  const hdf5Path = resolveDatasetPath(DS.hdf5File);
  const idxImagePath = hdf5Path ? null : resolveDatasetPath(DS.imageFile);
  const basePath = hdf5Path || idxImagePath ? null : resolveDatasetPath(DS.baseFile(N_BASE));
  const queryPath = hdf5Path || idxImagePath ? null : resolveDatasetPath(DS.queryFile);
  const gtPath = hdf5Path || idxImagePath ? null : resolveDatasetPath(DS.gtFile);
  for (const f of [hdf5Path || idxImagePath || basePath, ...(queryPath ? [queryPath] : []), ...(gtPath ? [gtPath] : [])]) {
    if (!fs.existsSync(f)) { log(`Missing file: ${f}`); process.exit(1); }
  }

  const sysInfo = systemInfo();

  log('='.repeat(70));
  log(`Pareto-Frontier Benchmark (${DATASET.toUpperCase()}, ${METRIC})`);
  log('='.repeat(70));
  logSystemInfo(sysInfo);
  log(`Configs: ${CONFIGS.map(c => c.label).join(', ')}`);
  log('\nLoading dataset...');
  // Every query the dataset provides is read, so duplicates can be dropped
  // before the first N_QUERIES unique ones are kept.
  const loaded = hdf5Path
    ? loadHdf5Dataset(hdf5Path, READ_LIMIT, 0)
    : idxImagePath
      ? readIdxImages(idxImagePath, READ_LIMIT, Number.MAX_SAFE_INTEGER)
      : (() => {
        const { vectors: train, dim } = readFvecs(basePath, READ_LIMIT);
        const { vectors: test } = readFvecs(queryPath);
        return { train, test, dim, groundTruth: null };
      })();
  let { train, dim } = loaded;
  const providedQueries = loaded.test.length;
  const preparedTrain = prepareIndexableVectors(train, dim, 'base');
  const preparedTest = prepareIndexableVectors(loaded.test, dim, 'query');
  // Dropping a base row shifts every later id, so a provided neighbour matrix
  // no longer lines up; replacing a zero vector in place does not.
  const baseShifted = preparedTrain.dropped.length > 0;
  train = preparedTrain.vectors;
  if (train.length < K) {
    log(`ERROR: only ${train.length} indexable base vectors remain, fewer than k=${K}.`);
    process.exit(1);
  }
  // Source row of each prepared query (dropped rows removed, replaced rows kept).
  const droppedQueries = new Set(preparedTest.dropped);
  const preparedSource = [];
  for (let i = 0; i < loaded.test.length; i++) if (!droppedQueries.has(i)) preparedSource.push(i);
  const unique = uniqueQueries(preparedTest.vectors, N_QUERIES);
  const test = unique.vectors;
  const querySource = unique.sourceIndex.map(i => preparedSource[i]);
  if (test.length === 0) {
    log('ERROR: no indexable query vectors remain.');
    process.exit(1);
  }
  if (unique.duplicates) log(`  Dropped ${unique.duplicates.toLocaleString()} duplicate query vector(s).`);
  if (test.length < STANDARD_QUERIES) {
    log(`  NOTE: ${test.length.toLocaleString()} queries, under the standard ${STANDARD_QUERIES.toLocaleString()}`
      + (hasArg('queries') ? ' (--queries)' : ` (the dataset provides ${providedQueries.toLocaleString()})`) + '.');
  }

  log(`  Base:    ${train.length.toLocaleString()} vectors, ${dim}D`);
  log(`  Queries: ${test.length.toLocaleString()} unique`);
  log(`  Metric:  ${METRIC}`);
  log(`  k=${K}, M=${M}, ef_construction=${EF_CONSTRUCTION}`);
  log(`  ef_search sweep: [${EF_SEARCH_VALUES.join(', ')}]`);
  log(`  Protocol ${PROTOCOL_VERSION}: warmup ${WARMUP_QUERIES}; throughput >= ${THROUGHPUT_MIN_SECONDS}s per rep, `
    + `${MIN_REPS}-${MAX_REPS} reps until qps cv < ${(TARGET_CV * 100).toFixed(1)}%`);

  const trainDigest = digestVectors(train);
  const queryDigest = digestVectors(test);
  const trainNorms = METRIC === 'cosine' ? Float64Array.from(train, v => Math.sqrt(squaredNorm(v))) : null;
  const queryNorms = METRIC === 'cosine' ? Float64Array.from(test, v => Math.sqrt(squaredNorm(v))) : null;

  // Ground truth: computed here (ids and distances), cached by input digest,
  // and checked against the dataset's own neighbour matrix when it ships one
  // that still lines up (full base, no base vector dropped or replaced).
  const gtKey = groundTruthLib.groundTruthKey({ trainDigest, queryDigest, metric: METRIC, k: K });
  const gtFile = path.join(CACHE_DIR, `gt_${DATASET}_${METRIC}_${gtKey.slice(0, 16)}.bin`);
  let cachedGt = REGENERATE_GT ? null : groundTruthLib.readCache(gtFile, gtKey);
  let gt;
  let verification;
  if (cachedGt) {
    gt = cachedGt.gt;
    verification = cachedGt.meta.verification;
    log(`\nLoaded cached ground truth (${gt.nq.toLocaleString()} queries) from ${gtFile}`);
  } else {
    log(`\nComputing ${METRIC} ground truth (${test.length.toLocaleString()} x ${train.length.toLocaleString()} x ${dim}D) on ${GT_THREADS} threads...`);
    const t0 = performance.now();
    let lastLog = 0;
    gt = await groundTruthLib.computeGroundTruth({
      train, queries: test, dim, metric: METRIC, k: K, threads: GT_THREADS,
      onProgress: (done, total) => {
        const now = performance.now();
        if (now - lastLog > 5000 || done === total) {
          lastLog = now;
          process.stdout.write(`  ${done}/${total} (${((now - t0) / 1000).toFixed(0)}s)\r`);
        }
      },
    });
    log(`\n  Ground truth computed in ${((performance.now() - t0) / 1000).toFixed(1)}s`);
    const usesFullBuiltInBase = !DS.defaultCount || loaded.train.length >= DS.defaultCount;
    const provided = !baseShifted && usesFullBuiltInBase
      ? (loaded.groundTruth || (gtPath ? readIvecs(gtPath) : null))
      : null;
    if (provided) {
      const result = groundTruthLib.verifyAgainstProvided({
        // A zero query replaced by the sentinel has no meaningful provided row.
        gt, provided, sourceIndex: querySource, skipSource: new Set(preparedTest.replaced), train, queries: test, metric: METRIC,
        trainNorms, tieThreshold, exactDistance,
      });
      verification = { against: hdf5Path ? 'hdf5 neighbors' : 'ivecs', ...result };
    } else {
      verification = { against: null, reason: baseShifted ? 'base vectors dropped, so provided ids no longer line up' : 'no provided neighbours for this base' };
    }
    groundTruthLib.writeCache(gtFile, gt, {
      key: gtKey, dataset: DATASET, metric: METRIC, trainDigest, queryDigest, verification,
      computedAt: new Date().toISOString(),
    });
    log(`  Cached ground truth to ${gtFile}`);
  }
  if (verification.against) {
    log(`  Ground truth checked against ${verification.against}: ${verification.mismatched} of ${verification.checked} queries disagree`
      + (verification.skipped ? ` (${verification.skipped} replaced zero queries skipped)` : ''));
    for (const ex of verification.examples || []) log(`    query ${ex.query}: provided id ${ex.providedId} at ${ex.distance} > ${ex.threshold}`);
    if (verification.checked > 0 && verification.mismatched / verification.checked > GT_MISMATCH_TOLERANCE) {
      log(`ERROR: more than ${(GT_MISMATCH_TOLERANCE * 100).toFixed(2)}% of queries disagree with the provided neighbours (--gt-mismatch-tolerance).`);
      process.exit(1);
    }
  } else {
    log(`  Ground truth not checked against provided neighbours: ${verification.reason}`);
  }

  // USearch's float-to-i8 cast scales every vector to unit length before
  // quantizing (cast_to_i8_gt in its index_plugins.hpp), so an "l2sq" int8
  // index ranks by angle. On an L2 dataset whose norms vary, its rows are not
  // an L2 result; they are labelled rather than dropped.
  const notes = {};
  let normCv = null;
  if (METRIC === 'l2') {
    const norms = train.map(v => Math.sqrt(squaredNorm(v)));
    normCv = stddev(norms) / mean(norms);
    if (normCv > 1e-3) {
      for (const c of CONFIGS) {
        if ((c.library === 'usearch' || c.library === 'usearch-wasm') && c.dtype === 'i8') {
          notes[c.label] = `cosine-ranked: USearch's i8 cast normalizes each vector, and base norms vary (cv ${normCv.toFixed(3)}), so this is not an L2 result`;
        }
      }
    }
  }

  const dataset = {
    train, test, dim, gt, trainNorms, queryNorms, trainDigest, queryDigest, gtKey, notes,
  };
  const checkpoints = loadCheckpoints();
  if (RESUME) log(`\nResume: ${checkpoints.size} checkpointed point(s) in ${CHECKPOINT_PATH}`);

  const allResults = [];
  for (const config of CONFIGS) allResults.push(await sweepOne(config, dataset, checkpoints));

  const analysis = buildAnalysis(allResults);

  // Outputs
  fs.writeFileSync(JSON_PATH, JSON.stringify({
    benchmark: `pikelet-pareto-frontier-${DATASET}-${METRIC}`,
    timestamp: new Date().toISOString(),
    dataset: {
      name: DATASET,
      vectors: train.length,
      queries: test.length,
      queriesProvided: providedQueries,
      duplicateQueriesDropped: unique.duplicates,
      trainDigest,
      queryDigest,
      baseNormCv: normCv,
      dim,
      metric: METRIC,
      zeroVectorPolicy: ZERO_VECTOR_POLICY,
      source: hdf5Path || DATA_DIR,
      hdf5File: hdf5Path,
      imageFile: idxImagePath,
      baseFile: basePath,
      queryFile: queryPath,
      groundTruthFile: gtPath,
    },
    memory: {
      note: 'memory_mb is the stable index-size proxy: Pikelet reports logical index bytes, while USearch uses serialized index bytes. hnswlib-node does not expose index size, so memory_mb is null for hnswlib. wasm_heap_mb reports the full WebAssembly heap buffer when available. rss_delta_mb is process RSS growth during build and is approximate/runtime-dependent.',
    },
    system: sysInfo,
    groundTruth: { key: gtKey, file: gtFile, verification, tieRule: 'distance <= kth + max(1e-7, 1e-5*|kth|)' },
    params: {
      K,
      M,
      EF_CONSTRUCTION,
      EF_SEARCH_VALUES,
      PROTOCOL_VERSION,
      WARMUP_QUERIES,
      THROUGHPUT_MIN_SECONDS,
      MIN_REPS,
      MAX_REPS,
      TARGET_CV,
      DETERMINISM_SAMPLE,
      USEARCH_NATIVE_MODE,
      recall: 'one validated pass per ef over every query; tie-aware (distance <= k-th true distance); id_recall is plain id overlap',
      CONFIGS: CONFIGS.map(c => c.label),
    },
    results: allResults,
    frontiers: analysis.frontiers,
    equal_recall: analysis.equalRecall,
    outputs: {
      log: LOG_PATH,
      json: JSON_PATH,
      csv: CSV_PATH,
      frontierCsv: FRONTIER_CSV,
      equalRecallCsv: EQRECALL_CSV,
      plotPng: WRITE_PLOT ? PNG_PATH : null,
    },
  }, null, 2) + '\n');
  writeRawCsv(allResults, CSV_PATH);
  writeFrontierCsv(analysis.frontiers, FRONTIER_CSV);
  writeEqualRecallCsv(analysis.equalRecall, analysis.sweepableLabels, EQRECALL_CSV);
  const plotWritten = writePlot(plotTitle({ train, test, dim }));

  printFrontierTables(allResults, analysis);

  log(`\n${'='.repeat(70)}`);
  log('Outputs:');
  log(`  log:            ${LOG_PATH}`);
  log(`  json:           ${JSON_PATH}`);
  log(`  raw sweep csv:  ${CSV_PATH}`);
  log(`  frontier csv:   ${FRONTIER_CSV}`);
  log(`  equal-recall:   ${EQRECALL_CSV}`);
  log(`  plot png:       ${plotWritten ? PNG_PATH : '(not written)'}`);
  logStream.end();
}

main().catch(e => { console.error(e); process.exit(1); });
