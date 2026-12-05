// Golden queries: questions a pack carries inside itself, each verified at
// build time to retrieve its source, so verify_pack (and any reader) can
// re-run them against the shipped bytes. Author-written questions
// (compile --golden-queries) come first; the rest are generated from the
// corpus: title templates ("what is <title>") and runs of a chunk's content
// words, half each.

import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_GOLDENS = 24;
// Generated candidates per build; most verify, and the kept ones are spread
// evenly across both generators.
const CANDIDATES = 96;
const SEED = 424242;
// A golden passes when its source is among the top results at this depth,
// the depth verify_pack replays at.
export const GOLDEN_K = 10;

export const reproduces = (golden, results) => (golden.expectId !== undefined
  ? results.some((r) => r.id === golden.expectId)
  : results.some((r) => (r.title || '').trim() === golden.expectTitle));

/**
 * Pick the golden queries for a pack. `query(text)` is the assembled pack's
 * own retrieval (reader query() at GOLDEN_K), so a golden is true of the
 * shipped file by construction. Returns { goldens, authored, authoredKept,
 * generated, generatedKept }.
 */
export async function pickGoldenQueries({ chunks, config, projectDir, query, log = () => {} }) {
  const toGolden = ({ text, sourceId, sourceTitle }) => ({
    text, ...(sourceId !== undefined ? { expectId: sourceId } : { expectTitle: sourceTitle }),
  });
  const authoredKept = [];
  const authored = await loadGoldenQueries(config, projectDir, log);
  for (const q of authored) {
    const unmatched = goldenQuestionUnmatched(q, chunks);
    if (unmatched) {
      log(`Golden queries: skipping ${JSON.stringify(q.text.slice(0, 80))}: ${unmatched}`);
      continue;
    }
    const golden = toGolden(q);
    if (reproduces(golden, await query(q.text))) authoredKept.push(golden);
    else log(`Golden queries: ${JSON.stringify(q.text.slice(0, 80))} does not retrieve its source in the top ${GOLDEN_K}; not embedded`);
  }

  const titles = [...new Set(chunks.map((c) => (c.title || '').trim()).filter(Boolean))];
  const candidates = [
    ...(titles.length ? titleQuestions(titles, Math.ceil(CANDIDATES / 2), SEED ^ 0x51f15e) : []),
    ...contentWordQuestions(chunks, Math.floor(CANDIDATES / 2), SEED ^ 0xc0ffee),
  ];
  const generatedKept = [];
  for (const c of candidates) {
    const golden = toGolden(c);
    if (reproduces(golden, await query(c.text))) generatedKept.push(golden);
  }
  // Authored questions are never displaced; generated ones fill the rest,
  // spread evenly so both generators are represented.
  const rest = Math.max(0, MAX_GOLDENS - authoredKept.length);
  const spread = generatedKept.length <= rest
    ? generatedKept
    : Array.from({ length: rest }, (_, i) => generatedKept[Math.floor(i * (generatedKept.length / rest))]);
  return {
    goldens: [...authoredKept.slice(0, MAX_GOLDENS), ...spread].slice(0, MAX_GOLDENS),
    authored: authored.length,
    authoredKept: authoredKept.length,
    generated: candidates.length,
    generatedKept: generatedKept.length,
  };
}

// --- Question generators and the author's questions -------------------------
// Generated questions are deterministic in SEED, so a rebuild embeds the same
// goldens and the pack's identity does not move.

const TEMPLATES = [
  (t) => `what is ${t}`,
  (t) => `tell me about ${t}`,
  (t) => `${t} explained`,
  (t) => `facts about ${t}`,
  (t) => `information about ${t}`,
  (t) => `overview of ${t}`,
  (t) => `history of ${t}`,
  (t) => `definition of ${t}`,
  (t) => `who is ${t}`,
  (t) => `where is ${t}`,
  (t) => `why is ${t} important`,
  (t) => `how does ${t} work`,
];

function rng(seed) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 0xffffffff);
}

function sample(items, n, seed) {
  const next = rng(seed);
  const picked = [];
  const used = new Set();
  while (picked.length < n && used.size < items.length) {
    const i = Math.floor(next() * items.length);
    if (used.has(i)) continue;
    used.add(i);
    picked.push(items[i]);
  }
  return picked;
}

