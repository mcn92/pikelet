'use strict';

// Exact k-nearest-neighbour ground truth, computed in parallel and cached.
//
// Each worker scans every base vector for its share of the queries and keeps
// the k nearest in a bounded insertion list (no full sort). Distances are
// float64, with the formula lib/bench_eval.js scores results with, and are
// stored next to the ids so recall can be tie-aware. Ties break by ascending
// id, so the output does not depend on the thread count.
//
// The cache file is keyed by a digest of the base and query bytes, the
// metric and k, so a changed input can never reuse a stale entry; it also
// records how the result was verified against a dataset's own neighbour
// matrix, when the dataset ships one.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const CACHE_FORMAT = 'pikelet-gt-v2';

function flatten(vectors, dim) {
  const sab = new SharedArrayBuffer(vectors.length * dim * 4);
  const flat = new Float32Array(sab);
  for (let i = 0; i < vectors.length; i++) flat.set(vectors[i], i * dim);
  return flat;
}

function normsOf(flat, n, dim) {
  const norms = new Float64Array(new SharedArrayBuffer(n * 8));
  for (let i = 0; i < n; i++) {
    let s = 0;
    const o = i * dim;
    for (let d = 0; d < dim; d++) s += flat[o + d] * flat[o + d];
    norms[i] = Math.sqrt(s);
  }
  return norms;
}

// Worker body: queries [qStart, qEnd) against the whole base.
function runWorker({ train, queries, trainNorms, n, dim, metric, k, qStart, qEnd, outIds, outDists }) {
  const ids = new Int32Array(outIds);
  const dists = new Float64Array(outDists);
  const bestD = new Float64Array(k);
  const bestI = new Int32Array(k);
  for (let q = qStart; q < qEnd; q++) {
    const qo = q * dim;
    let qn = 0;
    if (metric === 'cosine') {
      for (let d = 0; d < dim; d++) qn += queries[qo + d] * queries[qo + d];
      qn = Math.sqrt(qn) || 1;
    }
    let filled = 0;
    for (let i = 0; i < n; i++) {
      const to = i * dim;
      let dist;
      if (metric === 'l2') {
        let s = 0;
        for (let d = 0; d < dim; d++) { const t = queries[qo + d] - train[to + d]; s += t * t; }
        dist = s;
      } else {
        let dot = 0;
        for (let d = 0; d < dim; d++) dot += queries[qo + d] * train[to + d];
        dist = 1 - dot / (qn * (trainNorms[i] || 1));
      }
      // Bounded insertion, ordered by (distance, id). Ids arrive ascending,
      // so an equal distance never displaces an earlier id.
      if (filled < k) {
        let j = filled++;
        while (j > 0 && bestD[j - 1] > dist) { bestD[j] = bestD[j - 1]; bestI[j] = bestI[j - 1]; j--; }
        bestD[j] = dist; bestI[j] = i;
      } else if (dist < bestD[k - 1]) {
        let j = k - 1;
        while (j > 0 && bestD[j - 1] > dist) { bestD[j] = bestD[j - 1]; bestI[j] = bestI[j - 1]; j--; }
        bestD[j] = dist; bestI[j] = i;
      }
    }
    ids.set(bestI, q * k);
    dists.set(bestD, q * k);
    if ((q - qStart + 1) % 50 === 0) parentPort.postMessage({ progress: 50 });
  }
  parentPort.postMessage({ progress: (qEnd - qStart) % 50, done: true });
}

if (!isMainThread && workerData && workerData.__groundTruthWorker) {
  runWorker(workerData);
}

