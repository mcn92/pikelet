// Build-time embeddings: the inline-transformer kernel (a worker pool, or the
// main thread for small corpora), the deterministic stub, and self-recall.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import { loadCompleteModules, CliError } from './common.mjs';
import { tokenize } from './ingest.mjs';
import { inlineEncoderDeclaration, resolveInlineEncoderInputs } from './complete-build.mjs';
import { openEmbeddingCheckpoint } from './embed-checkpoint.mjs';

// options.checkpointPath: where embeddings are saved as they finish, and
// read back from on a rerun (embed-checkpoint.mjs).
async function embedChunks(chunks, config, log, projectDir, options = {}) {
  const embeddingConfig = config.embedding;
  if (process.env.PIKELET_SEARCH_STUB_EMBEDDINGS === '1') {
    log('Embedding with deterministic local stub (PIKELET_SEARCH_STUB_EMBEDDINGS=1)');
    return chunks.map((chunk) => hashEmbedding(chunk.text, embeddingConfig.dims));
  }
  return embedChunksWithInlineTransformer(chunks, config, log, projectDir, options);
}

// Passage embedding is CPU-bound single-threaded WASM (~1.4 s per 256-token
// chunk), so corpora past a few dozen chunks embed on a worker pool — one
// kernel + weight blob per worker, chunks dealt by index so output order (and
// the artifact) is byte-identical to the sequential path. Workers only win
// once the corpus outweighs their ~1 s startup each; below the threshold, or
// when worker threads are unavailable, embedding falls back to the
// sequential path below.
function inlineEmbedWorkerCount(chunkCount) {
  const env = process.env.PIKELET_EMBED_WORKERS ?? process.env.PIKELET_SEARCH_EMBED_WORKERS;
  if (env !== undefined) {
    const parsed = Number.parseInt(env, 10);
    if (!Number.isInteger(parsed) || parsed < 0) throw new CliError('PIKELET_EMBED_WORKERS must be a non-negative integer');
    return Math.max(1, Math.min(parsed, chunkCount));
  }
  if (chunkCount < 32) return 1;
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(cores - 1, 8, chunkCount));
}

// Progress for an embedding run. In a terminal it reports every 16 chunks;
// when stdout is not a terminal (CI, a piped log) it reports at most once
// per interval, so a long build writes a few lines rather than thousands.
// The final count is always reported.
function embedProgress(total, log, {
  interactive = Boolean(process.stdout.isTTY),
  intervalMs = 30_000,
  now = Date.now,
} = {}) {
  let last = now();
  return (done) => {
    if (done === total) {
      log(`Embedded ${done}/${total} chunks with inline transformer`);
      return;
    }
    if (interactive) {
      if (done % 16 === 0) log(`Embedded ${done}/${total} chunks with inline transformer`);
      return;
    }
    const t = now();
    if (t - last >= intervalMs) {
      last = t;
      log(`Embedded ${done}/${total} chunks with inline transformer`);
    }
  };
}

// Embeds texts (passage prefix already applied), handing each vector to
// onVector(index, vector) as it finishes.
async function embedWithInlineWorkerPool(texts, declaration, { vocabPath, weightsPath }, workerCount, log, onVector) {
  const { Worker } = await import('node:worker_threads');
  const workerUrl = new URL('./embed-worker.mjs', import.meta.url);
  let windowed = 0;
  let completed = 0;
  let next = 0;
  let maxSeq = null;
  log(`Embedding ${texts.length} chunks with ${workerCount} inline-transformer workers`);
  const progress = embedProgress(texts.length, log);
  const workers = [];
  try {
    await Promise.all(Array.from({ length: workerCount }, () => new Promise((resolve, reject) => {
      const worker = new Worker(workerUrl, { workerData: { declaration, vocabPath, weightsPath } });
      workers.push(worker);
      const fail = (error) => reject(error instanceof Error ? error : new Error(String(error)));
      worker.on('error', fail);
      worker.on('exit', (code) => {
        if (code !== 0 && completed < texts.length) fail(new Error(`embed worker exited with code ${code}`));
      });
      const dispatch = () => {
        if (next >= texts.length) {
          worker.postMessage({ done: true });
          resolve();
          return;
        }
        const idx = next++;
        worker.postMessage({ idx, text: texts[idx] });
      };
      worker.on('message', (msg) => {
        if (msg.ready) {
          maxSeq = msg.maxSeq;
          dispatch();
          return;
        }
        if (msg.error) {
          fail(new Error(msg.error));
          return;
        }
        onVector(msg.idx, msg.vector);
        if (msg.windows > 1) windowed++;
        completed++;
        progress(completed);
        dispatch();
      });
    })));
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate().catch(() => {})));
  }
  if (completed !== texts.length) throw new Error('embed worker pool returned incomplete results');
  if (windowed > 0) {
    const outcome = declaration.pooling === 'cls'
      ? 'and only their first window was embedded (cls pooling has no multi-window average; tail content was not seen by the encoder)'
      : 'and were mean-pooled across windows';
    log(`${windowed}/${texts.length} chunks exceeded the ${maxSeq}-token encoder window ${outcome}`);
  }
}

