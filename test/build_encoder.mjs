// BGE-small through the pinned-encoder registry (PINNED_ENCODERS in
// complete-build.mjs): the inline-transformer kernel running the pinned u8
// blob must embed like the fp32 model (test/fixtures/build-encoder), and the
// blob's download and cache must refuse anything that fails the pin.
//
// The first run downloads the 36 MiB blob into ~/.cache/pikelet/models
// (PIKELET_MODEL_CACHE overrides it); CI caches that directory.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { embedChunksWithInlineTransformer } from '../packages/pikelet/src/embed.mjs';
import { PINNED_ENCODERS, resolvePinnedEncoderWeights } from '../packages/pikelet/src/complete-build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ref = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/build-encoder/bge-small-reference.json'), 'utf8'));
const bge = PINNED_ENCODERS['BAAI/bge-small-en-v1.5'];
const pin = bge.weights;
const VOCAB = path.join(HERE, '..', 'packages', 'pikelet', 'src', 'inline-encoder', 'vocab.txt');
let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
    if (ok) { passed++; console.log(`  ok   ${name}`); } else { failed++; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
}
async function rejects(name, fn, pattern) {
    try { await fn(); check(name, false, 'did not throw'); } catch (err) { check(name, pattern.test(String(err?.message)), String(err?.message)); }
}
// The config compile builds for an inline encoder, pointed at a BGE blob.
const configFor = (weightsPath, pooling = 'mean') => ({
    embedding: { dims: bge.dims, pooling, normalize: true, prefixPolicy: { passage: '', query: '' } },
    runtime: { inlineEncoder: { model: bge.model, license: bge.license, maxTokens: bge.maxTokens, layout: bge.layout, vocabPath: VOCAB, weightsPath } },
});
const embedChunks = async (chunks, weightsPath, log = () => {}) => embedChunksWithInlineTransformer(chunks, configFor(weightsPath), log, process.cwd());
const cosine = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const logs = [];
const log = (m) => logs.push(m);

console.log('build encoder vs fp32 BGE-small');
// The query prefix is part of the text here: passages carry no prefix, so
// embedChunks embeds exactly what it is given.
const weightsPath = await resolvePinnedEncoderWeights(bge.model, log);
const items = [
    ...ref.queries.map((q) => ({ text: `${ref.queryPrefix}${q.text}`, vector: q.vector, label: `query "${q.text.slice(0, 30)}"` })),
    ...ref.passages.map((p) => ({ text: p.text, vector: p.vector, label: `passage "${p.text.slice(0, 30)}"` })),
];
const vectors = await embedChunks(items.map(({ text }) => ({ text })), weightsPath, log);
let worst = 1;
items.forEach((item, i) => {
    const c = cosine(vectors[i], item.vector);
    worst = Math.min(worst, c);
    // Measured 0.99994 for inputs within the 512-token window.
    check(`${item.label} cosine ${c.toFixed(5)} >= 0.9995`, c >= 0.9995);
});
check('every vector is unit length', vectors.every((v) => Math.abs(Math.hypot(...v) - 1) < 1e-4));
const again = await embedChunks(items.slice(0, 3).map(({ text }) => ({ text })), weightsPath);
check('re-embedding is bit-identical', again.every((v, i) => Buffer.from(v.buffer).equals(Buffer.from(vectors[i].buffer))));
console.log(`  worst cosine ${worst.toFixed(5)}`);

