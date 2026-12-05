// Builds the format-2 conformance set (conformance/README.md) and records
// what the reader returns for it in expected.json.
//
//   node conformance/build.mjs [--work <dir>]
//
// The committed files are the conformance set; this script says how they
// were made. They are not meant to be rebuilt: test/conformance.mjs checks
// every file against the sha256 recorded here, so a future compiler that
// writes different bytes cannot quietly replace them.
//
// It writes, under conformance/packs/:
//   host-cosine.pikelet    query-interp kind 2 (host encoder), cosine, with
//                          a keyword index and an evaluation segment
//   host-l2.pikelet        kind 2, l2 metric, vector only
//   conformance-docs.0001.pikelet
//                          a layer (kind 4): adds comets.md, supersedes the
//                          bowline section with a new version, removes one
//                          sourdough section
// and, in --work, conformance-docs.pikelet: the base the layer extends,
// compiled by `pikelet compile` (kind 3, the encoder inside, ~25 MiB),
// published as a release asset rather than committed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildCorpusSegment, buildQueryInterpSegment, buildLexicalSegment, assemblePikeletFile,
  exportSketchArtifact, quantizeRows, PROFILE_V2,
} from 'pikelet-wasm/complete/builder';
import { openPack } from 'pikelet-wasm/complete';
import { HOST_DIM, hostEncode } from './host-encoder.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PACKS = path.join(HERE, 'packs');
const CLI = path.join(ROOT, 'packages', 'pikelet', 'bin', 'pikelet.mjs');
const EPOCH = '1767225600'; // 2026-01-01T00:00:00Z, so the build is reproducible
const RELEASE = 'conformance-format2-v1';
const BASE_URL = `https://github.com/mcn92/pikelet/releases/download/${RELEASE}/conformance-docs.pikelet`;
const K = 5;

const args = process.argv.slice(2);
const workAt = args.indexOf('--work');
const work = workAt >= 0 ? path.resolve(args[workAt + 1]) : fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-conformance-'));
fs.mkdirSync(work, { recursive: true });
fs.mkdirSync(PACKS, { recursive: true });

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fileFacts = (file) => {
  const bytes = fs.readFileSync(file);
  return { sha256: sha256(bytes), bytes: bytes.length };
};
const cli = (argv, cwd) => execFileSync(process.execPath, [CLI, ...argv], {
  cwd, env: { ...process.env, SOURCE_DATE_EPOCH: EPOCH }, stdio: ['ignore', 'pipe', 'inherit'],
});

// --- the kind-3 base and its layer, with the CLI ---------------------------
const basePath = path.join(work, 'conformance-docs.pikelet');
cli(['compile', path.join(HERE, 'corpus'), '--out', basePath, '--name', 'conformance-docs', '--license', 'CC0-1.0', '--force'], work);
const layerSource = path.join(HERE, 'layer-source');
const layerName = 'conformance-docs.0001.pikelet';
// Bowline is record 3 (knots.md's first section); record 11 is sourdough's
// baking section.
cli(['append', '--parent', 'conformance-docs.pikelet',
  '--source', path.join(layerSource, 'comets.md'), '--source', path.join(layerSource, 'knots.md'),
  '--supersede', `3=${path.join(layerSource, 'knots.md')}`, '--remove', '11',
  '--out', layerName, '--force'], work);
fs.copyFileSync(path.join(work, layerName), path.join(PACKS, layerName));

// --- the kind-2 packs, with the builder ------------------------------------
const base = await openPack(basePath);
const records = [];
for (let id = 0; id < base.info().records; id++) {
  const r = await base.record(id);
  records.push({ id: `conformance-${id}`, docId: r.sourcePath, title: r.title, headingPath: r.headingPath, sourcePath: r.sourcePath, text: r.text });
}
await base.close();

const HOST_TEST_TEXTS = ['how do bees swarm', 'railway block signals', 'a knot that will not slip'];
const HOST_QUERIES = ['when is a sourdough starter ready', 'tide pool animals at low tide', 'regulating a watch'];
function hostPack(file, metric, { lexical }) {
  const declaration = {
    kind: 'external-transformers-v1',
    model: 'pikelet-conformance/fnv1a-mulberry32-16',
    dim: HOST_DIM,
    pooling: 'none',
    normalized: metric === 'cosine',
    maxTokens: 64,
    testVectors: HOST_TEST_TEXTS.map((text) => ({ text, embedding: Array.from(hostEncode(text)), tolerance: 1e-6 })),
  };
  const rows = quantizeRows(records.map((r) => hostEncode(r.text)), { dim: HOST_DIM, metric });
  const corpus = buildCorpusSegment(records.map((r) => Buffer.from(JSON.stringify(r), 'utf8')));
  const lex = lexical ? buildLexicalSegment(records.map((r) => r.text)) : null;
  const segments = [
    { kind: 'index', bytes: exportSketchArtifact(rows, null, { recommendedRerank: records.length }).bytes },
    { kind: 'corpus', bytes: corpus.bytes },
    { kind: 'query-interp', bytes: buildQueryInterpSegment(2, Buffer.from(JSON.stringify(declaration), 'utf8')) },
    { kind: 'evaluation', bytes: Buffer.from(JSON.stringify({ kind: 'conformance-v1', goldenQueries: [] }), 'utf8') },
    ...(lex ? [{ kind: 'lexical', bytes: lex.bytes }] : []),
  ];
  assemblePikeletFile({
    profile: PROFILE_V2,
    corpus: { ...corpus.corpus, provenance: { name: path.basename(file, '.pikelet'), license: 'CC0-1.0' } },
    dim: HOST_DIM,
    metric,
    encoder: { kind: declaration.kind, model: declaration.model },
    recommendedRerank: records.length,
    ...(lex ? { lexical: lex.meta } : {}),
    sampleQueries: [HOST_QUERIES[0]],
  }, segments, file);
}
hostPack(path.join(PACKS, 'host-cosine.pikelet'), 'cosine', { lexical: true });
hostPack(path.join(PACKS, 'host-l2.pikelet'), 'l2', { lexical: false });