async function embedChunksWithInlineTransformer(chunks, config, log, projectDir, options = {}) {
  const { encoder, vocabPath, weightsPath } = await resolveInlineEncoderInputs(config, projectDir);
  return embedWithInlineKernel(chunks, inlineEncoderDeclaration(config, encoder), { vocabPath, weightsPath }, log, options);
}

// What a checkpoint's vectors depend on: the declaration (model, pooling,
// window, prefixes), the weights and the vocabulary.
async function encoderCheckpointKey(declaration, { vocabPath, weightsPath }) {
  const fileDigest = async (file) => crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex');
  const { testVectors: _vectors, ...shape } = declaration;
  return crypto.createHash('sha256').update(JSON.stringify({
    declaration: shape,
    weights: await fileDigest(weightsPath),
    vocab: await fileDigest(vocabPath),
  })).digest('hex');
}

async function embedWithInlineKernel(chunks, declaration, { vocabPath, weightsPath }, log, { checkpointPath = null } = {}) {
  const prefix = declaration.prefixPolicy?.passage || '';
  const texts = chunks.map((chunk) => `${prefix}${chunk.text}`);
  const vectors = new Array(texts.length);
  const checkpoint = checkpointPath
    ? openEmbeddingCheckpoint(checkpointPath, {
      key: await encoderCheckpointKey(declaration, { vocabPath, weightsPath }),
      dim: declaration.dim,
      log,
    })
    : null;
  try {
    const todo = [];
    for (let i = 0; i < texts.length; i++) {
      const saved = checkpoint?.get(texts[i]);
      if (saved) vectors[i] = saved;
      else todo.push(i);
    }
    if (todo.length < texts.length) {
      log(`Resuming: ${texts.length - todo.length} of ${texts.length} embeddings read from ${checkpoint.file}`);
    }
    if (todo.length) {
      await embedTexts(todo.map((i) => texts[i]), declaration, { vocabPath, weightsPath }, log, (j, vector) => {
        vectors[todo[j]] = vector;
        checkpoint?.put(texts[todo[j]], vector);
      });
    }
  } finally {
    checkpoint?.close();
  }
  return vectors;
}

async function embedTexts(texts, declaration, { vocabPath, weightsPath }, log, onVector) {
  const workerCount = inlineEmbedWorkerCount(texts.length);
  if (workerCount > 1) {
    // Vectors a failed pool already handed over stay delivered; the main
    // thread embeds only what is left.
    const delivered = new Set();
    try {
      await embedWithInlineWorkerPool(texts, declaration, { vocabPath, weightsPath }, workerCount, log, (i, vector) => {
        if (delivered.has(i)) return;
        delivered.add(i);
        onVector(i, vector);
      });
      return;
    } catch (error) {
      log(`Inline-transformer worker pool unavailable (${error.message}); embedding on the main thread`);
      const rest = [];
      for (let i = 0; i < texts.length; i++) if (!delivered.has(i)) rest.push(i);
      return embedOnMainThread(rest.map((i) => texts[i]), declaration, { vocabPath, weightsPath }, log, (j, vector) => onVector(rest[j], vector));
    }
  }
  return embedOnMainThread(texts, declaration, { vocabPath, weightsPath }, log, onVector);
}

