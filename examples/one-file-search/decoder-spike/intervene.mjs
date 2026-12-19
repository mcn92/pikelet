// Activation interventions for chat.mjs --intervene, on the llama-trace build
// of llama_kernel.cpp (llama_edit_set). A spec list, comma-separated:
//
//   L<layer>H<head><op><value>[@<positions>]     one attention head
//   L<layer>N<neuron><op><value>[@<positions>]   one MLP neuron
//
// <layer>, <head> and <neuron> count from 0; * means all (L*H3 = head 3 of
// every layer, L12H* = all of layer 12's attention, L12N* = its whole MLP).
//
//   *k        scale by k (L12H3*0 ablates the head, L27N432*2 doubles the neuron)
//   =v        set to v (=0 zero-ablates; for a head, every one of its HD values)
//   +v        add v
//   =<dump>[#row]  replace with the values captured in a --trace-raw dump
//   +<dump>[#row]  add them (activation patching / steering): <dump> is the
//             dump's path without extension, e.g. trace-out/a/turn1-prompt;
//             row picks its captured row (default -1, the last; negative
//             counts from the end). A head takes its attention context
//             (the dump's .ctx.f32), a neuron its activation (.acts.f32).
//
// A head is edited at its attention context, the HD values its slice of Wo
// multiplies, so scaling or zeroing it scales or removes exactly that head's
// contribution to the residual stream. A neuron is edited at its SwiGLU
// activation, the down projection's input.
//
// @<positions> limits an edit to the tokens at those cache positions (the
// default is every token): @all, @12, @10-20, @10- (10 onward), @prompt (this
// turn's prompt tokens) or @reply (the forwards that choose reply tokens: the
// prompt's last token and every generated token). An edit at a position also
// changes what later tokens read from it through the KV cache.
import { readFileSync, existsSync } from 'node:fs';

const BIG = 0x7fffffff;
const OPS = { '*': 0, '=': 1, '+': 2 };

export function parseSpecs(text) {
  return text.split(',').map((s) => s.trim()).filter(Boolean).map((spec) => {
    const m = /^L(\d+|\*)([HN])(\d+|\*)([*=+])(.+?)(?:@([a-z0-9-]+))?$/i.exec(spec);
    if (!m) throw new Error(`--intervene: cannot parse ${JSON.stringify(spec)} (expected e.g. L12H3*0, L27N432=5@reply, L5H*=trace-out/a/turn1-prompt)`);
    const [, layer, kind, index, op, value, at = 'all'] = m;
    const num = Number(value);
    const source = Number.isFinite(num) ? null : value;
    if (op === '*' && source) throw new Error(`--intervene ${spec}: * takes a number`);
    if (!/^(all|prompt|reply|\d+|\d+-\d*)$/.test(at)) throw new Error(`--intervene ${spec}: bad position ${JSON.stringify(at)}`);
    return {
      spec, layer: layer === '*' ? -1 : Number(layer), kind: kind.toUpperCase() === 'H' ? 0 : 1,
      index: index === '*' ? -1 : Number(index), op: OPS[op], value: source ? null : num, source, at,
    };
  });
}

// Positions [lo, hi] for an @ part, given this turn's prompt: its first
// position and the position of its last token.
function span(at, win) {
  if (at === 'all') return [0, BIG];
  if (at === 'prompt') return win ? [win.start, win.last] : [0, BIG];
  if (at === 'reply') return win ? [win.last, BIG] : [0, BIG];
  const [a, b] = at.split('-');
  return [Number(a), b === undefined ? Number(a) : b === '' ? BIG : Number(b)];
}

export function createEditor(mod, text) {
  const specs = text ? parseSpecs(text) : [];
  const [, , F, L, H] = [0, 1, 2, 3, 4].map((i) => mod._llama_dim(i));
  const HD = mod._llama_dim(6), QD = H * HD;
  const dumps = new Map();
  function dump(prefix, name) {
    const key = `${prefix}.${name}`;
    if (!dumps.has(key)) {
      const metaFile = `${prefix}.raw.json`, file = `${prefix}.${name}.f32`;
      if (!existsSync(metaFile)) throw new Error(`--intervene: no ${metaFile} (make one with --trace-raw)`);
      if (!existsSync(file)) throw new Error(`--intervene: no ${file} (dumps from before interventions lack .ctx.f32; re-run with --trace-raw)`);
      const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
      const shape = meta.shapes[name];
      if (shape[0] !== L || shape[2] !== (name === 'ctx' ? QD : F)) throw new Error(`--intervene: ${file} is from a different model`);
      const b = readFileSync(file);
      dumps.set(key, { rows: shape[1], data: new Float32Array(b.buffer, b.byteOffset, b.length / 4) });
    }
    return dumps.get(key);
  }

  // One kernel edit per (spec, layer); vectors are copied into the heap once.
  const edits = [];
  for (const s of specs) {
    const count = s.kind === 0 ? H : F;
    if (s.layer >= L) throw new Error(`--intervene ${s.spec}: the model has layers 0-${L - 1}`);
    if (s.index >= count) throw new Error(`--intervene ${s.spec}: the model has ${s.kind === 0 ? 'heads' : 'neurons'} 0-${count - 1}`);
    let src = null, row = -1;
    if (s.source) {
      const [prefix, r] = s.source.split('#');
      src = dump(prefix, s.kind === 0 ? 'ctx' : 'acts');
      row = r === undefined ? -1 : Number(r);
      if (!Number.isInteger(row) || row >= src.rows || row < -src.rows) throw new Error(`--intervene ${s.spec}: the dump has rows 0-${src.rows - 1}`);
      if (row < 0) row += src.rows;
    }
    for (let l = s.layer < 0 ? 0 : s.layer; l <= (s.layer < 0 ? L - 1 : s.layer); l++) {
      let vec = 0;
      if (src) {
        const stride = s.kind === 0 ? QD : F, unit = s.kind === 0 ? HD : 1;
        const base = (l * src.rows + row) * stride + (s.index < 0 ? 0 : s.index * unit);
        const n = s.index < 0 ? stride : unit;
        vec = mod._malloc(4 * n) >>> 0;
        mod.HEAPF32.set(src.data.subarray(base, base + n), vec >>> 2);
      }
      edits.push({ s, l, vec });
    }
  }
  const structs = edits.length ? mod._malloc(32 * edits.length) >>> 0 : 0;

  // Sets the edits for the next forwards; win = { start, last } of the
  // current prompt, for @prompt and @reply.
  function apply(win) {
    if (!edits.length) return;
    const i32 = mod.HEAP32, f32 = mod.HEAPF32;
    edits.forEach(({ s, l, vec }, i) => {
      const o = (structs >>> 2) + 8 * i;
      const [lo, hi] = span(s.at, win);
      i32.set([l, s.kind, s.index, s.op, lo, hi], o);
      f32[o + 6] = s.value ?? 0;
      i32[o + 7] = vec;
    });
    const rc = mod._llama_edit_set(structs, edits.length);
    if (rc) throw new Error(`llama_edit_set ${rc}`);
  }

  // The edits as JSON for traces, with their resolved positions.
  function list(win) {
    return specs.map((s) => {
      const [lo, hi] = span(s.at, win);
      return { spec: s.spec, layer: s.layer, kind: s.kind === 0 ? 'head' : 'neuron', index: s.index,
        op: ['scale', 'set', 'add'][s.op], value: s.value, source: s.source, positions: [lo, hi === BIG ? null : hi] };
    });
  }

  return { active: edits.length > 0, apply, list, specs };
}
