// 9b: would an HNSW graph over a local pack's own u8 rows beat today's
// sketch scan + rerank? Measures graph build time, snapshot size/reload,
// recall@10 against exact search over the stored rows, and per-query time.
//   node measure.mjs <pack> <queries.json> [--limit N] [--efc 200]
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { openPack } from 'pikelet-wasm';
import { openPikeletChain } from 'pikelet-wasm/complete/layer-reader.mjs';
import Pikelet from 'pikelet-wasm/hnsw';

const [packPath, queriesPath] = process.argv.slice(2);
const opt = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? Number(process.argv[i + 1]) : dflt; };
const LIMIT = opt('limit', Infinity);
const EFC = opt('efc', 200);
const K = 10;
const log = (...a) => console.log(`[${(performance.now() / 1000).toFixed(1)}s]`, ...a);

const texts = JSON.parse(fs.readFileSync(queriesPath, 'utf8')).map((q) => q.text ?? q);
const chain = await openPikeletChain([packPath]);
const N = Math.min(chain.info().records, LIMIT);
const dim = chain.__head.dim;
const metric = chain.__head.metric;
log(`pack: ${chain.info().records} records, dim ${dim}, ${metric}; using ${N}`);

// --- rows --------------------------------------------------------------
let t = performance.now();
const rows = new Uint8Array(N * dim);
const scales = new Float32Array(N);
const offsets = new Float32Array(N);
const BATCH = 20000;
for (let s = 0; s < N; s += BATCH) {
  const ids = Array.from({ length: Math.min(BATCH, N - s) }, (_, i) => s + i);
  const got = await chain.__fetchRows(ids);
  got.forEach((r, i) => { rows.set(r.row, (s + i) * dim); scales[s + i] = r.scale; offsets[s + i] = r.offset; });
}
log(`read ${N} rows in ${((performance.now() - t) / 1000).toFixed(1)} s`);

// --- query vectors (the pack's own encoder) -----------------------------
const enc = await chain.__head.passageEmbedder();
const qv = [];
t = performance.now();
for (const q of texts) qv.push(Float32Array.from(await enc.embed(q)));
const encMs = (performance.now() - t) / texts.length;
log(`embedded ${texts.length} queries, ${encMs.toFixed(1)} ms each`);
await chain.close();

// --- exact top-10 over the stored rows (ground truth) -------------------
const norms = new Float32Array(N);
for (let i = 0; i < N; i++) {
  let n = 0; const o = i * dim;
  for (let d = 0; d < dim; d++) { const x = rows[o + d] * scales[i] + offsets[i]; n += x * x; }
  norms[i] = Math.sqrt(n);
}
function exact(q) {
  let qn = 0; for (let d = 0; d < dim; d++) qn += q[d] * q[d]; qn = Math.sqrt(qn);
  let qs = 0; for (let d = 0; d < dim; d++) qs += q[d];
  const best = [];
  for (let i = 0; i < N; i++) {
    let dot = 0; const o = i * dim;
    for (let d = 0; d < dim; d++) dot += q[d] * rows[o + d];
    const full = dot * scales[i] + offsets[i] * qs;
    const dist = metric === 'cosine' ? 1 - full / (qn * norms[i] || 1) : 0;
    if (best.length < K || dist < best[best.length - 1][1]) {
      best.push([i, dist]); best.sort((a, b) => a[1] - b[1]); if (best.length > K) best.pop();
    }
  }
  return best.map((b) => b[0]);
}
t = performance.now();
const truth = qv.map(exact);
log(`exact search: ${((performance.now() - t) / qv.length).toFixed(0)} ms/query`);
const recall = (got, i) => got.filter((id) => truth[i].includes(id)).length / K;
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// --- today's path: openPack + vector query (scan + rerank) --------------
if (LIMIT === Infinity) {
  const pack = await openPack(packPath);
  for (let i = 0; i < 20; i++) await pack.query(texts[i], { k: K, retrieval: 'vector', vector: qv[i] }); // stage the scanner
  await new Promise((r) => setTimeout(r, 3000));
  for (let i = 0; i < 20; i++) await pack.query(texts[i], { k: K, retrieval: 'vector', vector: qv[i] });
  const lat = []; let rsum = 0;
  for (let i = 0; i < qv.length; i++) {
    const s = performance.now();
    const { results } = await pack.query(texts[i], { k: K, retrieval: 'vector', vector: qv[i] });
    lat.push(performance.now() - s);
    rsum += recall(results.map((r) => r.id), i);
  }
  log(`SCAN+rerank (openPack, vector given): recall@10 ${(rsum / qv.length).toFixed(4)}, p50 ${pct(lat, 0.5).toFixed(1)} ms, p95 ${pct(lat, 0.95).toFixed(1)} ms`);
  await pack.close();
}

// --- HNSW over the same rows --------------------------------------------
const index = await Pikelet.create({ dim, maxElements: N, metric, quantized: true, M: 16, efConstruction: EFC });
t = performance.now();
const v = new Float32Array(dim);
let lastLog = performance.now();
for (let i = 0; i < N; i++) {
  const o = i * dim;
  for (let d = 0; d < dim; d++) v[d] = rows[o + d] * scales[i] + offsets[i];
  index.add(v);
  if (performance.now() - lastLog > 30000) { log(`  built ${i + 1}/${N}`); lastLog = performance.now(); }
}
const buildS = (performance.now() - t) / 1000;
log(`HNSW build (M16, efC ${EFC}): ${buildS.toFixed(1)} s, ${(N / buildS).toFixed(0)} rows/s`);
t = performance.now();
const snap = index.export();
log(`snapshot: ${(snap.length / 1048576).toFixed(1)} MiB, export ${((performance.now() - t)).toFixed(0)} ms`);
// (the measured run also wrote the snapshot to disk; not needed here)
t = performance.now();
const restored = await Pikelet.create({ dim, maxElements: N, metric, quantized: true, M: 16, efConstruction: EFC });
restored.import(snap);
log(`snapshot reload: ${(performance.now() - t).toFixed(0)} ms`);
restored.dispose();
for (const ef of [64, 128, 256, 512, 1024]) {
  for (let i = 0; i < 20; i++) index.search(qv[i], K, { efSearch: ef });
  const lat = []; let rsum = 0;
  for (let i = 0; i < qv.length; i++) {
    const s = performance.now();
    const res = index.search(qv[i], K, { efSearch: ef });
    lat.push(performance.now() - s);
    rsum += recall(res.map((r) => r.id), i);
  }
  log(`HNSW efSearch ${ef}: recall@10 ${(rsum / qv.length).toFixed(4)}, p50 ${pct(lat, 0.5).toFixed(2)} ms, p95 ${pct(lat, 0.95).toFixed(2)} ms`);
}
index.dispose();