export function titleQuestions(titles, n, seed) {
  const per = Math.min(TEMPLATES.length, Math.max(1, Math.floor(n / titles.length)));
  const seen = new Set();
  return sample(titles, Math.min(n, titles.length * TEMPLATES.length), seed)
    .flatMap((t, i) => Array.from({ length: per }, (_, j) => ({
      text: TEMPLATES[(i + j) % TEMPLATES.length](t.toLowerCase()),
      sourceTitle: t,
    })))
    .filter(({ text }) => !seen.has(text) && seen.add(text))
    .slice(0, n);
}

const STOPWORDS = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'through', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those', 'as', 'their', 'they', 'them', 'also', 'can', 'will', 'which', 'when', 'where', 'while', 'his', 'her', 'has', 'have', 'had', 'not', 'often', 'usually', 'without']);

// Content-word questions, rotated through question frames, so the goldens
// are not all title lookups.
const CONTENT_FRAMES = [
  (w) => w,
  (w) => `what is known about ${w}`,
  (w) => `which ${w}`,
  (w) => `is anything said about ${w}`,
];

export function contentWordQuestions(chunks, n, seed, eligiblePos = null) {
  const next = rng(seed);
  const pool = (eligiblePos ?? chunks.map((_, pos) => pos)).map((pos) => ({ chunk: chunks[pos], pos }));
  const picked = sample(pool, Math.min(n, pool.length * 2), seed ^ 0x77aa11);
  const seen = new Set();
  const out = [];
  let frame = 0;
  for (const { chunk, pos } of picked) {
    const words = [...new Set(tokenize(chunk.text).filter((w) => w.length >= 4 && !STOPWORDS.has(w)))];
    if (words.length < 3) continue;
    const count = Math.min(3 + Math.floor(next() * 3), words.length);
    const start = Math.floor(next() * Math.max(1, words.length - count));
    const text = CONTENT_FRAMES[frame++ % CONTENT_FRAMES.length](words.slice(start, start + count).join(' '));
    if (seen.has(text)) continue;
    seen.add(text);
    out.push({ text, sourceId: pos });
    if (out.length >= n) break;
  }
  return out;
}

const tokenize = (text) => (text.toLowerCase().match(/[a-z0-9']+/g) || []);

// The author's own questions (compile --golden-queries): JSON lines of
// {text, expectId} or {text, expectTitle}, from runtime.goldenQueries
// (resolved relative to the project directory).
export async function loadGoldenQueries(config, projectDir, log) {
  const rel = config?.runtime?.goldenQueries;
  if (!rel || !projectDir) return [];
  const file = path.resolve(projectDir, rel);
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    // The path is set only when someone asked for it, so a missing file is an
    // error, not a corpus without human questions.
    if (err.code === 'ENOENT') throw new Error(`golden queries file not found: ${file}`);
    throw err;
  }
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try { row = JSON.parse(trimmed); } catch {
      log(`Golden queries: skipping malformed line in ${rel}: ${trimmed.slice(0, 80)}`);
      continue;
    }
    if (typeof row?.text !== 'string' || !row.text.trim()) continue;
    if (row.expectId === undefined && typeof row.expectTitle !== 'string') continue;
    out.push({ text: row.text, sourceId: row.expectId, sourceTitle: row.expectTitle });
  }
  return out;
}

// Why an author's question names no record, or null when it names one.
// Such a question can never verify, so it is reported by name instead of
// being counted with the unretrievable ones. The usual cause is a title
// written with the Markdown formatting ingest strips ("How a `.pikelet`
// query runs" for the record "How a .pikelet query runs").
export function goldenQuestionUnmatched({ sourceTitle, sourceId }, chunks) {
  if (sourceId !== undefined) {
    return Number.isSafeInteger(sourceId) && sourceId >= 0 && sourceId < chunks.length
      ? null
      : `expectId ${JSON.stringify(sourceId)} is not a record id (0-${chunks.length - 1})`;
  }
  if (chunks.some((c) => (c.title || '').trim() === sourceTitle)) return null;
  const plain = String(sourceTitle).replace(/[`*_]/g, '').trim();
  const near = plain !== sourceTitle && chunks.some((c) => (c.title || '').trim() === plain);
  return `no record is titled ${JSON.stringify(sourceTitle)}`
    + (near ? `; did you mean ${JSON.stringify(plain)}? Titles are matched after Markdown formatting is stripped` : '');
}
