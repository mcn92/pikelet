// Chat with a SmolLM2 or Qwen3 blob on the threaded kernel (llama-mt.mjs).
//
//   node chat.mjs [--model smollm2-1.7b|qwen3-1.7b] [--threads n] [--temp t]
//                 [--seed s] [--pack file.pikelet] [--k 3]
//                 [--style answer|discuss] [--names-check on|off] [--think]
//                 [--trace [--trace-dir d] [--trace-prompt-rows n] [--trace-top n] [--trace-raw]]
//                 [--intervene spec[,spec...]]... [--trace-at positions] [--token-log file]
//                 ["question"]
//
// With a question, answers it and exits; without, a conversation on stdin
// (empty line or Ctrl-D ends it). The conversation stays in the KV cache, so
// each turn feeds only its new tokens. --temp 0 (the default) is greedy;
// above 0, tokens are sampled from the top-p 0.9 set with a seeded generator,
// so a run is repeatable. Needs <model>-u8.bin and llama-tokenizer/<model>.json
// (export_llama.py).
//
// With --pack, each question is answered from the pack's top k passages
// (hybrid search) under rag_ref.py's grounded prompt, and stands alone: the
// cache is cleared between questions, since three passages take about 500 of
// the 2,048 positions on the wiki pack and can fill most of them on a pack
// with long records (a prompt that would pass 2,048 stops with an error;
// lower --k). --style answer (the default) is rag_score.mjs's short-answer
// prompt, for fact questions; --style discuss is for open questions ("what
// does Mill say about...", "can something have meaning without a
// purpose?"): a short paragraph drawn only from the passages, citing them as
// [1], [2], declining only when none of them bears on the question; it
// defaults to the top 5 passages. A question in today's words often misses
// older texts that put the same idea differently ("purpose" vs "final
// causes", "an end"), so --style discuss first has the model write three
// search queries in the vocabulary the documents' authors would use; the
// question and the three are searched, and their results are merged in rank
// order (each query's first hit, then each one's second, ...), duplicates
// dropped. The rewrites only steer the search: the answer is still asked
// for from the passages alone. Qwen3-1.7B's rewrites mostly paraphrase the
// question rather than switch to the authors' terms, so --queries "a|b|c",
// giving the extra searches yourself, usually finds more; --expand off
// skips them. Before generating, the names check from
// rag_score.mjs runs: if a name or number in the question (a capitalized
// word after the first, or a word with a digit) is in none of the passages,
// the reply is "Not in the pack" without running the model. It is on by
// default for SmolLM2 and off for Qwen3, which declines on its own (on the
// pack QA set the check only turned two of its correct answers into declines).
//
// --trace runs the llama-trace build (build.sh) and, for the prompt's last
// token and every generated token, prints what the model did to stderr and
// writes it to JSON under --trace-dir (default trace-out/<time>): the
// next-token distribution, a logit lens after every layer's attention and
// MLP, direct logit attribution of the chosen token (and of its margin over
// the runner-up) to every layer, head and the top MLP neurons, what each
// head attends to, and residual norms; trace.mjs has the details.
// --trace-prompt-rows n traces the prompt's last n tokens (each against the
// prompt token that follows it); --trace-top n sets how many heads, neurons
// and lens tokens are kept (default 5); --trace-raw also dumps the captured
// f32 arrays (about 9 MB per token on a 1.7B model). Tracing costs about a
// second or more per token.
//
// --intervene (repeatable; also on the llama-trace build, with or without
// --trace) edits the model while it runs: scale, zero, set or add to
// individual attention heads' outputs and MLP neurons' activations, or
// replace them with the values a --trace-raw dump captured (activation
// patching), at every token or only at chosen positions. L12H3*0 ablates
// layer 12's head 3; L27N432=5@reply holds a neuron at 5 while the reply is
// chosen; L*H5*0 removes head 5 everywhere; L14H*=trace-out/a/turn1-prompt
// patches in layer 14's attention from another prompt's last token.
// intervene.mjs has the full syntax. With --trace, everything traced is the
// edited model, and each JSON lists the edits.
//
// --trace-at 1200,1263-1270 traces only the forwards run at those cache
// positions (a forward at position p chooses the token at p + 1), so a long
// reply can be traced, or dumped with --trace-raw, at a few points.
// --force P=token writes token (its text, with \n escapes, or #id) at
// cache position P instead of the sampled one; the sample is still drawn,
// so later sampling uses the same random stream. Repeatable.
// --trace-contrast "a|b" adds to each trace the attribution of
// logit(a) - logit(b) (token texts, with \n escapes, or #id) to every layer,
// head and neuron, whichever token was taken.
// --trace-neurons L21N4747,L27N3432 records those neurons' activation and
// attribution on every traced token (without the raw dumps).
// --max-new n caps a reply at n tokens (default 512, or 1,536 with --think).
// --token-log file writes one JSON line per generated token without
// tracing: n, pos (the cache position the token occupies; the forward at
// pos - 1 chose it), id, text, p (its probability) and pThinkEnd (that of
// </think>, Qwen3 only), to find the positions to trace or edit.
//
// Qwen3 (a model name starting with "qwen") gets its chat template with
// thinking off: no default system prompt, and an empty <think></think> block
// opening each reply. Earlier replies keep that block in the cache, where
// the template would drop it from the history; this only matters in long
// conversations. --think (Qwen3 only) lets it reason in a <think> section,
// printed as it goes, before answering; the context grows to 4,096
// positions (about 2.9 GB of wasm memory with the 1.7B blob) and a reply to
// 1,536 tokens to make room.
import os from 'node:os';
import readline from 'node:readline';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createBpeFromJson } from './bpe.mjs';
import { loadBlob } from './load_blob.mjs';
import { openPikeletFile } from '../../../packages/pikelet-wasm/complete/index.node.mjs';
import { createTracer } from './trace.mjs';
import { createEditor } from './intervene.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const [, value] = args.splice(i, 2);
  return value;
};
const NAME = opt('model', 'smollm2-1.7b');
const THREADS = Number(opt('threads', Math.min(6, Math.max(1, os.availableParallelism() - 2))));
const TEMP = Number(opt('temp', 0));
let seed = Number(opt('seed', 1)) >>> 0;
const PACK = opt('pack', null);
const STYLE = opt('style', 'answer');
if (STYLE !== 'answer' && STYLE !== 'discuss') throw new Error(`--style must be answer or discuss, got ${STYLE}`);
const K = Number(opt('k', STYLE === 'discuss' ? 5 : 3));
const QUERIES = opt('queries', null);
const EXPAND = QUERIES !== null || opt('expand', STYLE === 'discuss' ? 'on' : 'off') === 'on';
const EXPAND_SYSTEM = 'Write three short search queries for finding passages, in a collection of documents that may be '
  + 'old or technical, that bear on the question. Do not repeat the question in other words: name the underlying '
  + 'ideas, in the terms the documents\' authors would use, each query from a different angle. One query per line, '
  + 'nothing else.\n\nExample question: Is it ever okay to lie?\nExample queries:\nwhether deceit can be just\n'
  + 'the duty of truthfulness and keeping promises\na falsehood told to a friend for his good';
