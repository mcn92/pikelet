// Chat with a SmolLM2 or Qwen3 blob on the threaded kernel (llama-mt.mjs).
//
//   node chat.mjs [--model smollm2-1.7b|qwen3-1.7b] [--threads n] [--temp t]
//                 [--seed s] [--pack file.pikelet] [--k 3]
//                 [--style answer|discuss] [--names-check on|off] [--think]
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
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import createLlama from './llama-mt.mjs';
import { createBpeFromJson } from './bpe.mjs';
import { loadBlob } from './load_blob.mjs';
import { openPikeletFile } from '../../../packages/pikelet-wasm/complete/index.node.mjs';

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
const question = args.join(' ').trim();
if (THINK && !QWEN) throw new Error('--think needs a Qwen3 model');
const MAXCTX = THINK ? 4096 : 2048, MAXNEW = THINK ? 1536 : 512;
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
const STOP = new Set([tokJson.eos, tokJson.specials['<|im_end|>']].filter((x) => x !== undefined));

const mod = await createLlama();
const threads = mod._llama_set_threads(THREADS);
let t0 = performance.now();
const blob = loadBlob(mod, fileURLToPath(new URL(`${NAME}-u8.bin`, HERE))).ptr;
const rc = mod._llama_init(blob, 8, MAXCTX);
if (rc) throw new Error(`llama_init ${rc}`);
const V = mod._llama_dim(0);
const idsPtr = mod._malloc(4 * 256) >>> 0, lg = mod._malloc(4 * V) >>> 0;
process.stderr.write(`[${NAME}, ${threads} threads, loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s`
  + `${pack ? `; pack ${PACK}, ${pack.info().records} records, top ${K}, style ${STYLE}${EXPAND ? ' + query expansion' : ''}, names check ${NAMES_CHECK ? 'on' : 'off'}` : ''}]\n`);

let pos = 0;  // positions already in the KV cache
// Feeds ids at the end of the cache, 256 at a time; returns the last logits.
function feed(ids) {
  if (pos + ids.length > MAXCTX) throw new Error(`the conversation would pass ${MAXCTX} tokens`);
  for (let i = 0; i < ids.length; i += 256) {
    const part = ids.slice(i, i + 256);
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
  let logits = feed(bpe.encode(prompt));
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

// One turn: feed the user's message, stream the reply until an end token.
async function turn(text, first) {
  const prompt = pack ? await packPrompt(text)
    : (first && SYSTEM ? `<|im_start|>system\n${SYSTEM}<|im_end|>\n` : '')
      + `<|im_start|>user\n${text}<|im_end|>\n${ASSISTANT}`;
  if (prompt === null) return;
  const ids = bpe.encode(prompt);
  let t = performance.now();
  let logits = feed(ids);
  const readS = (performance.now() - t) / 1000;
  const utf8 = new TextDecoder('utf-8');
  t = performance.now();
  let n = 0;
  for (; n < MAXNEW; n++) {
    const id = pick(logits);
    if (STOP.has(id)) { feed([id]); break; }  // the end token stays in the cache, as the template has it
    process.stdout.write(utf8.decode(bpe.decodeBytes([id]), { stream: true }));
    logits = feed([id]);
  }
  process.stdout.write(utf8.decode() + '\n');
  feed(bpe.encode('\n'));
  const genS = (performance.now() - t) / 1000;
  process.stderr.write(`[read ${ids.length} tokens in ${readS.toFixed(1)} s; wrote ${n} at ${(n / genS).toFixed(1)} tok/s; ${pos}/${MAXCTX} context used]\n`);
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