console.log('embedding checkpoint');
{
    // compile saves embeddings as they finish and reuses them on a rerun
    // (embed-checkpoint.mjs), keyed by text digest under an encoder key.
    const cdir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-checkpoint-'));
    const ck = path.join(cdir, 'pack.pikelet.embeddings-checkpoint');
    const all = items.map(({ text }) => ({ text }));
    const record = 32 + bge.dims * 4;
    const headerBytes = () => fs.readFileSync(ck).indexOf(0x0a) + 1;
    try {
        await embedChunksWithInlineTransformer(all.slice(0, 3), configFor(weightsPath), () => {}, process.cwd(), { checkpointPath: ck });
        check('the checkpoint holds one record per embedded chunk', fs.statSync(ck).size === headerBytes() + 3 * record);
        // A crash mid-write leaves a torn last record.
        fs.appendFileSync(ck, Buffer.alloc(100, 7));
        const msgs = [];
        const resumed = await embedChunksWithInlineTransformer(all, configFor(weightsPath), (m) => msgs.push(m), process.cwd(), { checkpointPath: ck });
        check('a rerun reads the saved embeddings and embeds only the rest',
            msgs.some((m) => m === `Resuming: 3 of ${all.length} embeddings read from ${ck}`), msgs.join(' | '));
        check('resumed and fresh vectors are bit-identical to a run without a checkpoint',
            resumed.every((v, i) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).equals(Buffer.from(vectors[i].buffer))));
        check('the torn record is dropped and the new ones appended', fs.statSync(ck).size === headerBytes() + all.length * record);
        const other = configFor(weightsPath);
        other.embedding.prefixPolicy = { passage: 'passage: ', query: '' };
        const otherMsgs = [];
        await embedChunksWithInlineTransformer(all.slice(0, 1), other, (m) => otherMsgs.push(m), process.cwd(), { checkpointPath: ck });
        check('a checkpoint written under another encoder setting is ignored and replaced',
            otherMsgs.some((m) => /different encoder/.test(m)) && !otherMsgs.some((m) => /Resuming/.test(m))
            && fs.statSync(ck).size === headerBytes() + record, otherMsgs.join(' | '));
    } finally {
        fs.rmSync(cdir, { recursive: true, force: true });
    }
}

console.log('pinned download and cache');
const cacheDir = process.env.PIKELET_MODEL_CACHE
    || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'pikelet', 'models');
