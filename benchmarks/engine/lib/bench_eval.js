'use strict';

// Result validation, recall scoring and query de-duplication for the ANN
// benchmarks. Kept free of benchmark state so it can be tested on its own
// (lib/bench_eval.test.js).

const crypto = require('crypto');

class ResultValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ResultValidationError';
    this.details = details;
  }
}

// An engine's result list must hold at most k distinct integer ids, each a
// row of the indexed base set. Anything else is an engine or adapter defect,
// so it throws rather than being repaired: a duplicate id would otherwise
// count twice toward recall, and an out-of-range id would hide a mapping bug.
// Fewer than k ids is allowed (an index can return short lists at very low
// ef); the caller counts those, and the missing slots score as misses.
function validateResult(ids, { k, n, context = '' }) {
  if (ids == null || typeof ids.length !== 'number') {
    throw new ResultValidationError(`${context}: result is not a list`, { ids });
  }
  if (ids.length > k) {
    throw new ResultValidationError(`${context}: ${ids.length} results for k=${k}`, { count: ids.length, k });
  }
  const seen = new Set();
  const out = new Array(ids.length);
  for (let i = 0; i < ids.length; i++) {
    const id = Number(ids[i]);
    if (!Number.isSafeInteger(id) || id < 0 || id >= n) {
      throw new ResultValidationError(`${context}: result ${i} has id ${String(ids[i])}, outside [0, ${n})`, { id: ids[i], n });
    }
    if (seen.has(id)) {
      throw new ResultValidationError(`${context}: id ${id} returned more than once`, { id });
    }
    seen.add(id);
    out[i] = id;
  }
  return out;
}

function squaredNorm(v) {
  let s = 0;
  for (let d = 0; d < v.length; d++) s += v[d] * v[d];
  return s;
}

// Exact distance in float64, the same formula the ground truth uses, so a
// returned row and a ground-truth row are compared on one scale. l2 is the
// squared Euclidean distance; cosine is 1 - cos. Norms may be passed in to
// avoid recomputing them (Math.sqrt of the squared norm).
function exactDistance(metric, a, b, aNorm, bNorm) {
  if (metric === 'l2') {
    let s = 0;
    for (let d = 0; d < a.length; d++) { const t = a[d] - b[d]; s += t * t; }
    return s;
  }
  let dot = 0;
  for (let d = 0; d < a.length; d++) dot += a[d] * b[d];
  const an = aNorm ?? Math.sqrt(squaredNorm(a));
  const bn = bNorm ?? Math.sqrt(squaredNorm(b));
  return 1 - dot / ((an || 1) * (bn || 1));
}

// A returned row counts as a true neighbor when its exact distance is no
// greater than the k-th ground-truth distance, plus a small tolerance. This is
// ann-benchmarks' rule (they add 1e-3 to the k-th distance): with duplicate
// or equidistant base vectors, the k nearest ids are not unique, and scoring
// by id would mark an equally near twin as a miss. The tolerance here is
// relative, because squared-L2 scales differ by orders of magnitude across
// datasets.
const TIE_RELATIVE = 1e-5;
const TIE_ABSOLUTE = 1e-7;
function tieThreshold(kthDistance) {
  return kthDistance + Math.max(TIE_ABSOLUTE, TIE_RELATIVE * Math.abs(kthDistance));
}

// Scores one query's validated ids against its ground truth. Both scores use
// k as the denominator, so a short list scores its missing slots as misses.
//   recall    distance-based, tie-aware (the reported number)
//   idRecall  plain id overlap, kept for comparison with older results
function scoreQuery(ids, { k, truthIds, kthDistance, metric, query, queryNorm, train, trainNorms }) {
  const truth = new Set(truthIds);
  const threshold = tieThreshold(kthDistance);
  let idHits = 0;
  let hits = 0;
  for (const id of ids) {
    if (truth.has(id)) { idHits++; hits++; continue; }
    const dist = exactDistance(metric, query, train[id], queryNorm, trainNorms ? trainNorms[id] : undefined);
    if (dist <= threshold) hits++;
  }
  return { recall: hits / k, idRecall: idHits / k };
}

function vectorBytes(v) {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

// Drops exact duplicate query vectors (byte-identical), keeping the first
// occurrence, then keeps at most `limit`. Returns the kept vectors and their
// indices in the source, so a provided ground-truth matrix can still be
// lined up for verification.
function uniqueQueries(vectors, limit) {
  const seen = new Set();
  const kept = [];
  const sourceIndex = [];
  let duplicates = 0;
  for (let i = 0; i < vectors.length && kept.length < limit; i++) {
    const h = crypto.createHash('sha1').update(vectorBytes(vectors[i])).digest('hex');
    if (seen.has(h)) { duplicates++; continue; }
    seen.add(h);
    kept.push(vectors[i]);
    sourceIndex.push(i);
  }
  return { vectors: kept, sourceIndex, duplicates };
}

// sha256 over a list of vectors' bytes, in order: identifies a base or query
// set for cache keys.
function digestVectors(vectors) {
  const hash = crypto.createHash('sha256');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(vectors.length, 0);
  hash.update(len);
  for (const v of vectors) hash.update(vectorBytes(v));
  return hash.digest('hex');
}

module.exports = {
  ResultValidationError,
  validateResult,
  exactDistance,
  squaredNorm,
  tieThreshold,
  scoreQuery,
  uniqueQueries,
  digestVectors,
};