const QWEN = /^qwen/i.test(NAME);
const NAMES_CHECK = opt('names-check', QWEN ? 'off' : 'on') === 'on';
const THINK = args.includes('--think') && !!args.splice(args.indexOf('--think'), 1);
const TRACE_DIR = opt('trace-dir', null);
const TRACE_ROWS = Number(opt('trace-prompt-rows', 1));
const TRACE_TOP = Number(opt('trace-top', 5));
const TRACE_RAW = args.includes('--trace-raw') && !!args.splice(args.indexOf('--trace-raw'), 1);
const TRACE_AT = opt('trace-at', null);
const TOKEN_LOG = opt('token-log', null);
const FORCE_ARGS = [];
for (let s; (s = opt('force', null)) !== null;) FORCE_ARGS.push(s);
const CONTRAST_ARG = opt('trace-contrast', null);
const WATCH_ARG = opt('trace-neurons', null);
const WATCH = WATCH_ARG === null ? [] : WATCH_ARG.split(',').map((s) => {
  const m = /^L(\d+)N(\d+)$/.exec(s.trim());
  if (!m) throw new Error(`--trace-neurons: expected L<layer>N<neuron>, got ${JSON.stringify(s)}`);
  return [Number(m[1]), Number(m[2])];
});
const INTERVENE = [];
for (let s; (s = opt('intervene', null)) !== null;) INTERVENE.push(s);
const TRACE = (args.includes('--trace') && !!args.splice(args.indexOf('--trace'), 1)) || TRACE_DIR !== null || TRACE_RAW || TRACE_AT !== null || CONTRAST_ARG !== null || WATCH_ARG !== null;
// --trace-at: a predicate on cache positions (null = trace every forward).
const traceAt = TRACE_AT === null ? null : (() => {
  const spans = TRACE_AT.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const m = /^(\d+)(?:-(\d*))?$/.exec(s);
    if (!m) throw new Error(`--trace-at: bad position ${JSON.stringify(s)}`);
    return [Number(m[1]), m[2] === undefined ? Number(m[1]) : m[2] === '' ? Infinity : Number(m[2])];
  });
  return (p) => spans.some(([a, b]) => p >= a && p <= b);
})();
if (!Number.isInteger(TRACE_ROWS) || TRACE_ROWS < 1 || TRACE_ROWS > 256) throw new Error('--trace-prompt-rows must be 1 to 256');
if (!Number.isInteger(TRACE_TOP) || TRACE_TOP < 1) throw new Error('--trace-top must be a positive integer');
const MAX_NEW_ARG = opt('max-new', null);
const MAX_NEW = MAX_NEW_ARG === null ? null : Number(MAX_NEW_ARG);
if (MAX_NEW !== null && (!Number.isInteger(MAX_NEW) || MAX_NEW < 1)) throw new Error('--max-new must be a positive integer');
const question = args.join(' ').trim();
if (THINK && !QWEN) throw new Error('--think needs a Qwen3 model');
const MAXCTX = THINK ? 4096 : 2048, MAXNEW = MAX_NEW ?? (THINK ? 1536 : 512);
const SYSTEM = QWEN ? null : 'You are a helpful AI assistant named SmolLM, trained by Hugging Face';
const NO_THINK = `<|im_start|>assistant\n${QWEN ? '<think>\n\n</think>\n\n' : ''}`;
const ASSISTANT = THINK ? '<|im_start|>assistant\n' : NO_THINK;
const RAG_SYSTEM = STYLE === 'discuss'
  ? 'Answer the question using only the passages below. The question may be open-ended: bring together what the '
    + 'passages say that bears on it, in one short paragraph, and cite the passages you use by number, like [2]. '
    + 'Do not add facts or ideas that are not in the passages. Where the passages only partly answer the question, '
    + 'say what they do and do not settle. If no passage bears on the question at all, reply exactly: Not in the passages.'
  : 'Answer the question using only the passages below. Reply with a short answer taken from the passages. '
  + 'If the passages do not contain the answer, reply exactly: Not in the passages.';