const blob = fs.readFileSync(path.join(cacheDir, pin.file));
check('the cached blob matches its pin', crypto.createHash('sha256').update(blob).digest('hex') === pin.sha256);
const tampered = Buffer.from(blob);
tampered[tampered.length - 1] ^= 1;
let requests = 0;
const server = http.createServer((req, res) => {
    requests++;
    const body = req.url === '/good' ? blob : req.url === '/tampered' ? tampered : null;
    if (!body) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-length': body.length });
    res.end(body);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-build-encoder-'));
const saved = { cache: process.env.PIKELET_MODEL_CACHE, url: process.env[pin.urlEnv] };
const one = [{ text: ref.passages[0].text }];
try {
    process.env.PIKELET_MODEL_CACHE = tmp;
    const cached = path.join(tmp, pin.file);

    process.env[pin.urlEnv] = `${origin}/tampered`;
    await rejects('a download that fails the pin is refused', () => resolvePinnedEncoderWeights(bge.model), /failed verification/);
    check('a refused download leaves nothing in the cache', fs.readdirSync(tmp).length === 0, fs.readdirSync(tmp).join(', '));

    process.env[pin.urlEnv] = `${origin}/missing`;
    await rejects('a failed download names the pin and the mirror variable', () => resolvePinnedEncoderWeights(bge.model),
        new RegExp(`HTTP 404.*${pin.sha256}.*${pin.urlEnv}`));

    process.env[pin.urlEnv] = `${origin}/good`;
    const downloaded = await resolvePinnedEncoderWeights(bge.model);
    check('a missing blob is downloaded into the cache', downloaded === cached && fs.existsSync(cached) && fs.statSync(cached).size === blob.length);
    const first = await embedChunks(one, downloaded);
    check('the downloaded blob embeds identically', Buffer.from(first[0].buffer).equals(Buffer.from(vectors[2].buffer)));

    const before = requests;
    await resolvePinnedEncoderWeights(bge.model);
    check('a valid cached blob is not downloaded again', requests === before);

    fs.writeFileSync(cached, blob.subarray(0, 1000));
    const msgs = [];
    await resolvePinnedEncoderWeights(bge.model, (m) => msgs.push(m));
    check('a truncated cache entry is downloaded again', requests === before + 1 && msgs.some((m) => /fails its pinned digest/.test(m)));
    check('and replaced with the pinned bytes', fs.readFileSync(cached).equals(blob));
} finally {
    for (const [key, value] of [['PIKELET_MODEL_CACHE', saved.cache], [pin.urlEnv, saved.url]]) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
}

// compile --encoder-model BAAI/bge-small-en-v1.5 needs no weights path: the
// pinned blob, its 12-layer layout, licence and query prefix come from the
// registry, and --encoder-query-prefix "" turns the prefix off.
console.log('compile with the built-in BGE encoder');
{
    const { compileArtifact } = await import('../packages/pikelet/src/cli.mjs');
    const { openPikeletFile } = await import('../packages/pikelet-wasm/complete/index.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-compile-bge-'));
    const docs = path.join(dir, 'docs');
    fs.mkdirSync(docs);
    const topics = {
        'tides.md': 'Tides rise and fall twice a day because the moon pulls on the oceans. Spring tides happen when the sun and moon line up, and neap tides when they are at right angles.',
        'bread.md': 'Bread rises because yeast eats sugar and releases carbon dioxide, which the gluten in the dough traps as bubbles. Kneading develops the gluten network.',
        'rust.md': 'Iron rusts when it reacts with oxygen and water to form iron oxide. Salt water speeds the reaction, and paint or zinc coatings slow it down.',
    };
    for (const [name, text] of Object.entries(topics)) fs.writeFileSync(path.join(docs, name), `# ${name.replace('.md', '')}\n\n${text} ${text}\n`);
    const quiet = console.log;
    try {
        console.log = () => {};
        await compileArtifact({ source: docs, out: path.join(dir, 'bge.pikelet'), 'encoder-model': bge.model });
        await compileArtifact({ source: docs, out: path.join(dir, 'bge-np.pikelet'), 'encoder-model': bge.model, 'encoder-query-prefix': '' });
        await compileArtifact({ source: docs, out: path.join(dir, 'bge-pp.pikelet'), 'encoder-model': bge.model, 'encoder-query-prefix': '', 'encoder-passage-prefix': 'passage: ' });
        await compileArtifact({ source: docs, out: path.join(dir, 'bge-cls.pikelet'), 'encoder-model': bge.model, 'encoder-query-prefix': '', 'encoder-pooling': 'cls' });
    } finally { console.log = quiet; }
    check('a finished compile leaves no embedding checkpoint behind',
        !fs.existsSync(path.join(dir, 'bge.pikelet.embeddings-checkpoint')) && !fs.existsSync(path.join(dir, 'bge-np.pikelet.embeddings-checkpoint')));
    // A failure after embedding (here the output path is a directory, so the
    // final copy fails) keeps the checkpoint and says how to resume; the
    // rerun reuses every embedding and writes the same pack.
    const blocked = path.join(dir, 'blocked.pikelet');
    fs.mkdirSync(blocked);
    let failure = '';
    try {
        console.log = () => {};
        await compileArtifact({ source: docs, out: blocked, 'encoder-model': bge.model, force: true });
    } catch (err) { failure = String(err?.message); } finally { console.log = quiet; }
    check('a compile that fails after embedding keeps its checkpoint and says how to resume',
        fs.existsSync(`${blocked}.embeddings-checkpoint`) && /saved in .*blocked\.pikelet\.embeddings-checkpoint; run the same command again/.test(failure), failure);
    fs.rmdirSync(blocked);
    const resumeLog = [];
    try {
        console.log = (m) => resumeLog.push(String(m));
        await compileArtifact({ source: docs, out: blocked, 'encoder-model': bge.model });
    } finally { console.log = quiet; }
    check('the rerun reuses every saved embedding', resumeLog.some((m) => /^Resuming: (\d+) of \1 embeddings/.test(m)), resumeLog.filter((m) => /Resum|Embedd/.test(m)).join(' | '));
    check('and writes the same pack as an uninterrupted compile, then removes the checkpoint',
        fs.readFileSync(blocked).equals(fs.readFileSync(path.join(dir, 'bge.pikelet'))) && !fs.existsSync(`${blocked}.embeddings-checkpoint`));
    const pack = await openPikeletFile(path.join(dir, 'bge.pikelet'));
    // The encoder loads on the first query; until then info() summarizes it.
    const { results } = await pack.query('why does dough get bigger when baking', { k: 1 });
    const declaration = pack.info().encoder || {};
    check('the pack declares BGE-small with its 12-layer layout and licence',
        declaration.model === bge.model && declaration.layout?.L === 12 && declaration.license === 'mit', JSON.stringify(declaration).slice(0, 300));
    check('queries carry the registry query prefix, passages none',
        declaration.prefixPolicy?.query === bge.queryPrefix && declaration.prefixPolicy?.passage === '', JSON.stringify(declaration.prefixPolicy));
    check('the BGE pack fuses with lexical weight 0.25', pack.info().fusion?.lexicalWeight === 0.25, JSON.stringify(pack.info().fusion));
    const minilmWeighted = await pack.query('why does dough get bigger when baking', { k: 1, fusion: { lexicalWeight: 0.5 } });
    check('a per-call fusion option overrides the BGE default', minilmWeighted.results.length === 1);
    check('the BGE pack answers a paraphrased question', /bread/.test(results[0]?.title || results[0]?.text || ''), JSON.stringify(results[0]).slice(0, 200));
    await pack.close();
    const noPrefix = await openPikeletFile(path.join(dir, 'bge-np.pikelet'));
    await noPrefix.query('rust', { k: 1 });
    check('--encoder-query-prefix "" turns the prefix off', (noPrefix.info().encoder || {}).prefixPolicy?.query === '');
    await noPrefix.close();

    // Each encoder option must change what runs, not only what is declared.
    // Query side: query(text) must rank exactly as query(text, { vector })
    // with the vector embedded here under the declared prefix and pooling.
    // Build side: a record's stored vector must be the embedding of its text
    // under the declared passage prefix and pooling; the u8 index puts that
    // embedding within ~1e-3 of the row, and a wrong prefix or pooling ~5e-2
    // or more away.
    console.log('encoder options change execution');
    const embedOne = async (text, pooling = 'mean') => (await embedChunksWithInlineTransformer([{ text }], configFor(weightsPath, pooling), () => {}, process.cwd()))[0];
    const ranking = async (p, text, options = {}) => (await p.query(text, { k: 3, retrieval: 'vector', ...options })).results.map((r) => [r.id, r.distance]);
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const nearest = async (p, vector) => (await p.query('x', { k: 1, retrieval: 'vector', vector })).results[0];
    const question = 'why does dough get bigger when baking';
    const packs = {};
    for (const name of ['bge', 'bge-np', 'bge-pp', 'bge-cls']) packs[name] = await openPikeletFile(path.join(dir, `${name}.pikelet`));
    const asDeclared = await ranking(packs.bge, question);
    check('the declared query prefix is applied to queries',
        same(asDeclared, await ranking(packs.bge, question, { vector: await embedOne(`${bge.queryPrefix}${question}`) }))
        && !same(asDeclared, await ranking(packs.bge, question, { vector: await embedOne(question) })), JSON.stringify(asDeclared));
    const npRanking = await ranking(packs['bge-np'], question);
    check('--encoder-query-prefix "" embeds the bare query',
        same(npRanking, await ranking(packs['bge-np'], question, { vector: await embedOne(question) })), JSON.stringify(npRanking));
    const clsDeclaration = (packs['bge-cls'].info().encoder || {});
    check('--encoder-pooling cls is declared, with first-window long inputs',
        clsDeclaration.pooling === 'cls' && clsDeclaration.longInputs === 'first-window-cls', JSON.stringify(clsDeclaration).slice(0, 300));
    const clsRanking = await ranking(packs['bge-cls'], question);
    check('--encoder-pooling cls pools queries from [CLS]',
        same(clsRanking, await ranking(packs['bge-cls'], question, { vector: await embedOne(question, 'cls') }))
        && !same(clsRanking, await ranking(packs['bge-cls'], question, { vector: await embedOne(question, 'mean') })), JSON.stringify(clsRanking));
    check('--encoder-passage-prefix is declared',
        (packs['bge-pp'].info().encoder || {}).prefixPolicy?.passage === 'passage: ');
    const record = await packs['bge-np'].record(0);
    const rows = {
        plain: await nearest(packs['bge-np'], await embedOne(record.text)),
        prefixed: await nearest(packs['bge-pp'], await embedOne(`passage: ${record.text}`)),
        prefixedWithout: await nearest(packs['bge-pp'], await embedOne(record.text)),
        cls: await nearest(packs['bge-cls'], await embedOne(record.text, 'cls')),
        clsAsMean: await nearest(packs['bge-cls'], await embedOne(record.text, 'mean')),
    };
    const detail = JSON.stringify(Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, [r.id, r.distance]])));
    check('without options, a record is stored as the embedding of its text',
        rows.plain.id === 0 && rows.plain.distance < 0.005, detail);
    check('--encoder-passage-prefix is applied to every stored passage',
        rows.prefixed.id === 0 && rows.prefixed.distance < 0.005 && !(rows.prefixedWithout.id === 0 && rows.prefixedWithout.distance < 0.02), detail);
    check('--encoder-pooling cls pools stored passages from [CLS]',
        rows.cls.id === 0 && rows.cls.distance < 0.005 && !(rows.clsAsMean.id === 0 && rows.clsAsMean.distance < 0.02), detail);
    for (const p of Object.values(packs)) await p.close();
    await rejects('another model without --encoder-weights is refused and the built-in ones are named',
        () => compileArtifact({ source: docs, out: path.join(dir, 'x.pikelet'), 'encoder-model': 'some/other-model' }),
        /requires --encoder-weights.*BAAI\/bge-small-en-v1\.5/s);
    fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