async function computeGroundTruth({ train, queries, dim, metric, k, threads, onProgress }) {
  if (train.length < k) throw new Error(`ground truth needs at least k=${k} base vectors, got ${train.length}`);
  const n = train.length;
  const nq = queries.length;
  const trainFlat = flatten(train, dim);
  const queryFlat = flatten(queries, dim);
  const trainNorms = metric === 'cosine' ? normsOf(trainFlat, n, dim) : new Float64Array(new SharedArrayBuffer(8));
  const outIds = new SharedArrayBuffer(nq * k * 4);
  const outDists = new SharedArrayBuffer(nq * k * 8);
  const workers = Math.max(1, Math.min(threads || os.cpus().length, nq));
  const per = Math.ceil(nq / workers);
  let completed = 0;
  await Promise.all(Array.from({ length: workers }, (_, w) => {
    const qStart = w * per;
    const qEnd = Math.min(nq, qStart + per);
    if (qStart >= qEnd) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const worker = new Worker(__filename, {
        workerData: {
          __groundTruthWorker: true,
          train: trainFlat, queries: queryFlat, trainNorms, n, dim, metric, k, qStart, qEnd, outIds, outDists,
        },
      });
      worker.on('message', (m) => {
        completed += m.progress || 0;
        if (onProgress) onProgress(completed, nq);
        if (m.done) resolve();
      });
      worker.on('error', reject);
      worker.on('exit', (code) => { if (code !== 0) reject(new Error(`ground-truth worker exited with ${code}`)); });
    });
  }));
  return { ids: new Int32Array(outIds.slice(0)), dists: new Float64Array(outDists.slice(0)), nq, k };
}

// Key for a ground-truth computation: everything its output depends on.
function groundTruthKey({ trainDigest, queryDigest, metric, k }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ format: CACHE_FORMAT, trainDigest, queryDigest, metric, k }))
    .digest('hex');
}

function writeCache(filePath, gt, meta) {
  const header = Buffer.from(JSON.stringify({ format: CACHE_FORMAT, ...meta, nq: gt.nq, k: gt.k }), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(header.length, 0);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, Buffer.concat([
    len, header,
    Buffer.from(gt.ids.buffer, gt.ids.byteOffset, gt.ids.byteLength),
    Buffer.from(gt.dists.buffer, gt.dists.byteOffset, gt.dists.byteLength),
  ]));
  fs.renameSync(tmp, filePath);
}

// Returns { gt, meta } or null when the file is absent or was written for
// different inputs.
function readCache(filePath, key) {
  if (!fs.existsSync(filePath)) return null;
  const buf = fs.readFileSync(filePath);
  const headerLen = buf.readUInt32LE(0);
  const meta = JSON.parse(buf.subarray(4, 4 + headerLen).toString('utf8'));
  if (meta.format !== CACHE_FORMAT || meta.key !== key) return null;
  const { nq, k } = meta;
  const idsStart = 4 + headerLen;
  const distStart = idsStart + nq * k * 4;
  if (buf.length !== distStart + nq * k * 8) return null;
  const ids = new Int32Array(buf.buffer.slice(buf.byteOffset + idsStart, buf.byteOffset + distStart));
  const dists = new Float64Array(buf.buffer.slice(buf.byteOffset + distStart, buf.byteOffset + buf.length));
  return { gt: { ids, dists, nq, k }, meta };
}

// Compares computed ground truth with a dataset's own neighbour matrix. A
// provided row agrees when every id in it lies within the tie threshold of
// the computed k-th distance: the provided list may order or pick ties
// differently, but must not hold a row that is actually farther.
function verifyAgainstProvided({ gt, provided, sourceIndex, skipSource, train, queries, metric, trainNorms, tieThreshold, exactDistance }) {
  const { k } = gt;
  let checked = 0;
  let skipped = 0;
  const mismatches = [];
  for (let q = 0; q < gt.nq; q++) {
    if (skipSource && skipSource.has(sourceIndex[q])) { skipped++; continue; }
    const row = provided[sourceIndex[q]];
    if (!row) continue;
    checked++;
    const threshold = tieThreshold(gt.dists[q * k + k - 1]);
    for (let j = 0; j < Math.min(k, row.length); j++) {
      const id = row[j];
      const d = exactDistance(metric, queries[q], train[id], undefined, trainNorms ? trainNorms[id] : undefined);
      if (!(d <= threshold)) { mismatches.push({ query: q, providedId: id, distance: d, threshold }); break; }
    }
  }
  return { checked, skipped, mismatched: mismatches.length, examples: mismatches.slice(0, 5) };
}

module.exports = { computeGroundTruth, groundTruthKey, writeCache, readCache, verifyAgainstProvided, CACHE_FORMAT };