if (!Number.isInteger(K) || K < 1) throw new Error(`--k must be a positive integer, got ${K}`);
const pack = PACK ? await openPikeletFile(PACK) : null;
const toks = (s) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const names = (q) => toks(q).filter((t, i) => /\p{N}/u.test(t) || (i > 0 && /^\p{Lu}/u.test(t)));

const HERE = new URL('.', import.meta.url);
const tokJson = JSON.parse(readFileSync(new URL(`llama-tokenizer/${NAME}.json`, HERE), 'utf8'));
const bpe = createBpeFromJson(tokJson);
const THINK_END = tokJson.specials['</think>'];
// A token given as #id or as text (\n, \t escapes) that must encode to one token.
function tokenOf(spec) {
  if (/^#\d+$/.test(spec)) return Number(spec.slice(1));
  const text = spec.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  const ids = tokJson.specials[text] !== undefined ? [tokJson.specials[text]] : bpe.encode(text);
  if (ids.length !== 1) throw new Error(`${JSON.stringify(text)} is ${ids.length} tokens, not one`);
  return ids[0];
}
const FORCE = new Map(FORCE_ARGS.map((s) => {
  const m = /^(\d+)=(.+)$/s.exec(s);
  if (!m) throw new Error(`--force: expected P=token, got ${JSON.stringify(s)}`);
  return [Number(m[1]), tokenOf(m[2])];
}));
const CONTRAST = CONTRAST_ARG === null ? null : CONTRAST_ARG.split('|').map(tokenOf);
if (CONTRAST && CONTRAST.length !== 2) throw new Error('--trace-contrast: expected "a|b"');
const STOP = new Set([tokJson.eos, tokJson.specials['<|im_end|>']].filter((x) => x !== undefined));

const { default: createLlama } = await import(TRACE || INTERVENE.length ? './llama-trace.mjs' : './llama-mt.mjs');
const mod = await createLlama();
const threads = mod._llama_set_threads(THREADS);
let t0 = performance.now();
const blob = loadBlob(mod, fileURLToPath(new URL(`${NAME}-u8.bin`, HERE))).ptr;
const rc = mod._llama_init(blob, 8, MAXCTX);
if (rc) throw new Error(`llama_init ${rc}`);
const V = mod._llama_dim(0);
const idsPtr = mod._malloc(4 * 256) >>> 0, lg = mod._malloc(4 * V) >>> 0;
const tokText = (id) => new TextDecoder().decode(bpe.decodeBytes([id]));
const traceDir = TRACE ? (TRACE_DIR ?? `trace-out/${new Date().toISOString().replace(/[:.]/g, '-')}`) : null;
const editor = INTERVENE.length ? createEditor(mod, INTERVENE.join(',')) : null;
let win = null;  // this turn's prompt { start, last } cache positions, for @prompt / @reply
if (TOKEN_LOG) writeFileSync(TOKEN_LOG, '');
const tracer = TRACE ? createTracer(mod, blob, { dir: traceDir, promptRows: TRACE_ROWS, raw: TRACE_RAW, top: TRACE_TOP, decode: tokText, maxctx: MAXCTX, contrast: CONTRAST, neurons: WATCH,
  edits: () => (editor ? editor.list(win) : []) }) : null;
process.stderr.write(`[${NAME}, ${threads} threads, loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s`
  + `${pack ? `; pack ${PACK}, ${pack.info().records} records, top ${K}, style ${STYLE}${EXPAND ? ' + query expansion' : ''}, names check ${NAMES_CHECK ? 'on' : 'off'}` : ''}]\n`);
if (editor) process.stderr.write(`[interventions: ${editor.specs.map((e) => e.spec).join(', ')}]\n`);

let pos = 0;  // positions already in the KV cache
const ctxIds = [];  // token id at each cache position (for naming what a traced head attends to)
let traced = [];    // positions captured by the last feed (trace only)
// Feeds ids at the end of the cache, 256 at a time; returns the last logits.
// traceRows: with --trace, how many of ids' last tokens to capture.
function feed(ids, traceRows = 0) {
  if (pos + ids.length > MAXCTX) throw new Error(`the conversation would pass ${MAXCTX} tokens`);
  traced = [];
  for (let i = 0; i < ids.length; i += 256) {
    const part = ids.slice(i, i + 256);
    for (let k = 0; k < part.length; k++) ctxIds[pos + k] = part[k];
    if (tracer) {
      let rows = i + 256 >= ids.length ? Math.min(traceRows, part.length, tracer.rows) : 0;
      let at = Array.from({ length: rows }, (_, r) => pos + part.length - rows + r);
      if (traceAt && !at.some(traceAt)) { rows = 0; at = []; }
      tracer.setRows(rows);
      traced = at;
    }
    mod.HEAP32.set(part, idsPtr >>> 2);
    const r = mod._llama_forward(blob, idsPtr, part.length, pos, lg, 0);
    if (r) throw new Error(`llama_forward ${r}`);
    pos += part.length;
  }
  return mod.HEAPF32.subarray(lg >>> 2, (lg >>> 2) + V);
}

// mulberry32: a small seeded generator, so sampled runs repeat.
function random() {
  seed = (seed + 0x6D2B79F5) >>> 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function pick(logits) {
  let best = 0;
  for (let i = 1; i < V; i++) if (logits[i] > logits[best]) best = i;
  if (TEMP <= 0) return best;
  const order = [];
  const probs = new Float64Array(V);
  let sum = 0;
  for (let i = 0; i < V; i++) { probs[i] = Math.exp((logits[i] - logits[best]) / TEMP); sum += probs[i]; }
  for (let i = 0; i < V; i++) if (probs[i] / sum > 1e-6) order.push(i);
  order.sort((a, b) => probs[b] - probs[a]);
  let mass = 0, cut = 0;
  while (cut < order.length && mass < 0.9 * sum) mass += probs[order[cut++]];
  let r = random() * mass;
  for (let k = 0; k < cut; k++) { r -= probs[order[k]]; if (r <= 0) return order[k]; }
  return order[cut - 1];
}

// Greedy continuation of a fresh prompt (the cache is cleared first), up to
// maxNew tokens or an end token, returned as text without printing it.
function complete(prompt, maxNew) {
  pos = 0;
  const ids = bpe.encode(prompt);
  if (editor) editor.apply({ start: 0, last: ids.length - 1 });
  let logits = feed(ids);
  const out = [];
  for (let n = 0; n < maxNew; n++) {
    let id = 0;
    for (let i = 1; i < V; i++) if (logits[i] > logits[id]) id = i;
    if (STOP.has(id)) break;
    out.push(id);
    logits = feed([id]);
  }
  return new TextDecoder().decode(bpe.decodeBytes(out));
}

async function search(question) {
  if (!EXPAND) return (await pack.query(question, { k: K })).results;
  const t = performance.now();
  const extra = QUERIES !== null ? QUERIES.split('|').map((q) => q.trim()).filter(Boolean) : complete(`<|im_start|>system\n${EXPAND_SYSTEM}<|im_end|>\n<|im_start|>user\n${question}<|im_end|>\n${NO_THINK}`, 80)
    .split('\n').map((l) => l.replace(/^\s*(\d+[.)]|[-*•])\s*/, '').replace(/^"|"$/g, '').trim()).filter(Boolean).slice(0, 3);
  process.stderr.write(`[searches (${((performance.now() - t) / 1000).toFixed(1)} s): ${[question, ...extra].map((q) => JSON.stringify(q)).join(' | ')}]\n`);
  const lists = [];
  for (const q of [question, ...extra]) lists.push((await pack.query(q, { k: K })).results);
  const seen = new Set(), merged = [];
  for (let rank = 0; merged.length < K && rank < K; rank++) {
    for (const list of lists) {
      const r = list[rank];
      if (r && !seen.has(r.id) && merged.length < K) { seen.add(r.id); merged.push(r); }
    }
  }
  return merged;
}

// With a pack: search it, print the sources, and return the grounded prompt,
// or null when the names check finds a name or number no passage contains.
async function packPrompt(question) {
  const results = await search(question);
  results.forEach((r, i) => process.stderr.write(`[${i + 1}] ${r.title}\n`));
  const shown = new Set(results.flatMap((r) => toks(r.text)).map((t) => t.toLowerCase()));
  const missing = names(question).filter((t) => !shown.has(t.toLowerCase()));
  if (!results.length || (NAMES_CHECK && missing.length)) {
    process.stdout.write('Not in the pack.\n');
    process.stderr.write(`[${results.length ? `no passage mentions: ${missing.join(', ')}` : 'no passages'}; model not run]\n`);
    return null;
  }
  const body = results.map((r, i) => `[${i + 1}] ${r.text}`).join('\n\n');
  pos = 0;  // each pack question stands alone
  return `<|im_start|>system\n${RAG_SYSTEM}<|im_end|>\n`
    + `<|im_start|>user\nPassages:\n${body}\n\nQuestion: ${question}<|im_end|>\n${ASSISTANT}`;
}

let turnNo = 0;
// One turn: feed the user's message, stream the reply until an end token.
async function turn(text, first) {
  const prompt = pack ? await packPrompt(text)
    : (first && SYSTEM ? `<|im_start|>system\n${SYSTEM}<|im_end|>\n` : '')
      + `<|im_start|>user\n${text}<|im_end|>\n${ASSISTANT}`;
  if (prompt === null) return;
  const ids = bpe.encode(prompt);
  turnNo++;
  win = { start: pos, last: pos + ids.length - 1 };
  if (editor) editor.apply(win);
  let t = performance.now();
  let logits = feed(ids, TRACE_ROWS);
  const readS = (performance.now() - t) / 1000;
  const utf8 = new TextDecoder('utf-8');
  t = performance.now();
  let n = 0;
  for (; n < MAXNEW; n++) {
    let id = pick(logits);
    if (FORCE.has(pos)) id = FORCE.get(pos);
    if (TOKEN_LOG) {
      let mx = -Infinity, sum = 0;
      for (let i = 0; i < V; i++) if (logits[i] > mx) mx = logits[i];
      for (let i = 0; i < V; i++) sum += Math.exp(logits[i] - mx);
      const p = (i) => Math.exp(logits[i] - mx) / sum;
      appendFileSync(TOKEN_LOG, JSON.stringify({ turn: turnNo, n, pos, id, text: tokText(id), p: p(id),
        ...(THINK_END !== undefined ? { pThinkEnd: p(THINK_END) } : {}) }) + '\n');
    }
    if (tracer && traced.length) {
      tracer.analyze({
        label: `turn${turnNo}-${n === 0 ? 'prompt' : `tok${String(n).padStart(4, '0')}`}`,
        positions: traced,
        targets: traced.map((p, r) => (r === traced.length - 1 ? id : ctxIds[p + 1])),
        ctx: ctxIds,
      });
    }
    if (STOP.has(id)) { feed([id]); break; }  // the end token stays in the cache, as the template has it
    process.stdout.write(utf8.decode(bpe.decodeBytes([id]), { stream: true }));
    logits = feed([id], 1);
  }
  process.stdout.write(utf8.decode() + '\n');
  feed(bpe.encode('\n'));
  const genS = (performance.now() - t) / 1000;
  process.stderr.write(`[read ${ids.length} tokens in ${readS.toFixed(1)} s; wrote ${n} at ${(n / genS).toFixed(1)} tok/s; ${pos}/${MAXCTX} context used]\n`);
  if (tracer) process.stderr.write(`[trace: ${traceDir}/turn${turnNo}-*.json]\n`);
  if (TOKEN_LOG) process.stderr.write(`[token log: ${TOKEN_LOG}]\n`);
}

if (question) {
  await turn(question, true);
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, output: process.stderr, prompt: '> ' });
let first = true;
rl.prompt();
for await (const line of rl) {
  if (!line.trim()) break;
  try {
    await turn(line.trim(), first);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    break;
  }
  first = false;
  rl.prompt();
}
process.exit(0);