// --- expected results, from today's reader ---------------------------------
const TEXT_QUERIES = ['when is a sourdough starter ready to bake', 'how does a track circuit detect a train',
  'a loop at the end of a rope that will not slip', 'which way does a comet tail point'];
const recordDigests = async (pack, n) => {
  const out = {};
  for (let id = 0; id < n; id++) {
    const r = await pack.record(id);
    out[id] = r && !r.tombstoned ? sha256(Buffer.from(`${r.title}\n${r.text}`, 'utf8')) : null;
  }
  return out;
};
const runQueries = async (pack, queries, vectors = null) => {
  const out = [];
  for (const text of queries) {
    const vector = vectors ? Array.from(hostEncode(text)) : undefined;
    const { results } = await pack.query(text, { k: K, retrieval: 'vector', ...(vector ? { vector: Float32Array.from(vector) } : {}) });
    out.push({
      text, ...(vector ? { vector } : {}), k: K, retrieval: 'vector',
      results: results.map((r) => ({ id: r.id, distance: r.distance, ...(r.layer !== undefined ? { layer: r.layer } : {}) })),
    });
  }
  return out;
};
const describe = (info) => ({
  identity: info.identity, profile: info.profile, dim: info.dim, metric: info.metric,
  records: info.records, ...(info.liveRecords !== undefined ? { liveRecords: info.liveRecords } : {}),
});

const expected = { format: 2, k: K, distanceTolerance: 1e-5, packs: {} };
for (const [name, metric] of [['host-cosine', 'cosine'], ['host-l2', 'l2']]) {
  const file = path.join(PACKS, `${name}.pikelet`);
  const pack = await openPack(file, { encodeQuery: hostEncode });
  const info = pack.info();
  expected.packs[name] = {
    files: { [`${name}.pikelet`]: fileFacts(file) },
    open: [`${name}.pikelet`],
    queryInterpKind: 2,
    hostEncoder: 'host-encoder.mjs',
    hasLexical: metric === 'cosine',
    ...describe(info),
    recordTextSha256: await recordDigests(pack, info.records),
    queries: await runQueries(pack, HOST_QUERIES, true),
  };
  await pack.close();
}
{
  const pack = await openPack(basePath);
  const info = pack.info();
  expected.packs['conformance-docs'] = {
    files: { 'conformance-docs.pikelet': { ...fileFacts(basePath), url: BASE_URL } },
    open: ['conformance-docs.pikelet'],
    queryInterpKind: 3,
    hasLexical: true,
    ...describe(info),
    recordTextSha256: await recordDigests(pack, info.records),
    queries: await runQueries(pack, TEXT_QUERIES),
  };
  await pack.close();
}
{
  const chain = await openPack([basePath, path.join(PACKS, layerName)]);
  const info = chain.info();
  const superseded = await chain.record(3);
  expected.packs['conformance-docs-chain'] = {
    files: {
      'conformance-docs.pikelet': expected.packs['conformance-docs'].files['conformance-docs.pikelet'],
      [layerName]: fileFacts(path.join(PACKS, layerName)),
    },
    open: ['conformance-docs.pikelet', layerName],
    queryInterpKind: 3,
    hasLexical: true,
    ...describe(info),
    baseIdentity: info.baseIdentity,
    tombstoned: await (async () => {
      const out = [];
      for (let id = 0; id < info.records; id++) if ((await chain.record(id))?.tombstoned) out.push(id);
      return out;
    })(),
    successorOf: { 3: superseded.currentSuccessor },
    recordTextSha256: await recordDigests(chain, info.records),
    queries: await runQueries(chain, TEXT_QUERIES),
  };
  await chain.close();
}
fs.writeFileSync(path.join(HERE, 'expected.json'), `${JSON.stringify(expected, null, 2)}\n`);
console.log(`wrote conformance/packs/ and conformance/expected.json; release asset: ${basePath}`);
console.log(`  upload as ${BASE_URL}`);
console.log(`  sha256 ${expected.packs['conformance-docs'].files['conformance-docs.pikelet'].sha256}`);
