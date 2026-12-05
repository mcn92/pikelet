// The compile pipeline: buildAssets (ingest -> chunk -> embed -> index ->
// .pikelet) and the validation of the config compile hands it.

import path from 'node:path';
import fs from 'node:fs/promises';
import { CliError, loadPikelet } from './common.mjs';
import { ingestFolder, ingestUrl, chunkDocs, describeDroppedDocs, MIN_CHUNK_TOKENS, dedupeChunks, applySourceRoutes, sentenceWindows } from './ingest.mjs';
import { ingestGit } from './git-source.mjs';
import { ingestConversations } from './conversation-source.mjs';
import { buildCompleteArtifact } from './complete-build.mjs';
import { embedChunks, validateSelfRecall } from './embed.mjs';
import { printLine } from './terminal-text.mjs';

// Builds the .pikelet into <projectDir>/assets/<config.runtime.fileName> and
// returns its artifact info (bytes, identity, ...) and the chunk count.
async function buildAssets(projectDir, config, options = {}) {
  validateConfig(config);
  const log = printLine;
  // Build internals (index sizes, the rerank sweep) print with --verbose.
  const logDetail = options.verbose ? log : () => {};
  const sourceRoot = config.source.type === 'url'
    ? config.source.url
    : path.resolve(options.sourceBaseDir || projectDir, config.source.path);
  const docs = config.source.type === 'folder'
    ? await ingestFolder(sourceRoot, config.source, log)
    : config.source.type === 'git'
      ? await ingestGit({ ...config.source, path: sourceRoot }, log)
      : config.source.type === 'conversations'
        ? await ingestConversations({ ...config.source, path: sourceRoot }, log)
        : await ingestUrl(config.source, log);
  if (docs.length === 0) {
    const detail = config.source.type === 'folder'
      ? `resolved path ${sourceRoot}; include ${JSON.stringify(config.source.include || ['**/*.{md,mdx,html,txt}'])}; exclude ${JSON.stringify(config.source.exclude || [])}`
      : config.source.type === 'git'
        ? `git repository ${sourceRoot}; revision ${config.source.rev || 'HEAD'}`
        : config.source.type === 'conversations'
          ? `conversation export ${sourceRoot} (Claude Code *.jsonl, or a Claude.ai or ChatGPT conversations.json)`
          : `seed URL ${sourceRoot}; maxPages ${config.source.maxPages || 500}`;
    throw new CliError(`Ingest produced 0 documents from ${detail}. Next: check --source/include/exclude and ensure files contain enough text.`, 1);
  }
  const chunked = chunkDocs(docs, config.chunking);
  const chunks = dedupeChunks(chunked);
  const dropped = describeDroppedDocs(chunked.dropped);
  if (chunks.length === 0) {
    const suffix = dropped ? ` Dropped as too short: ${dropped}.` : '';
    throw new CliError(`Chunking produced 0 chunks. Chunking counts whitespace-separated tokens and drops documents under ${MIN_CHUNK_TOKENS} of them.${suffix} Next: use longer whitespace-delimited content or adjust source filters.`, 1);
  }
  // Some dropped, some kept: still worth naming, or a short page simply
  // goes missing from the pack.
  if (dropped) log(`Skipped ${chunked.dropped.length} doc(s) under ${MIN_CHUNK_TOKENS} tokens: ${dropped}`);
  applySourceRoutes(chunks, config);
  log(`Ingested ${docs.length} docs -> ${chunks.length} chunks`);

  // With sentence windows (index.sentenceWindows) the index holds each
  // chunk's own vector followed by one vector per window of its sentences;
  // rowOffsets records which rows belong to which chunk (the row map).
  const windowSize = config.index?.sentenceWindows || 0;
  let rows = chunks;
  let rowOffsets = null;
  if (windowSize) {
    rows = [];
    rowOffsets = [0];
    for (const chunk of chunks) {
      rows.push(chunk);
      for (const text of sentenceWindows(chunk.text, windowSize)) rows.push({ text });
      rowOffsets.push(rows.length);
    }
    log(`Sentence windows: ${rows.length - chunks.length} windows of ${windowSize} sentences over ${chunks.length} chunks (${rows.length} index rows)`);
  }
  const vectors = await embedChunks(rows, config, log, projectDir);
  const Pikelet = await loadPikelet();
  const maxElements = Math.max(rows.length, Math.ceil(rows.length * 1.25));
  // sentenceWindows is a build policy, not an engine option.
  const { sentenceWindows: _windowPolicy, ...engineIndex } = config.index;
  const index = await Pikelet.create({ ...engineIndex, dim: config.embedding.dims, maxElements });
  let snapshot;
  try {
    index.addBatch(vectors);
    validateSelfRecall(index, rows, vectors, log);
    snapshot = index.export();
  } finally {
    index.dispose();
  }

  const assetsDir = options.assetsDir
    ? path.resolve(options.assetsDir)
    : path.join(projectDir, 'assets');
  await fs.mkdir(assetsDir, { recursive: true });
  const artifactInfo = await buildCompleteArtifact({
    projectDir,
    assetsDir,
    config,
    chunks,
    snapshot,
    vectors,
    ...(rowOffsets ? { rowOffsets, windowSize } : {}),
    log,
    logDetail,
  });
  log(`Built complete .pikelet artifact with ${(artifactInfo.bytes / 1024 / 1024).toFixed(2)} MiB`);
  return { artifact: artifactInfo, chunkCount: chunks.length };
}

function validateConfig(config) {
  if (!config || config.version !== 1) throw new CliError('build config version must be 1', 1);
  if (!config.name) throw new CliError('build config name is required', 1);
  if (!config.source || !['folder', 'url', 'git', 'conversations'].includes(config.source.type)) throw new CliError('source.type must be folder, url, git or conversations', 1);
  if (config.embedding?.mode !== 'inline-transformer') throw new CliError('embedding.mode must be inline-transformer', 1);
  if (config.runtime?.mode !== 'complete' || config.runtime?.profile !== 'kind3') throw new CliError('runtime must be the complete kind3 profile', 1);
}

export {
  buildAssets,
  validateConfig,
};
