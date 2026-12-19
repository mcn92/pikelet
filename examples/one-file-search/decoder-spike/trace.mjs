// Inference tracing for chat.mjs --trace, on the llama-trace build of
// llama_kernel.cpp (build.sh). For each traced forward it captures, for the
// last few tokens of the call, every layer's residual stream, attention
// probabilities, per-head contributions and MLP activations, then derives:
//
//   output    the next-token distribution (top tokens, entropy) and the
//             token actually taken next (sampled, or the next prompt token)
//   lens      a logit lens after every layer's attention and MLP: the top
//             tokens and the taken token's probability and rank
//   dla       direct logit attribution of the taken token, and of its margin
//             over the runner-up, to the embedding, each layer's attention
//             and MLP, every head and the top MLP neurons. It linearizes the
//             final RMSNorm at the final residual (each part's share is
//             gamma * part . W_token / rms(final)), so the parts sum to the
//             final logit up to the kernel's int16 rounding (reported as check).
//   heads     per head: what it attends to (top positions with their tokens),
//             attention entropy, sink weight (position 0), output norm, dla
//   norms     residual, attention and MLP output norms per layer
//   contrast  with contrast = [a, b] (token ids): the same attribution for
//             logit(a) - logit(b), whichever token was taken, per layer,
//             per head and the top neurons (with raw, every neuron's share
//             in .contrast.f32 [L][R][F]), to compare a decision across rows
//   watched   with neurons = [[layer, n], ...]: those neurons' activation,
//             dla (and contrast share) on every traced row
//
// Everything is captured after any --intervene edits, so it shows the
// edited model; the JSON records the edits that were active.
//
// Writes one JSON file per traced forward under the trace directory (and,
// with raw, the captured f32 arrays), and prints a summary per token to
// stderr.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function createTracer(mod, blob, { dir, promptRows = 1, raw = false, top = 5, decode, maxctx, edits = () => [], contrast = null, neurons = [] }) {
  const [V, D, F, L, H] = [0, 1, 2, 3, 4].map((i) => mod._llama_dim(i));
  const QD = H * mod._llama_dim(6);
  for (const [l, n] of neurons) if (l >= L || n >= F) throw new Error(`trace: no neuron L${l}N${n} (layers 0-${L - 1}, neurons 0-${F - 1})`);
  const R = Math.max(1, promptRows);
  const f32 = (n) => {
    const p = mod._malloc(4 * n) >>> 0;
    if (!p) throw new Error(`trace: could not allocate ${(4 * n / 2 ** 20).toFixed(0)} MiB`);
    return p;
  };
  const slots = 1 + 4 * L;
  const buf = {
    resid: f32(slots * R * D),
    att: f32(L * H * R * maxctx),
    heads: f32(L * R * H * D),
    acts: f32(L * R * F),
    ctx: f32(L * R * QD),
  };
  const nLens = 1 + 2 * L;
  const lensIn = f32(nLens * D), lensOut = f32(nLens * V);
  const vecC = f32(D), vecCOut = f32(F);
  const contrastAll = new Float32Array(L * R * F);
  const vecA = f32(Math.max(D, F)), vecB = f32(Math.max(D, F)), vecU = f32(D), vecOut = f32(Math.max(D, F));
  const gammaPtr = f32(D);
  const eps = mod._llama_final_norm(blob, gammaPtr);
  const gamma = Float32Array.from(mod.HEAPF32.subarray(gammaPtr >>> 2, (gammaPtr >>> 2) + D));
  mkdirSync(dir, { recursive: true });
  let rowsNow = 0;

  // Rows to capture on the next llama_forward call (0 = none).
  function setRows(rows) {
    rowsNow = Math.min(rows, R);
    const rc = mod._llama_trace_set(buf.resid, buf.att, buf.heads, buf.acts, buf.ctx, rowsNow, maxctx);
    if (rc) throw new Error(`llama_trace_set ${rc}`);
  }

  const heap = () => mod.HEAPF32;
  const view = (ptr, off, n) => heap().subarray((ptr >>> 2) + off, (ptr >>> 2) + off + n);
  const tok = (id) => decode(id);
  const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
  const norm = (a) => Math.sqrt(dot(a, a));
  function softmaxStats(logits, target, k) {
    let mx = -Infinity;
    for (let i = 0; i < logits.length; i++) if (logits[i] > mx) mx = logits[i];
    let sum = 0;
    for (let i = 0; i < logits.length; i++) sum += Math.exp(logits[i] - mx);
    const lse = mx + Math.log(sum);
    let ent = 0, rank = 0;
    const tl = target >= 0 ? logits[target] : -Infinity;
    const best = [];
    for (let i = 0; i < logits.length; i++) {
      const lp = logits[i] - lse;
      const p = Math.exp(lp);
      if (p > 0) ent -= p * lp;
      if (logits[i] > tl) rank++;
      if (best.length < k || logits[i] > best[best.length - 1][1]) {
        best.push([i, logits[i]]);
        best.sort((a, b) => b[1] - a[1]);
        if (best.length > k) best.pop();
      }
    }
    return {
      entropyBits: ent / Math.LN2,
      top: best.map(([id, l]) => ({ id, text: tok(id), p: Math.exp(l - lse), logit: l })),
      target: target >= 0 ? { p: Math.exp(tl - lse), logit: tl, rank } : null,
    };
  }
  function headRow(id, out) {
    const n = mod._llama_weight_row(blob, 0, 8, id, out);
    if (n !== D) throw new Error(`llama_weight_row ${n}`);
    return Float32Array.from(view(out, 0, D));
  }

  // Analyzes the forward just run. positions[r]: the cache position of
  // captured row r; targets[r]: the token taken after it (-1 if none);
  // ctx: token ids by cache position (for naming attended positions).
  function analyze({ label, positions, targets, ctx }) {
    const t0 = performance.now();
    const rows = [];
    const Rn = rowsNow;
    for (let r = 0; r < Rn; r++) {
      const pos = positions[r];
      const resid = (slot) => view(buf.resid, (slot * Rn + r) * D, D);
      // Logit lens over the embedding, then each layer's resid_mid and resid_post.
      const lensRows = [0];
      for (let l = 0; l < L; l++) lensRows.push(1 + 4 * l + 1, 1 + 4 * l + 3);
      lensRows.forEach((slot, i) => heap().set(resid(slot), (lensIn >>> 2) + i * D));
      if (mod._llama_lens(blob, lensIn, nLens, lensOut)) throw new Error('llama_lens');
      const lensAt = (i) => view(lensOut, i * V, V);
      const fin = softmaxStats(lensAt(nLens - 1), -1, 10);
      const target = targets[r] >= 0 ? targets[r] : fin.top[0].id;
      const output = softmaxStats(lensAt(nLens - 1), target, 10);
      const alt = output.top.find((t) => t.id !== target);
      const lens = { embed: null, mid: [], post: [] };
      for (let i = 0; i < nLens; i++) {
        const s = softmaxStats(lensAt(i), target, top);
        const e = { top: s.top.map(({ text, p }) => ({ text, p })), pTarget: s.target.p, rankTarget: s.target.rank, entropyBits: s.entropyBits };
        if (i === 0) lens.embed = e;
        else (i % 2 === 1 ? lens.mid : lens.post).push({ layer: (i - 1) >> 1, ...e });
      }
      // Direct logit attribution, linearized at the final residual.
      const xf = resid(slots - 1);
      const rms = Math.sqrt(dot(xf, xf) / D + eps);
      const wt = headRow(target, vecA), wa = alt ? headRow(alt.id, vecB) : new Float32Array(D);
      const u = new Float32Array(D), ud = new Float32Array(D);
      for (let d = 0; d < D; d++) { u[d] = gamma[d] * wt[d] / rms; ud[d] = gamma[d] * (wt[d] - wa[d]) / rms; }
      const embed = resid(0);
      const dla = { embed: dot(embed, u), embedMargin: dot(embed, ud), sum: 0, finalLogit: output.target.logit };
      dla.sum = dla.embed;
      heap().set(u, vecU >>> 2);
      const layers = [];
      const watched = [];
      let uc = null, con = null;
      if (contrast) {
        const ca = headRow(contrast[0], vecA), cb = headRow(contrast[1], vecB);
        uc = new Float32Array(D);
        for (let d = 0; d < D; d++) uc[d] = gamma[d] * (ca[d] - cb[d]) / rms;
        const fl = lensAt(nLens - 1);
        con = { a: { id: contrast[0], text: tok(contrast[0]) }, b: { id: contrast[1], text: tok(contrast[1]) },
          logitDiff: fl[contrast[0]] - fl[contrast[1]], embed: dot(embed, uc), sum: dot(embed, uc), layers: [] };
        heap().set(uc, vecC >>> 2);
      }
      for (let l = 0; l < L; l++) {
        const attnOut = resid(1 + 4 * l), mlpOut = resid(1 + 4 * l + 2), post = resid(1 + 4 * l + 3);
        const la = dot(attnOut, u), lm = dot(mlpOut, u);
        dla.sum += la + lm;
        const heads = [];
        for (let h = 0; h < H; h++) {
          const c = view(buf.heads, ((l * Rn + r) * H + h) * D, D);
          const n = pos + 1;
          const a = view(buf.att, ((l * H + h) * Rn + r) * maxctx, n);
          let ent = 0;
          const best = [];
          for (let j = 0; j < n; j++) {
            const w = a[j];
            if (w > 0) ent -= w * Math.log2(w);
            if (best.length < top || w > best[best.length - 1][1]) {
              best.push([j, w]); best.sort((x, y) => y[1] - x[1]); if (best.length > top) best.pop();
            }
          }
          heads.push({
            head: h, dla: dot(c, u), dlaMargin: dot(c, ud), norm: norm(c), entropyBits: ent, sink: a[0],
            attends: best.map(([j, w]) => ({ pos: j, text: tok(ctx[j]), w })),
          });
        }
        // Neurons: activation times the down projection's push along u.
        if (mod._llama_project_t(blob, l, 6, vecU, vecOut) !== F) throw new Error('llama_project_t');
        const g = view(vecOut, 0, F), act = view(buf.acts, (l * Rn + r) * F, F);
        const cand = [];
        for (let n = 0; n < F; n++) {
          const v = act[n] * g[n];
          if (cand.length < top * 2 || Math.abs(v) > Math.abs(cand[cand.length - 1].dla)) {
            cand.push({ neuron: n, act: act[n], dla: v });
            cand.sort((x, y) => Math.abs(y.dla) - Math.abs(x.dla));
            if (cand.length > top * 2) cand.pop();
          }
        }
        if (contrast) {
          if (mod._llama_project_t(blob, l, 6, vecC, vecCOut) !== F) throw new Error('llama_project_t');
          const gc = view(vecCOut, 0, F);
          const all = contrastAll.subarray((l * Rn + r) * F, (l * Rn + r + 1) * F);
          const ncand = [];
          for (let n = 0; n < F; n++) {
            const v = act[n] * gc[n];
            all[n] = v;
            if (ncand.length < top * 2 || Math.abs(v) > Math.abs(ncand[ncand.length - 1].c)) {
              ncand.push({ neuron: n, act: act[n], c: v });
              ncand.sort((x, y) => Math.abs(y.c) - Math.abs(x.c));
              if (ncand.length > top * 2) ncand.pop();
            }
          }
          const ca = dot(attnOut, uc), cm = dot(mlpOut, uc);
          con.sum += ca + cm;
          con.layers.push({ layer: l, attn: ca, mlp: cm,
            heads: Array.from({ length: H }, (_, h) => dot(view(buf.heads, ((l * Rn + r) * H + h) * D, D), uc)), neurons: ncand });
        }
        layers.push({
          layer: l, normResid: norm(post), normAttn: norm(attnOut), normMlp: norm(mlpOut),
          dlaAttn: la, dlaMlp: lm, dlaAttnMargin: dot(attnOut, ud), dlaMlpMargin: dot(mlpOut, ud),
          heads, neurons: cand,
        });
        for (const [wl, wn] of neurons) if (wl === l) watched.push({ layer: l, neuron: wn, act: act[wn], dla: act[wn] * g[wn],
          ...(contrast ? { contrast: contrastAll[(l * Rn + r) * F + wn] } : {}) });
      }
      rows.push({
        pos, input: { id: ctx[pos], text: tok(ctx[pos]) }, target: { id: target, text: tok(target), ...output.target },
        runnerUp: alt ? { id: alt.id, text: alt.text, p: alt.p, logit: alt.logit } : null,
        entropyBits: output.entropyBits, top: output.top, lens, dla, layers, ...(con ? { contrast: con } : {}), ...(neurons.length ? { watched } : {}),
      });
    }
    const ms = performance.now() - t0;
    const file = path.join(dir, `${label}.json`);
    writeFileSync(file, JSON.stringify({ label, model: { V, D, F, L, H }, interventions: edits(), analyzeMs: Math.round(ms), rows }));
    if (raw) {
      const dump = (name, ptr, n) => writeFileSync(path.join(dir, `${label}.${name}.f32`), Buffer.from(view(ptr, 0, n).slice().buffer));
      dump('resid', buf.resid, slots * Rn * D);
      dump('heads', buf.heads, L * Rn * H * D);
      dump('acts', buf.acts, L * Rn * F);
      dump('ctx', buf.ctx, L * Rn * QD);
      if (contrast) writeFileSync(path.join(dir, `${label}.contrast.f32`), Buffer.from(contrastAll.slice(0, L * Rn * F).buffer));
      dump('att', buf.att, L * H * Rn * maxctx);
      writeFileSync(path.join(dir, `${label}.raw.json`), JSON.stringify({
        rows: Rn, positions,
        shapes: { resid: [slots, Rn, D], heads: [L, Rn, H, D], acts: [L, Rn, F], ctx: [L, Rn, QD], att: [L, H, Rn, maxctx] },
        headDim: QD / H,
        residSlots: 'slot 0 embeddings; layer l: 1+4l attn_out, 2+4l resid_mid, 3+4l mlp_out, 4+4l resid_post',
        att: 'row r covers keys 0..positions[r]; the rest is stale',
        ctx: 'attention context (the Wo input); head h is ctx[h*headDim .. (h+1)*headDim)',
      }));
    }
    for (const row of rows) printRow(row, ms / rows.length);
    return rows;
  }

  const q = (s) => JSON.stringify(s);
  const f = (x, d = 2) => (x >= 0 ? '+' : '') + x.toFixed(d);
  function printRow(row, ms) {
    const w = (s) => process.stderr.write(s + '\n');
    const t = row.target;
    w(`\n┌ pos ${row.pos} after ${q(row.input.text)} → ${q(t.text)} p=${t.p.toFixed(3)} rank ${t.rank} logit ${t.logit.toFixed(2)}`
      + `  entropy ${row.entropyBits.toFixed(2)} bits  (${ms.toFixed(0)} ms)`);
    const active = edits();
    if (active.length) w(`│ interventions: ${active.map((e) => e.spec).join(', ')}`);
    w(`│ top: ${row.top.slice(0, 6).map((x) => `${q(x.text)} ${x.p.toFixed(3)}`).join('  ')}`);
    const first = row.lens.post.find((e, i, a) => e.rankTarget === 0 && a.slice(i).every((x) => x.rankTarget === 0));
    w(`│ lens (after each layer: top token, p of ${q(t.text)}): `
      + row.lens.post.map((e) => `L${e.layer}:${q(e.top[0].text)}${e.pTarget >= 0.01 ? `/${e.pTarget.toFixed(2)}` : ''}`).join(' '));
    w(`│   ${q(t.text)} is top-1 for good from ${first ? `layer ${first.layer}` : 'the final layer only'}`);
    w(`│ dla: embed ${f(row.dla.embed)}, parts sum ${row.dla.sum.toFixed(2)} vs logit ${row.dla.finalLogit.toFixed(2)}`
      + (row.runnerUp ? `; margin over ${q(row.runnerUp.text)} (${row.runnerUp.p.toFixed(3)})` : ''));
    const byLayer = [...row.layers].sort((a, b) => Math.abs(b.dlaAttn) + Math.abs(b.dlaMlp) - Math.abs(a.dlaAttn) - Math.abs(a.dlaMlp)).slice(0, top);
    w(`│   layers: ${byLayer.map((l) => `L${l.layer} attn ${f(l.dlaAttn)} mlp ${f(l.dlaMlp)}`).join(' | ')}`);
    const heads = row.layers.flatMap((l) => l.heads.map((h) => ({ l: l.layer, ...h })))
      .sort((a, b) => Math.abs(b.dla) - Math.abs(a.dla)).slice(0, top);
    for (const h of heads) {
      w(`│   L${h.l}H${h.head} dla ${f(h.dla)} margin ${f(h.dlaMargin)} ent ${h.entropyBits.toFixed(1)}b sink ${h.sink.toFixed(2)} → `
        + h.attends.slice(0, 4).map((a) => `[${a.pos}]${q(a.text)} ${a.w.toFixed(2)}`).join(' '));
    }
    const neurons = row.layers.flatMap((l) => l.neurons.map((n) => ({ l: l.layer, ...n })))
      .sort((a, b) => Math.abs(b.dla) - Math.abs(a.dla)).slice(0, top);
    w(`│   neurons: ${neurons.map((n) => `L${n.l}#${n.neuron} act ${n.act.toFixed(2)} dla ${f(n.dla)}`).join(' | ')}`);
    if (row.contrast) {
      const c = row.contrast;
      w(`│ contrast ${q(c.a.text)} − ${q(c.b.text)}: logit diff ${c.logitDiff.toFixed(2)} (parts ${c.sum.toFixed(2)})`);
      const ch = c.layers.flatMap((l) => l.heads.map((v, h) => ({ l: l.layer, h, v }))).sort((a, b) => Math.abs(b.v) - Math.abs(a.v)).slice(0, top);
      w(`│   heads: ${ch.map((x) => `L${x.l}H${x.h} ${f(x.v)}`).join(' | ')}`);
      const cn = c.layers.flatMap((l) => l.neurons.map((n) => ({ l: l.layer, ...n }))).sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, top);
      w(`│   neurons: ${cn.map((n) => `L${n.l}#${n.neuron} act ${n.act.toFixed(1)} ${f(n.c)}`).join(' | ')}`);
    }
    w('└');
  }

  return { setRows, analyze, rows: R };
}
