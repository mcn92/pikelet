'use strict';

// node --test benchmarks/engine/lib/bench_eval.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ResultValidationError, validateResult, exactDistance, tieThreshold, scoreQuery, uniqueQueries, digestVectors,
} = require('./bench_eval');
const { computeGroundTruth } = require('./ground_truth');

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000; };
}
function randomVectors(count, dim, seed) {
  const r = rng(seed);
  return Array.from({ length: count }, () => Float32Array.from({ length: dim }, () => r() * 2 - 1));
}

test('validateResult accepts a short list of distinct in-range ids', () => {
  assert.deepEqual(validateResult([3, 1], { k: 10, n: 5, context: 't' }), [3, 1]);
  assert.deepEqual(validateResult(new BigUint64Array([2n]), { k: 10, n: 5, context: 't' }), [2]);
});

test('validateResult rejects duplicates, overlong lists and out-of-range ids', () => {
  assert.throws(() => validateResult([1, 1], { k: 10, n: 5 }), ResultValidationError);
  assert.throws(() => validateResult([0, 1, 2], { k: 2, n: 5 }), ResultValidationError);
  assert.throws(() => validateResult([5], { k: 2, n: 5 }), ResultValidationError);
  assert.throws(() => validateResult([-1], { k: 2, n: 5 }), ResultValidationError);
  assert.throws(() => validateResult([1.5], { k: 2, n: 5 }), ResultValidationError);
  assert.throws(() => validateResult(null, { k: 2, n: 5 }), ResultValidationError);
});

test('scoreQuery counts an equidistant twin as a hit, by distance not id', () => {
  const train = [Float32Array.of(0, 0), Float32Array.of(1, 0), Float32Array.of(1, 0), Float32Array.of(5, 5)];
  const query = Float32Array.of(1, 0);
  // Truth picked rows 1 and 0; row 2 is an exact twin of row 1.
  const kth = exactDistance('l2', query, train[0]);
  const s = scoreQuery([2, 0], { k: 2, truthIds: [1, 0], kthDistance: kth, metric: 'l2', query, train });
  assert.equal(s.recall, 1);
  assert.equal(s.idRecall, 0.5);
  const far = scoreQuery([3, 0], { k: 2, truthIds: [1, 0], kthDistance: kth, metric: 'l2', query, train });
  assert.equal(far.recall, 0.5);
});

test('short lists score their missing slots as misses', () => {
  const train = [Float32Array.of(0), Float32Array.of(1)];
  const s = scoreQuery([0], { k: 2, truthIds: [0, 1], kthDistance: 1, metric: 'l2', query: Float32Array.of(0), train });
  assert.equal(s.recall, 0.5);
});

test('tieThreshold is relative for large distances', () => {
  assert.ok(tieThreshold(1e6) > 1e6 + 1);
  assert.ok(tieThreshold(0) > 0);
});

test('uniqueQueries drops byte-identical duplicates and keeps source order', () => {
  const a = Float32Array.of(1, 2), b = Float32Array.of(3, 4);
  const u = uniqueQueries([a, Float32Array.of(1, 2), b, a], 10);
  assert.equal(u.vectors.length, 2);
  assert.deepEqual(u.sourceIndex, [0, 2]);
  assert.equal(u.duplicates, 2);
  assert.equal(uniqueQueries([a, b], 1).vectors.length, 1);
});

test('digestVectors changes with content and count', () => {
  const a = Float32Array.of(1, 2);
  assert.notEqual(digestVectors([a]), digestVectors([a, a]));
  assert.notEqual(digestVectors([a]), digestVectors([Float32Array.of(1, 3)]));
  assert.equal(digestVectors([a]), digestVectors([Float32Array.of(1, 2)]));
});

for (const metric of ['l2', 'cosine']) {
  test(`parallel ground truth equals a full sort (${metric}), ties by id`, async () => {
    const dim = 8;
    const train = randomVectors(500, dim, 7);
    for (let i = 0; i < 40; i++) train[100 + i] = train[i]; // duplicates create exact ties
    const queries = randomVectors(37, dim, 11);
    const k = 10;
    const gt = await computeGroundTruth({ train, queries, dim, metric, k, threads: 3 });
    const gt1 = await computeGroundTruth({ train, queries, dim, metric, k, threads: 1 });
    assert.deepEqual(gt.ids, gt1.ids);
    for (let q = 0; q < queries.length; q++) {
      // Same float64 arithmetic as the workers: flat Float32 input, norms precomputed.
      const order = train.map((v, i) => ({ i, d: exactDistance(metric, queries[q], v) }))
        .sort((x, y) => x.d - y.d || x.i - y.i).slice(0, k);
      for (let j = 0; j < k; j++) {
        assert.ok(Math.abs(gt.dists[q * k + j] - order[j].d) < 1e-9, `query ${q} rank ${j} distance`);
      }
      assert.ok(Math.abs(gt.dists[q * k + k - 1] - order[k - 1].d) < 1e-9);
    }
  });
}
