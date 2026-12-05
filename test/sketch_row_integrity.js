// Sketch format-2 row integrity conformance: interleaved digest blocks,
// page-hash anchoring in the resident prefix, per-read verification in
// fetchRows (full and staged tiers), version-1 compatibility, and result
// parity between the two layouts.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Pikelet = require('pikelet-wasm/hnsw');
const { PikeletSketchArtifact, exportSketchArtifact } = require('../packages/pikelet-wasm/src/artifact/pikelet-artifact.js');

let passed = 0, failed = 0;
function check(label, cond, detail) {
    if (cond) { passed++; console.log('  ok:', label); }
    else { failed++; console.log('  FAIL:', label, detail ? `— ${detail}` : ''); }
}
async function rejects(label, fn, pattern) {
    try {
        await fn();
        check(label, false, 'resolved instead of throwing');
    } catch (err) {
        const ok = pattern.test(String(err.message));
        check(label, ok, ok ? '' : `threw: ${String(err.message).slice(0, 120)}`);
    }
}
function mulberry32(a) {
    return function () {
        a |= 0; a = a + 0x6D2B79F5 | 0;
        let t = Math.imul(a ^ a >>> 15, 1 | a);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
}

function makeIndex(dim, count, seed) {
    const rand = mulberry32(seed);
    const qdata = new Uint8Array(count * dim);
    const scales = new Float32Array(count);
    const offsets = new Float32Array(count);
    for (let i = 0; i < count; i++) {
        const v = new Float32Array(dim);
        let n = 0;
        for (let d = 0; d < dim; d++) { const x = rand() * 2 - 1; v[d] = x; n += x * x; }
        n = 1 / Math.sqrt(n);
        let mn = Infinity, mx = -Infinity;
        for (let d = 0; d < dim; d++) { v[d] *= n; if (v[d] < mn) mn = v[d]; if (v[d] > mx) mx = v[d]; }
        const s = (mx - mn) / 255 || 1e-12;
        scales[i] = s; offsets[i] = mn;
        for (let d = 0; d < dim; d++) {
            const b = Math.round((v[d] - mn) / s);
            qdata[i * dim + d] = b < 0 ? 0 : b > 255 ? 255 : b;
        }
    }
    return { dim, count, metric: 1, qdata, scales, offsets };
}

function queryFor(index, id) {
    const q = new Float32Array(index.dim);
    for (let d = 0; d < index.dim; d++) q[d] = index.offsets[id] + index.scales[id] * index.qdata[id * index.dim + d];
    return q;
}

async function main() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-rowint-'));
    const dim = 32, count = 500; // 500 rows -> partial last 16-row block
    const index = makeIndex(dim, count, 42);
    const opts = { sketchDims: 16, sketchBits: 8, recommendedRerank: 40 };
    const v2Path = path.join(tmp, 'v2.pikelet-sketch');
    const wideBlocksPath = path.join(tmp, 'v2-64.pikelet-sketch');
    const v2m = exportSketchArtifact(index, v2Path, opts);
    exportSketchArtifact(index, wideBlocksPath, { ...opts, rowsPerBlock: 64 });

    console.log('1. builder');
    check('the manifest reports formatVersion 2 with 16-row/16-byte blocks',
        v2m.formatVersion === 2 && v2m.rowIntegrity.rowsPerBlock === 16 && v2m.rowIntegrity.rowDigestBytes === 16
        && v2m.rowIntegrity.blocks === Math.ceil(count / 16));
    // Against the same rows with no digests: header, affine table and
    // sketches, aligned, then the bare rows.
    const bare = Math.ceil((256 + count * 8 + count * 16) / 16) * 16 + count * dim;
    const overhead = fs.statSync(v2Path).size - bare;
    check(`the overhead is digest pages + page table (+${overhead} bytes)`,
        overhead > 0 && overhead <= v2m.rowIntegrity.blocks * (16 * 16 + 32) + 16);
    // Format 1 (no per-row digests) was dropped in 0.17: neither written
    // nor read.
    await rejects('builder refuses rowIntegrity: false (format 1)', async () => {
        exportSketchArtifact(index, path.join(tmp, 'v1.pikelet-sketch'), { ...opts, rowIntegrity: false });
    }, /rowIntegrity: false \(sketch format 1\) is no longer supported/);
    {
        const v1Bytes = fs.readFileSync(v2Path);
        v1Bytes.writeUInt32LE(1, 4);
        const v1Path = path.join(tmp, 'v1.pikelet-sketch');
        fs.writeFileSync(v1Path, v1Bytes);
        await rejects('reader refuses a format-1 header', () => PikeletSketchArtifact.openFile(v1Path),
            /Sketch artifact format 1 is no longer supported/);
    }

    // rowDigestBytes below 16 gives a second-preimage resistance of only
    // 2^(8*rowDigestBytes) hash evaluations — 2^64 at the old floor of 8,
    // not tamper evidence against anyone who cares — so the builder must
    // refuse it even though readers still accept it (spec/SKETCH_PROFILE.md).
    await rejects('builder refuses rowDigestBytes below the 16-byte floor', async () => {
        exportSketchArtifact(index, path.join(tmp, 'weak.pikelet-sketch'), { ...opts, rowDigestBytes: 8 });
    }, /rowDigestBytes must be an integer in \[16, 32\]/);
    check('builder accepts rowDigestBytes at the floor',
        exportSketchArtifact(index, path.join(tmp, 'floor.pikelet-sketch'), { ...opts, rowDigestBytes: 16 }).rowIntegrity.rowDigestBytes === 16);

    console.log('2. parity and per-read verification (full open)');
    const wide = await PikeletSketchArtifact.openFile(wideBlocksPath);
    const v2 = await PikeletSketchArtifact.openFile(v2Path);
    check('v2 opens with residentVerified and per-row geometry', v2.stats().residentVerified
        && v2.formatVersion === 2 && v2.rowsPerBlock === 16 && v2.rowDigestBytes === 16);
    let same = true;
    for (let q = 0; q < 12; q++) {
        const query = queryFor(index, q * 37 % count);
        const a = (await wide.search(query, 10)).results;
        const b = (await v2.search(query, 10)).results;
        if (JSON.stringify(a) !== JSON.stringify(b)) same = false;
    }
    check('16-row and 64-row blocks return identical results for identical rows', same);
    const bulk = await v2.fetchRows(Array.from({ length: count }, (_, i) => i), {});
    check('bulk fetch of every row verifies and returns all rows (partial last block)', bulk.size === count
        && Buffer.from(bulk.get(count - 1)).equals(Buffer.from(index.qdata.subarray((count - 1) * dim, count * dim))));
    const splitFetch = await (async () => {
        v2.clearCache();
        const before = v2.stats().rangeRequests;
        await v2.fetchRows([0, 250, 499], { maxRangeBytes: 8192, gap: 0 });
        return v2.stats().rangeRequests - before;
    })();
    check('scattered blocks fetch as separate bounded runs', splitFetch === 3, `${splitFetch} runs`);
    {
        // Rows 0 and 40 coalesce into one run over blocks 0-2: the rows of
        // block 1 (the gap) and the rest of blocks 0 and 2 up to row 40 ride
        // along and are cached, so a later fetch inside that span is free.
        v2.clearCache();
        const before = v2.stats();
        const got = await v2.fetchRows([0, 40], { gap: 1 << 20 });
        const mid = v2.stats();
        check('a coalesced read caches the rows it carried', mid.rangeRequests - before.rangeRequests === 1
            && mid.cachedRows === 41 && mid.coalescedRowsCached - before.coalescedRowsCached === 39 && got.size === 2);
        const again = await v2.fetchRows([1, 17, 39], { gap: 1 << 20 });
        check('rows a coalesced read carried are served without a read', v2.stats().rangeRequests === mid.rangeRequests
            && Buffer.from(again.get(17)).equals(Buffer.from(index.qdata.subarray(17 * dim, 18 * dim))));
        const rest = await v2.fetchRows([41], { gap: 1 << 20 });
        check('a row past the run still reads', v2.stats().rangeRequests === mid.rangeRequests + 1 && rest.size === 1);
    }
    await wide.close();
    await v2.close();

    console.log('3. tamper detection');
    const raw = fs.readFileSync(v2Path);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const vectorsOffset = view.getUint32(44, true);
    const pageTableOffset = view.getUint32(176, true);
    const pageBytes = 16 * 16;
    const blockBytes = pageBytes + 16 * dim;
    const tamper = async (label, mutate, pattern, { search } = {}) => {
        const bytes = Buffer.from(raw);
        mutate(bytes);
        const p = path.join(tmp, 'tampered.pikelet-sketch');
        fs.writeFileSync(p, bytes);
        if (pattern === null) {
            const art = await PikeletSketchArtifact.openFile(p);
            const out = await art.search(queryFor(index, 3), 5);
            check(label, out.results.length === 5);
            await art.close();
            return;
        }
        await rejects(label, async () => {
            const art = await PikeletSketchArtifact.openFile(p, search ? {} : undefined);
            try {
                await art.search(queryFor(index, 3), 5, { rerank: count });
            } finally {
                await art.close().catch(() => {});
            }
        }, pattern);
    };
    // Row byte in block 2: open succeeds (lazy), the fetch that touches it fails.
    await tamper('a tampered row fails its digest on the read that fetches it',
        (b) => { b[vectorsOffset + 2 * blockBytes + pageBytes + 5] ^= 0xff; }, /row failed digest verification/);
    // Digest page byte: the block's page hash no longer matches the table.
    await tamper('a tampered digest page fails against the resident page table',
        (b) => { b[vectorsOffset + 2 * blockBytes + 3] ^= 0xff; }, /digest page failed hash verification/);
    // A tampered row a coalesced read only carried (block 1, between the
    // requested rows 0 and 40) neither fails the fetch nor enters the
    // cache; requesting it later reads it again and fails then. Likewise
    // a tampered digest page of a gap block.
    for (const [what, offset] of [['row', vectorsOffset + blockBytes + pageBytes + 5], ['digest page', vectorsOffset + blockBytes + 3]]) {
        const bytes = Buffer.from(raw);
        bytes[offset] ^= 0xff;
        const p = path.join(tmp, 'tampered-gap.pikelet-sketch');
        fs.writeFileSync(p, bytes);
        const art = await PikeletSketchArtifact.openFile(p);
        const got = await art.fetchRows([0, 40], { gap: 1 << 20 });
        check(`a tampered ${what} a coalesced read only carried does not fail the fetch`, got.size === 2);
        const reads = art.stats().rangeRequests;
        await rejects(`... and is read again and rejected when requested (${what})`,
            () => art.fetchRows([16], { gap: 1 << 20 }), what === 'row' ? /row failed digest verification/ : /digest page failed hash verification/);
        check(`... the tampered ${what}'s block was not served from the cache`, art.stats().rangeRequests === reads + 1);
        await art.close();
    }
    // Page-table byte: resident prefix hash fails at open.
    await tamper('a tampered page table fails residentSha256 at open',
        (b) => { b[pageTableOffset + 7] ^= 0xff; }, /resident prefix failed hash verification/);
    // A consistent rewrite of row + digest page + page table defeats the
    // sketch's own chain only if the header hash is also rewritten — which
    // any container that commits to the header (the complete profile) pins.
    // Standalone, rewriting all three plus residentSha256 is the documented
    // limit of a bare sketch file.
    // verify:false skips row verification.
    {
        const bytes = Buffer.from(raw);
        bytes[vectorsOffset + 2 * blockBytes + pageBytes + 5] ^= 0xff;
        const p = path.join(tmp, 'skipverify.pikelet-sketch');
        fs.writeFileSync(p, bytes);
        const art = await PikeletSketchArtifact.openFile(p, { verify: false });
        const out = await art.search(queryFor(index, 3), 5, { rerank: count });
        check('verify:false serves tampered rows (explicit opt-out)', out.results.length === 5);
        await art.close();
    }

    console.log('4. staged micro tier (v2)');
    const stagedPath = path.join(tmp, 'staged.pikelet-sketch');
    exportSketchArtifact(index, stagedPath, { ...opts, microDims: 8, microBits: 8 });
    const staged = await PikeletSketchArtifact.openFile(stagedPath, { staged: true });
    check('staged v2 opens in the micro tier with the page table resident', staged.tier === 'micro' && !!staged.pageTable);
    const microOut = await staged.search(queryFor(index, 7), 5);
    check('micro-tier search verifies rows through the stage-1 page table', microOut.tier === 'micro' && microOut.results.length === 5);
    await staged.fullyResident;
    const fullOut = await staged.search(queryFor(index, 7), 5);
    check('full tier after staged boot still serves', fullOut.tier === 'full' && fullOut.results.length === 5);
    await staged.close();
    // A tampered row is caught during the micro window too.
    const stagedRaw = fs.readFileSync(stagedPath);
    const sview = new DataView(stagedRaw.buffer, stagedRaw.byteOffset, stagedRaw.byteLength);
    const sVectors = sview.getUint32(44, true);
    const tamperedStaged = Buffer.from(stagedRaw);
    tamperedStaged[sVectors + pageBytes + 1] ^= 0xff; // row in block 0
    const tsPath = path.join(tmp, 'staged-tampered.pikelet-sketch');
    fs.writeFileSync(tsPath, tamperedStaged);
    await rejects('a tampered row fails during the staged micro window', async () => {
        const art = await PikeletSketchArtifact.openFile(tsPath, { staged: true });
        try {
            await art.search(queryFor(index, 0), 5, { rerank: count });
        } finally {
            await art.close().catch(() => {});
        }
    }, /row failed digest verification|digest page failed/);

    console.log('5. verifyVectors covers the interleaved region');
    const vv = await PikeletSketchArtifact.openFile(v2Path);
    check('verifyVectors passes on a clean v2 artifact', await vv.verifyVectors() === true && vv.stats().vectorsVerified);
    await vv.close();

    console.log('6. batched row digests match single digests');
    const { sha256Bytes, sha256BytesAsync, sha256ManyAsync } = require('../packages/pikelet-wasm/src/artifact/pikelet-artifact-common.js');
    const rand = mulberry32(7);
    const inputs = [new Uint8Array(0), ...Array.from({ length: 40 }, (_, i) => Uint8Array.from({ length: 1 + i * 37 }, () => Math.floor(rand() * 256)))];
    const many = await sha256ManyAsync(inputs);
    const hex = (d) => Buffer.from(d).toString('hex');
    check('sha256ManyAsync matches sha256Bytes for every input', many.length === inputs.length
        && inputs.every((b, i) => hex(many[i]) === hex(sha256Bytes(b))));
    check('sha256ManyAsync matches sha256BytesAsync (crypto.subtle)', (await Promise.all(inputs.map((b) => sha256BytesAsync(b))))
        .every((d, i) => hex(d) === hex(many[i])));
    check('sha256ManyAsync of no inputs is empty', (await sha256ManyAsync([])).length === 0);

    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`\nSketch row integrity: ${passed} passed, ${failed} failed`);
    process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((err) => { console.error(err); process.exit(1); });
