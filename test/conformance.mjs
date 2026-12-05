// Format-2 conformance (conformance/README.md): the frozen packs open in
// this reader and return what expected.json records. The committed packs
// are checked on every run. The self-contained base (~25 MiB, a release
// asset) is checked when it is present: at $PIKELET_CONFORMANCE_BASE, or in
// the cache after a run with --fetch, which downloads and hash-checks it.
//
//   node test/conformance.mjs [--fetch]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openPack } from 'pikelet-wasm/complete';
import { hostEncode } from '../conformance/host-encoder.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'conformance');
const PACKS = path.join(DIR, 'packs');
const expected = JSON.parse(fs.readFileSync(path.join(DIR, 'expected.json'), 'utf8'));
const tolerance = expected.distanceTolerance;

let passed = 0;
let failed = 0;
const check = (label, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok: ${label}`); } else { failed++; console.log(`  FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
};
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// --- where the release-asset base is --------------------------------------
const baseFacts = expected.packs['conformance-docs'].files['conformance-docs.pikelet'];
const cacheDir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'pikelet', 'conformance');
const cached = path.join(cacheDir, `${baseFacts.sha256}.pikelet`);
async function locateBase() {
  if (process.env.PIKELET_CONFORMANCE_BASE) return process.env.PIKELET_CONFORMANCE_BASE;
  if (fs.existsSync(cached)) return cached;
  if (!process.argv.includes('--fetch')) return null;
  const res = await fetch(baseFacts.url);
  if (!res.ok) throw new Error(`fetching ${baseFacts.url}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (sha256(bytes) !== baseFacts.sha256) throw new Error(`${baseFacts.url} does not have the recorded sha256`);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(`${cached}.tmp`, bytes);
  fs.renameSync(`${cached}.tmp`, cached);
  return cached;
}

// Each named file, from conformance/packs/ or (the base) where it was found.
function filePath(name, basePath) {
  return name === 'conformance-docs.pikelet' ? basePath : path.join(PACKS, name);
}

async function checkPack(name, spec, basePath) {
  console.log(`conformance: ${name}`);
  for (const [file, facts] of Object.entries(spec.files)) {
    const bytes = fs.readFileSync(filePath(file, basePath));
    check(`${file} is the frozen file (${facts.bytes} bytes, sha256 ${facts.sha256.slice(0, 12)}…)`,
      bytes.length === facts.bytes && sha256(bytes) === facts.sha256);
  }
  const members = spec.open.map((f) => filePath(f, basePath));
  const options = spec.hostEncoder ? { encodeQuery: hostEncode } : {};
  const pack = await openPack(members.length === 1 ? members[0] : members, options);
  try {
    const info = pack.info();
    for (const key of ['identity', 'profile', 'dim', 'metric', 'records', 'liveRecords', 'baseIdentity']) {
      if (spec[key] === undefined) continue;
      check(`info().${key} is ${String(spec[key]).slice(0, 16)}`, info[key] === spec[key], String(info[key]));
    }
    let digestsMatch = true;
    for (const [id, want] of Object.entries(spec.recordTextSha256)) {
      const r = await pack.record(Number(id));
      const got = r && !r.tombstoned ? sha256(Buffer.from(`${r.title}\n${r.text}`, 'utf8')) : null;
      if (got !== want) { digestsMatch = false; console.log(`    record ${id}: ${got} != ${want}`); }
    }
    check(`all ${Object.keys(spec.recordTextSha256).length} records read back unchanged`, digestsMatch);
    if (spec.tombstoned) {
      const dead = [];
      for (let id = 0; id < info.records; id++) if ((await pack.record(id))?.tombstoned) dead.push(id);
      check('the removed and superseded records are tombstoned', JSON.stringify(dead) === JSON.stringify(spec.tombstoned), JSON.stringify(dead));
      for (const [oldId, newId] of Object.entries(spec.successorOf || {})) {
        check(`record ${oldId}'s successor is ${newId}`, (await pack.record(Number(oldId))).currentSuccessor === newId);
      }
    }
    for (const q of spec.queries) {
      // A host-encoder pack is queried both ways: by the recorded vector, and
      // by text through the host encoder, which must agree.
      const runs = q.vector ? [['vector', { vector: Float32Array.from(q.vector) }], ['text', {}]] : [['text', {}]];
      for (const [how, extra] of runs) {
        const { results } = await pack.query(q.text, { k: q.k, retrieval: q.retrieval, ...extra });
        const same = results.length === q.results.length && results.every((r, i) => r.id === q.results[i].id
          && Math.abs(r.distance - q.results[i].distance) <= tolerance
          && (q.results[i].layer === undefined || r.layer === q.results[i].layer));
        check(`"${q.text}" (${how}) returns the recorded ids and distances`, same,
          JSON.stringify(results.map((r) => [r.id, r.distance])));
      }
    }
  } finally {
    await pack.close();
  }
}

// A damaged record must be refused, not served: flip one byte of a record's
// text in the committed host pack and read it.
async function checkTamper() {
  console.log('conformance: a damaged record is refused');
  const bytes = Buffer.from(fs.readFileSync(path.join(PACKS, 'host-cosine.pikelet')));
  const at = bytes.indexOf(Buffer.from('wild yeast'));
  check('the record text is stored where it can be found', at > 0);
  bytes[at] ^= 0x20;
  const tampered = path.join(os.tmpdir(), `pikelet-conformance-${process.pid}.pikelet`);
  fs.writeFileSync(tampered, bytes);
  const pack = await openPack(tampered, { encodeQuery: hostEncode });
  try {
    let refused = false;
    for (let id = 0; id < pack.info().records && !refused; id++) {
      try { await pack.record(id); } catch { refused = true; }
    }
    check('reading the damaged record fails its digest', refused);
  } finally {
    await pack.close();
    fs.rmSync(tampered, { force: true });
  }
}

await checkPack('host-cosine', expected.packs['host-cosine']);
await checkPack('host-l2', expected.packs['host-l2']);
await checkTamper();
const basePath = await locateBase();
if (basePath) {
  await checkPack('conformance-docs', expected.packs['conformance-docs'], basePath);
  await checkPack('conformance-docs-chain', expected.packs['conformance-docs-chain'], basePath);
  // The head alone: its parent locator names the base beside it.
  console.log('conformance: the chain opened by its head');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-conformance-chain-'));
  try {
    fs.copyFileSync(basePath, path.join(dir, 'conformance-docs.pikelet'));
    fs.copyFileSync(path.join(PACKS, 'conformance-docs.0001.pikelet'), path.join(dir, 'conformance-docs.0001.pikelet'));
    const head = await openPack(path.join(dir, 'conformance-docs.0001.pikelet'));
    check('openPack(head) finds the base and reports the chain identity',
      head.info().identity === expected.packs['conformance-docs-chain'].identity);
    await head.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
} else {
  console.log('conformance: the self-contained base was not checked (run with --fetch, or set PIKELET_CONFORMANCE_BASE)');
}

console.log(`\nConformance: ${passed} passed, ${failed} failed${basePath ? '' : ' (committed packs only)'}`);
process.exitCode = failed > 0 ? 1 : 0;