async function embedOnMainThread(texts, declaration, { vocabPath, weightsPath }, log, onVector) {
  const { builder, reader } = await loadCompleteModules();
  // loadInlineEncoderKernel uses the web glue with an explicit wasmBinary,
  // not encoder.node.mjs, so this path does not depend on the node glue's
  // createRequire bootstrap.
  const embedder = await reader.createInlineTransformerEmbedder({
    declaration,
    vocabText: await fs.readFile(vocabPath, 'utf8'),
    blob: await fs.readFile(weightsPath),
    createEncoder: await builder.loadInlineEncoderKernel(),
  });
  let windowed = 0;
  const progress = embedProgress(texts.length, log);
  try {
    for (let i = 0; i < texts.length; i++) {
      const embedded = await embedder.embed(texts[i]);
      if (embedded.windows > 1) windowed++;
      onVector(i, embedded.vector);
      progress(i + 1);
    }
  } finally {
    embedder.dispose();
  }
  if (windowed > 0) {
    const outcome = declaration.pooling === 'cls'
      ? 'and only their first window was embedded (cls pooling has no multi-window average; tail content was not seen by the encoder)'
      : 'and were mean-pooled across windows';
    log(`${windowed}/${texts.length} chunks exceeded the ${embedder.maxSeq}-token encoder window ${outcome}`);
  }
}

function hashEmbedding(text, dims) {
  const v = new Float32Array(dims);
  const words = tokenize(text.toLowerCase());
  for (const word of words) {
    const h = crypto.createHash('sha256').update(word).digest();
    const idx = h.readUInt32LE(0) % dims;
    v[idx] += (h[4] / 255) * 2 - 1;
  }
  let norm = 0;
  for (let i = 0; i < dims; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dims; i++) v[i] /= norm;
  return v;
}
// Each sampled row's own vector, searched in the built sketch index at its
// recommended rerank depth: the structure and settings a pack query uses.
async function validateSelfRecall({ artifactContract, sketchBytes, rowTexts, vectors, log }) {
  const bytes = sketchBytes instanceof Uint8Array ? sketchBytes : new Uint8Array(sketchBytes);
  const sketch = await artifactContract.PikeletSketchArtifact.open({
    size: bytes.length,
    preferredParallelism: Infinity,
    preferredGapBytes: 0,
    async read(offset, length) { return bytes.subarray(offset, offset + length); },
    async close() {},
  });
  try {
    await checkSelfRecall((vector, k) => sketch.search(vector, k).then((out) => out.results), rowTexts, vectors, log);
  } finally {
    await sketch.close();
  }
}

async function checkSelfRecall(search, rowTexts, vectors, log) {
  const sampleCount = Math.min(100, rowTexts.length);
  // The check guards against a broken index (quantization or graph damage
  // returning garbage), so a near-duplicate chunk outranking the original is
  // not a failure — versioned doc trees and shared boilerplate put several
  // nearly identical chunks at the same point in embedding space, where
  // rank 1 among them is arbitrary. Rank-1 misses that still find the
  // original in the top 5 pass as degraded and are reported.
  let exact = 0;
  const degraded = [];
  for (let i = 0; i < sampleCount; i++) {
    const idx = Math.floor(i * rowTexts.length / sampleCount);
    const hits = await search(vectors[idx], 5);
    if (hits[0] && rowTexts[hits[0].id] === rowTexts[idx]) {
      exact++;
    } else if (hits.some((hit) => rowTexts[hit.id] === rowTexts[idx])) {
      degraded.push(idx);
    } else {
      throw new CliError(`Self-recall validation failed at chunk ${idx} (not in top 5). Next: reduce quantization risk or inspect duplicated content.`, 2);
    }
  }
  if (degraded.length) {
    log(`Validated self-recall on ${sampleCount} sampled chunks: ${exact} at rank 1, ${degraded.length} within top 5 — `
      + 'near-duplicate content detected (versioned doc trees are the usual cause); consider --exclude-url patterns for duplicate sections');
  } else {
    log(`Validated self-recall@1 on ${sampleCount} sampled chunks`);
  }
}

export {
  embedChunks,
  embedChunksWithInlineTransformer,
  embedProgress,
  hashEmbedding,
  validateSelfRecall,
};
