// The one-file reader: open a .pikelet (spec/COMPLETE_PROFILE.md) and query
// it. Environment-neutral — the same module runs in Node (file path or
// range source) and the browser (HTTP range source, via a bundler for the
// CJS sketch-reader dependency). The query path needs no core HNSW engine:
// encoder, sketch reference scan, hydration, and grounding all run in
// pure JS; kind-3 artifacts load the reader-owned transformer WASM kernels,
// and at scale the resident scan optionally accelerates through the
// engine's SIMD scan kernel (options.sketchScanner — auto-staged in Node,
// injected in browsers), which only ever changes speed, never results.
//
//   const search = await openPikeletFile('docs.pikelet');           // Node
//   const search = await openPikeletFile(httpRangeSource(url));     // browser
//   const out = await search.query('how do workers restore snapshots');
//
// Every byte of the artifact is untrusted input (contract section 7): each
// offset, length, and count is validated — safe integer, within the header's
// fileBytes and the source's size, under the per-open read budget — before a
// read is issued or a buffer allocated, and every read must return exactly
// the bytes asked for. Files carry per-record corpus digests (format 2,
// profile pikelet-complete-v2), so each hydrated record is verified on its
// own range read. Format 1, the Pancake-era profile strings and the
// student-inline encoder kind were dropped in 0.17: such a file is refused
// with a message saying it needs recompiling.

import { openLexicalIndex, openLexicalIndexLazy } from './lexical.mjs';
import { retrieve, queryK, queryText, queryVector } from './retrieve.mjs';
import { parseRowMapSegment } from './rowmap.mjs';
import { PikeletSketchArtifact } from '../src/artifact/pikelet-artifact.js';
import { blobCacheGet, blobCachePut, verifySegmentSha256 } from '../src/artifact/pikelet-artifact-common.js';
import { MAGIC, HEADER_BYTES, TABLE_ENTRY_BYTES, KINDS, KIND_NAMES } from './format.mjs';

import {
    KERNEL_LAYOUT, KERNEL_MAX_LAYERS, expectedBlobBytes, parseInlineTransformerEncoder,
    createInlineTransformerEmbedder, INLINE_TEST_VECTOR_TEXTS,
    buildInlineTestVectors, verifyInlineTestVectors,
    validateExpectedEmbedding, validateTestVectorTolerance,
    MAX_TEST_VECTORS, MAX_TEST_VECTOR_WINDOWS, MAX_TEST_VECTOR_TOKENS, MAX_HOST_TEST_VECTOR_CHARS,
    yieldToEventLoop,
} from './inline-transformer.mjs';

export { httpRangeSource } from './sources.mjs';
// Re-exported for the builder side and the BEIR benchmarks: an in-memory
// lexical searcher over the segment bytes buildLexicalSegment assembled,
// before the artifact is written to disk.
export { openLexicalIndex } from './lexical.mjs';
export { fuseCandidates, FUSION_DEFAULTS, ENCODER_FUSION_DEFAULTS, fusionDefaultsFor } from './fusion.mjs';
import { fusionDefaultsFor } from './fusion.mjs';
export { LEXICAL_CANDIDATES, LEXICAL_CUTOFF } from './retrieve.mjs';
export {
    KERNEL_LAYOUT, KERNEL_MAX_LAYERS, expectedBlobBytes, parseInlineTransformerEncoder,
    createInlineTransformerEmbedder, INLINE_TEST_VECTOR_TEXTS,
    buildInlineTestVectors, verifyInlineTestVectors,
    validateExpectedEmbedding, validateTestVectorTolerance,
    MAX_TEST_VECTORS, MAX_TEST_VECTOR_WINDOWS, MAX_TEST_VECTOR_TOKENS, MAX_HOST_TEST_VECTOR_CHARS,
};

// Supported container formats: header formatVersion -> manifest profile.
export const SUPPORTED_PROFILES = Object.freeze({ 2: 'pikelet-complete-v2' });
// What a file from before 0.17 hears instead of a bare "unsupported".
const RECOMPILE = 'it was built by a Pikelet release before 0.17; recompile it from its source';
export const CORPUS_LAYOUT_V2 = 'records-v2';

// Read budgets. Open-path reads (manifest, segment table, query-interp,
// corpus tables, evaluation) default to DEFAULT_OPEN_READ_BYTES per read and
// are configurable per open via options.maxReadBytes; Infinity defers to
// the absolute backstop. Records hydrate under options.maxRecordBytes.
const DEFAULT_OPEN_READ_BYTES = 256 * 1024 * 1024;
const MAX_ARTIFACT_READ_BYTES = 2 * 1024 * 1024 * 1024;
const DEFAULT_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_SEGMENTS = 64;
const MAX_RECORDS = 2 ** 31 - 1;
const MAX_PAGE_RECORDS = 65536;
const DIGEST_PAGE_CACHE = 64;
const RECORD_CACHE = 256;
// The embedded index is a .pikelet-sketch artifact (SKETCH_PROFILE.md);
// its fixed-size header is what format 2 commits to in the manifest.
const SKETCH_HEADER_BYTES = 256;
// Query-interpretation segments above this size open lazily (kind 3's
// inline encoder is ~25 MiB); smaller ones keep the one-read eager path.
const LAZY_QI_BYTES = 4 * 1024 * 1024;
// Lexical segments above this size open lazily too (a wiki-scale inverted
// index runs to tens of MiB): only the header and doclen array become
// resident, term lookups interpolate into the remote table. Lazy reads are
// committed via the manifest digest but not individually verified — the
// transitional stance format-1 sketch rows carry — until verifyLexical()
// streams the whole segment. options.lazyLexicalBytes overrides the size.
const LAZY_LEXICAL_BYTES = 8 * 1024 * 1024;
// The resident sketch scan is O(count * sketchDims) per query in pure JS,
// about 6 ms per million cells against about 0.6 ms for the engine's SIMD
// kernel. At or above this many cells the reader stages that kernel in the
// background (Node only; browser bundles inject one via
// options.sketchScanner) and serves queries from it once staged; the JS scan
// serves until then. Staging loads the engine once per process (~0.2 s,
// ~12 MiB) and copies one byte per cell, so at this size it pays for itself
// after a few dozen queries, and below it the per-query saving is too small.
const SCANNER_AUTO_CELLS = 1024 * 1024;
// The scanner's candidate output buffers are sized once at creation; the
// sketch reader falls back to the JS scan for any query whose C exceeds
// this, so an oversized rerank degrades speed, never recall.
const SCANNER_MAX_RERANK = 4096;

function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}
const METRIC_NAMES = { 0: 'l2', 1: 'cosine' };

const decoder = new TextDecoder();
const MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

function toHex(bytes) {
    let out = '';
    for (const b of bytes) out += b.toString(16).padStart(2, '0');
    return out;
}

const isSha256Hex = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// SHA-256 via WebCrypto, with a node:crypto fallback gated on an actual Node
// runtime check: a browser can lack crypto.subtle too, and importing
// node:crypto there fails with an opaque module error instead of the clear
// one below. Fails closed either way.
async function sha256hex(bytes) {
    if (globalThis.crypto?.subtle) {
        return toHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
    }
    if (typeof process !== 'undefined' && process.versions?.node) {
        const { createHash } = await import(/* webpackIgnore: true */ /* @vite-ignore */ 'node:crypto');
        return createHash('sha256').update(bytes).digest('hex');
    }
    throw new Error('No crypto backend available (crypto.subtle is missing) — '
        + 'cannot verify artifact integrity in this environment');
}

function asUint8Array(bytes) {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    throw new Error('.pikelet range source returned a non-binary value');
}

function resolveBudget(value, label, fallback) {
    if (value === undefined) return fallback;
    if (value === Infinity) return MAX_ARTIFACT_READ_BYTES;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new Error(`${label} must be a positive number or Infinity`);
    }
    return Math.min(value, MAX_ARTIFACT_READ_BYTES);
}

// u64 fields become JS numbers only when they are exactly representable.
function u64(view, offset, label) {
    const big = view.getBigUint64(offset, true);
    if (big > MAX_SAFE_BIG) throw new Error(`.pikelet ${label} exceeds the safe integer range`);
    return Number(big);
}

// Validate an artifact-derived (offset, length) before touching the source:
// safe non-negative integers, no overflow, within the read budget, within
// the header's fileBytes, and within the source's size when it reports one.
function checkRange(source, offset, length, label, limit, fileBytes) {
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
        || offset < 0 || length < 0 || !Number.isSafeInteger(offset + length)) {
        throw new Error(`.pikelet ${label} range is out of bounds`);
    }
    if (length > limit) {
        throw new Error(`.pikelet ${label} read of ${length} bytes exceeds the ${limit}-byte read budget`);
    }
    if (fileBytes !== undefined && offset + length > fileBytes) {
        throw new Error(`.pikelet ${label} range extends past the file (${offset}+${length} > ${fileBytes})`);
    }
    if (Number.isSafeInteger(source.size) && offset + length > source.size) {
        throw new Error(`.pikelet ${label} range extends past the source (${offset}+${length} > ${source.size})`);
    }
}

async function readChecked(source, offset, length, label, limit, fileBytes) {
    checkRange(source, offset, length, label, limit, fileBytes);
    const bytes = asUint8Array(await source.read(offset, length));
    if (bytes.length !== length) {
        throw new Error(`.pikelet ${label} read returned ${bytes.length} of ${length} bytes (truncated or misbehaving source)`);
    }
    return bytes;
}

async function fileSource(filePath) {
    const fs = await import(/* webpackIgnore: true */ /* @vite-ignore */ 'node:fs');
    let fd = fs.openSync(filePath, 'r');
    let size;
    try {
        size = fs.fstatSync(fd).size;
    } catch (err) {
        fs.closeSync(fd);
        throw err;
    }
    return {
        size,
        preferredParallelism: Infinity,
        preferredGapBytes: 2048,
        async read(offset, length) {
            if (fd === null) throw new Error('.pikelet file source is closed');
            const buffer = new Uint8Array(length);
            let bytesRead = 0;
            while (bytesRead < length) {
                const chunk = fs.readSync(fd, buffer, bytesRead, length - bytesRead, offset + bytesRead);
                if (chunk === 0) break;
                bytesRead += chunk;
            }
            return buffer.subarray(0, bytesRead);
        },
        // Idempotent: a second close() is a no-op, not EBADF.
        async close() {
            if (fd !== null) {
                const handle = fd;
                fd = null;
                fs.closeSync(handle);
            }
        },
    };
}

// A source restricted to one segment's window, for handing a container
// region to a reader that expects offset 0 = its own start (the embedded
// sketch artifact). Reads outside the window are refused here, before the
// underlying source sees them.
function windowSource(source, offset, length) {
    return {
        size: length,
        preferredParallelism: source.preferredParallelism,
        preferredGapBytes: source.preferredGapBytes,
        async read(off, len) {
            if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0 || off + len > length) {
                throw new Error('.pikelet index segment read is outside the segment window');
            }
            return source.read(offset + off, len);
        },
        async close() {},
    };
}

function align16(n) {
    return Math.ceil(n / 16) * 16;
}

const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

function toFloat32(vector, dim, what) {
    const v = vector instanceof Float32Array ? vector
        : (Array.isArray(vector) || ArrayBuffer.isView(vector)) ? Float32Array.from(vector) : null;
    if (!v || v.length !== dim) {
        throw new Error(`${what} must return a ${dim}-dimensional vector`);
    }
    for (let d = 0; d < dim; d++) {
        if (!Number.isFinite(v[d])) throw new Error(`${what} returned a non-finite component`);
    }
    return v;
}

// Contract 4.4 mode 2: a host-supplied encoder for a pinned external model
// is checked against the declaration's verification vectors before the
// artifact serves a single query. Dimension and every component within the
// declared tolerance; any disagreement refuses the open.
export async function verifyHostEncoder(declaration, encodeQuery, dim) {
    const vectors = declaration.testVectors;
    if (!Array.isArray(vectors) || vectors.length === 0) {
        throw new Error('.pikelet kind-2 declaration carries no verification vectors');
    }
    if (declaration.dim !== undefined && declaration.dim !== dim) {
        throw new Error(`.pikelet kind-2 declaration dim ${declaration.dim} disagrees with manifest dim ${dim}`);
    }
    // The host encoder's cost per character is unknown, so text is bounded
    // by size (see MAX_TEST_VECTORS in inline-transformer.mjs for why).
    if (vectors.length > MAX_TEST_VECTORS) {
        throw new Error(`.pikelet kind-2 declaration carries ${vectors.length} verification vectors; at most ${MAX_TEST_VECTORS} are allowed`);
    }
    let totalChars = 0;
    for (const tv of vectors) {
        if (!tv || typeof tv.text !== 'string') {
            throw new Error('.pikelet kind-2 verification vector is malformed');
        }
        totalChars += tv.text.length;
    }
    if (totalChars > MAX_HOST_TEST_VECTOR_CHARS) {
        throw new Error(`.pikelet kind-2 verification vectors total ${totalChars} characters; at most ${MAX_HOST_TEST_VECTOR_CHARS} are allowed`);
    }
    for (const tv of vectors) {
        await yieldToEventLoop();
        // The expected embedding must be dim finite numbers: a malformed
        // entry would turn every comparison into NaN, and NaN > maxDiff is
        // false — the vector would "pass" without comparing anything.
        const label = `.pikelet kind-2 verification vector "${tv.text.slice(0, 40)}…"`;
        validateExpectedEmbedding(tv.embedding, dim, label);
        const tolerance = validateTestVectorTolerance(tv.tolerance, label);
        const vector = toFloat32(await encodeQuery(tv.text), dim, 'options.encodeQuery');
        let maxDiff = 0;
        for (let d = 0; d < dim; d++) {
            const diff = Math.abs(vector[d] - tv.embedding[d]);
            if (diff > maxDiff) maxDiff = diff;
        }
        if (!(maxDiff <= tolerance)) {
            throw new Error(`host encoder failed the artifact's verification vector "${tv.text.slice(0, 40)}…": `
                + `max component diff ${maxDiff.toExponential(2)} exceeds tolerance ${tolerance} `
                + `(declared model ${declaration.model})`);
        }
    }
    return { checked: vectors.length };
}

/**
 * Open a .pikelet complete artifact from a file path (Node) or a
 * { read(offset, length), size? } range source (any runtime).
 * Returns { query(text, {k}), info(), evaluation(), close() }.
 */
/**
 * Read a chain member's manifest and segment table without opening the corpus,
 * sketch or lexical machinery — LAYERED_PROFILE.md 4.3.
 *
 * A tombstone-only layer carries only a query-interp (kind 4) and a tombstones
 * segment. It is a chain member but not a search tier (3.1), so the full open
 * has nothing to do for it and every corpus/index step would need a branch.
 * The chain reader uses this instead; the header, manifest identity and each
 * segment digest are verified exactly as the full open verifies them.
 *
 * Returns { tombstoneOnly, tier, close }. When `tombstoneOnly` is false the
 * caller should close this and use openPikeletFile() instead: the member is a
 * search tier and needs the real open.
 */
/**
 * Read and identity-verify just a member's manifest, without opening its
 * segments. 5.1.1's locator walk needs this: to find a chain's ancestors from
 * the head alone it must read each member's `layer.parent` and stop at the
 * base, and paying for a full open per hop only to discard it is wasteful when
 * the walk may then reject the location.
 *
 * Returns { identity, manifest, isLayer, parent }. The header is held to the
 * same plausibility checks, and the manifest to the same identity check, as
 * openPikeletFile makes, so a tampered manifest fails here too. With
 * options.expectedIdentity, a header naming another identity is refused
 * before the manifest is read; the error carries code 'IDENTITY_MISMATCH'
 * and the header's `identity`.
 */
export async function readMemberManifest(input, options = {}) {
    const expected = options.expectedIdentity;
    if (expected !== undefined && (typeof expected !== 'string' || !/^[0-9a-f]{64}$/i.test(expected))) {
        throw new Error('options.expectedIdentity must be a sha256 hex string');
    }
    const source = typeof input === 'string' ? await fileSource(input) : input;
    const owned = typeof input === 'string';
    const maxReadBytes = resolveBudget(options.maxReadBytes, 'maxReadBytes', DEFAULT_OPEN_READ_BYTES);
    try {
        const header = await readChecked(source, 0, HEADER_BYTES, 'header', maxReadBytes);
        const hv = viewOf(header);
        if (hv.getUint32(0, true) !== MAGIC) throw new Error('not a .pikelet file (bad magic)');
        const manifestBytes = hv.getUint32(8, true);
        const segmentCount = hv.getUint32(12, true);
        const identity = toHex(header.subarray(24, 56));
        const fileBytes = u64(hv, 16, 'header fileBytes');
        if (manifestBytes < 2 || manifestBytes > MAX_MANIFEST_BYTES || segmentCount < 1 || segmentCount > MAX_SEGMENTS
            || HEADER_BYTES + manifestBytes + segmentCount * TABLE_ENTRY_BYTES > fileBytes) {
            throw new Error('.pikelet header is implausible');
        }
        if (Number.isSafeInteger(source.size) && source.size !== fileBytes) {
            throw new Error(`.pikelet is truncated or padded: header says ${fileBytes} bytes, source has ${source.size}`);
        }
        // A pinned identity is refused one header read in: the wrong
        // artifact's manifest is never fetched or hashed.
        if (expected !== undefined && identity !== expected.toLowerCase()) {
            throw Object.assign(
                new Error(`.pikelet identity mismatch: expected ${expected.toLowerCase()}, found ${identity}`),
                { code: 'IDENTITY_MISMATCH', identity });
        }
        const manifestBuf = await readChecked(source, HEADER_BYTES, manifestBytes, 'manifest', maxReadBytes, fileBytes);
        if (await sha256hex(manifestBuf) !== identity) {
            throw new Error('.pikelet manifest failed identity verification');
        }
        let manifest;
        try { manifest = JSON.parse(decoder.decode(manifestBuf)); } catch (err) {
            throw new Error('.pikelet manifest is not valid JSON', { cause: err });
        }
        if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
            throw new Error('.pikelet manifest is not a JSON object');
        }
        const isLayer = manifest.profile === 'pikelet-layer-v1';
        return {
            identity,
            manifest,
            isLayer,
            parent: isLayer && manifest.layer?.parent ? { ...manifest.layer.parent } : null,
        };
    } finally {
        if (owned && source.close) await source.close();
    }
}

/**
 * Validate a segment table against the identity-committed manifest and return
 * kind -> {offset, length, sha256}. The table sits OUTSIDE the identity, so
 * every entry must agree with the manifest entry at the same index: length,
 * digest shape, contiguous 16-aligned placement inside the file, and kind. A
 * known kind appears at most once. Unknown kinds are skipped (spec 3.3), but
 * the manifest must not name them as a kind this reader knows. Shared by the
 * full open and the chain-member shell so neither can drift from the other.
 */
function parseSegmentTable(table, manifest, segmentCount, manifestBytes, fileBytes) {
    const tableView = viewOf(table);
    const segments = new Map();
    let expectedOffset = align16(HEADER_BYTES + manifestBytes + segmentCount * TABLE_ENTRY_BYTES);
    for (let i = 0; i < segmentCount; i++) {
        const entry = i * TABLE_ENTRY_BYTES;
        const kindNumber = tableView.getUint32(entry, true);
        const kind = KIND_NAMES[kindNumber];
        const offset = u64(tableView, entry + 8, `segment ${i} offset`);
        const length = u64(tableView, entry + 16, `segment ${i} length`);
        const declared = manifest.segments[i];
        if (!declared || typeof declared !== 'object' || declared.bytes !== length || !isSha256Hex(declared.sha256)
            || offset !== expectedOffset || !Number.isSafeInteger(offset + length) || offset + length > fileBytes) {
            throw new Error(`.pikelet segment table disagrees with manifest at entry ${i}`);
        }
        if (kind === undefined) {
            if (typeof declared.kind !== 'string' || declared.kind in KINDS) {
                throw new Error(`.pikelet segment table entry ${i} has unknown kind ${kindNumber} but the manifest names it ${declared.kind}`);
            }
        } else {
            if (declared.kind !== kind) {
                throw new Error(`.pikelet segment table disagrees with manifest at entry ${i}`);
            }
            if (segments.has(kind)) throw new Error(`.pikelet carries more than one ${kind} segment`);
            segments.set(kind, { offset, length, sha256: declared.sha256 });
        }
        expectedOffset = align16(offset + length);
    }
    return segments;
}

export async function readChainMemberShell(input, options = {}) {
    const source = typeof input === 'string' ? await fileSource(input) : input;
    const owned = typeof input === 'string';
    const maxReadBytes = resolveBudget(options.maxReadBytes, 'maxReadBytes', DEFAULT_OPEN_READ_BYTES);
    const close = async () => { if (owned && source.close) await source.close(); };
    try {
        const header = await readChecked(source, 0, HEADER_BYTES, 'header', maxReadBytes);
        const hv = viewOf(header);
        if (hv.getUint32(0, true) !== MAGIC) throw new Error('not a .pikelet file (bad magic)');
        const formatVersion = hv.getUint32(4, true);
        const manifestBytes = hv.getUint32(8, true);
        const segmentCount = hv.getUint32(12, true);
        const identity = [...new Uint8Array(header.buffer, header.byteOffset + 24, 32)]
            .map((b) => b.toString(16).padStart(2, '0')).join('');
        const fileBytes = u64(hv, 16, 'header fileBytes');
        if (manifestBytes < 2 || manifestBytes > MAX_MANIFEST_BYTES || segmentCount < 1 || segmentCount > MAX_SEGMENTS
            || HEADER_BYTES + manifestBytes + segmentCount * TABLE_ENTRY_BYTES > fileBytes) {
            throw new Error('.pikelet header is implausible');
        }
        const manifestBuf = await readChecked(source, HEADER_BYTES, manifestBytes, 'manifest', maxReadBytes, fileBytes);
        if (await sha256hex(manifestBuf) !== identity) {
            throw new Error('.pikelet manifest failed identity verification');
        }
        let manifest;
        try { manifest = JSON.parse(decoder.decode(manifestBuf)); } catch (err) {
            throw new Error('.pikelet manifest is not valid JSON', { cause: err });
        }
        if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
            throw new Error('.pikelet manifest is not a JSON object');
        }
        if (manifest.profile !== 'pikelet-layer-v1' || formatVersion !== 2) {
            return { tombstoneOnly: false, tier: null, close };
        }
        if (manifest.layer?.records !== 0) {
            return { tombstoneOnly: false, tier: null, close };
        }
        if (!Array.isArray(manifest.segments) || manifest.segments.length !== segmentCount) {
            throw new Error('.pikelet manifest segment list disagrees with the header segment count');
        }
        // The same table checks as the full open (kind, order, no duplicates):
        // otherwise whoever controls the table bytes could relabel another
        // committed segment as the tombstone mask without changing identity.
        const table = await readChecked(source, HEADER_BYTES + manifestBytes, segmentCount * TABLE_ENTRY_BYTES, 'segment table', maxReadBytes, fileBytes);
        const segments = parseSegmentTable(table, manifest, segmentCount, manifestBytes, fileBytes);
        for (const required of ['query-interp', 'tombstones']) {
            if (!segments.has(required)) throw new Error(`a tombstone-only layer is missing the ${required} segment`);
        }
        // 4.3: a tombstone-only layer carries no records, so it MUST NOT carry
        // the segments that would hold them.
        for (const forbidden of ['index', 'corpus', 'lexical']) {
            if (segments.has(forbidden)) throw new Error(`a tombstone-only layer must not carry a ${forbidden} segment (4.3)`);
        }
        return {
            tombstoneOnly: true,
            tier: {
                manifest, identity, recordCount: 0, dim: manifest.dim,
                sketch: null, lexicalIndex: null, hydrate: null,
                encoderInfo: null, segments,
                async readSegmentBytes(seg) {
                    const bytes = await readChecked(source, seg.offset, seg.length, 'chain segment', maxReadBytes, fileBytes);
                    if (await sha256hex(bytes) !== seg.sha256) {
                        throw new Error('.pikelet chain segment failed hash verification');
                    }
                    return bytes;
                },
            },
            close,
        };
    } catch (err) {
        await close().catch(() => {});
        throw err;
    }
}

const isHttpLocation = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);

/**
 * Open a pack by one location, whether it is a compiled pack or the newest
 * layer of an updated one: a file path, an http(s) URL, or a range source;
 * or a chain's members base-first. A layer is followed to its base through
 * its parent locators (LAYERED_PROFILE.md 5.1.1) and served as one corpus.
 * Either way the result answers query(text, options), record(id),
 * evaluation(), verifyLexical(), info() and close(); a chain's
 * info().profile is 'pikelet-layer-v1'.
 *
 * options are openPikeletFile's, applied to every member, plus the chain
 * options (maxDepth, lineage, fetch, httpRangeSource). expectedIdentity pins
 * the pack, or for a chain its head, whose identity commits to every member.
 */
export async function openPack(location, options = {}) {
    const toSource = async (m) => {
        if (!isHttpLocation(m)) return m;
        const make = options.httpRangeSource || ((url) => httpRangeSource(url, options.fetch ? { fetch: options.fetch } : {}));
        const source = make(m);
        await source.init?.();
        return source;
    };
    let members = Array.isArray(location) ? location : [location];
    if (members.length === 0) throw new Error('openPack() needs a location');
    members = await Promise.all(members.map(toSource));
    if (members.length === 1) {
        try {
            // A compiled pack, which costs no read beyond its own open.
            return await openPikeletFile(members[0], options);
        } catch (err) {
            if (err?.code !== 'PIKELET_LAYER') throw err;
        }
    }
    const { openPikeletChain } = await import('./layer-reader.mjs');
    // A pin names the head; every other member is pinned by its child's
    // commitment, so it is checked once the chain is mounted.
    const { expectedIdentity, ...chainOptions } = options;
    if (expectedIdentity !== undefined && !isSha256Hex(String(expectedIdentity).toLowerCase())) {
        throw new Error('options.expectedIdentity must be a sha256 hex string');
    }
    const chain = await openPikeletChain(members, chainOptions);
    const identity = chain.info().identity;
    if (expectedIdentity !== undefined && identity !== expectedIdentity.toLowerCase()) {
        await chain.close();
        throw new Error(`.pikelet identity mismatch: expected ${expectedIdentity.toLowerCase()}, found ${identity} (the chain's head)`);
    }
    return chain;
}

export async function openPikeletFile(input, options = {}) {
    const source = typeof input === 'string' ? await fileSource(input) : input;
    const owned = typeof input === 'string';
    if (!source || typeof source.read !== 'function') {
        throw new Error('openPikeletFile() requires a file path or a range source with read(offset, length)');
    }
    const maxReadBytes = resolveBudget(options.maxReadBytes, 'maxReadBytes', DEFAULT_OPEN_READ_BYTES);
    const maxRecordBytes = resolveBudget(options.maxRecordBytes, 'maxRecordBytes', DEFAULT_RECORD_BYTES);
    const lazyLexicalBytes = resolveBudget(options.lazyLexicalBytes, 'lazyLexicalBytes', LAZY_LEXICAL_BYTES);
    const verifyRecords = options.verifyRecords !== false;
    // Opt-in full authentication of the lazy rerank rows at open: one
    // streamed pass over the vectors segment against the (identity-anchored)
    // vectorsSha256. Without it, rows that feed reranking are covered by the
    // whole-segment commitment but not verified per read — the documented
    // transitional stance (spec section 6) — and verifyVectors() can run the
    // same pass at any later point.
    const verifyIndexVectors = options.verifyIndexVectors === true;
    const verifyEncoder = options.verifyEncoder !== false;
    // Declared outside the try so a failure after the encoder is created
    // (count mismatch, bad corpus tables, ...) still releases its buffers.
    let disposeEncoder = () => {};
    // Kind-3 lazy encoder: the pending fetch+init promise. close() settles
    // it before disposing so an in-flight prefetch cannot leak its kernel.
    let encoderPending = null;
    // Set by the kind-3 branch below. Hoisted because `append` needs the base's
    // own encoder through the __chainTier seam (6.1), and the branch's own
    // ensureEmbedder is scoped to that branch.
    let resolveEmbedder = null;
    const settleEncoder = async () => {
        if (encoderPending) { try { await encoderPending; } catch { /* surfaced to queries */ } }
    };
    // WASM sketch scanner: staged in the background like the encoder, used
    // by queries only once ready (never awaited — the JS scan serves until
    // then, and permanently if staging fails). Reader-created scanners are
    // disposed on close; a caller-supplied scanner object stays caller-owned.
    let scanner = null;
    let scannerPending = null;
    let disposeScanner = () => {};
    const settleScanner = async () => {
        if (scannerPending) { try { await scannerPending; } catch { /* JS scan remains */ } }
    };
    try {
        // Header: the only read whose bounds come from nowhere but the spec.
        const header = await readChecked(source, 0, HEADER_BYTES, 'header', maxReadBytes);
        const headerView = viewOf(header);
        if (headerView.getUint32(0, true) !== MAGIC) {
            throw new Error('not a .pikelet file (bad magic)');
        }
        const formatVersion = headerView.getUint32(4, true);
        const profile = SUPPORTED_PROFILES[formatVersion];
        if (!profile) {
            throw new Error(`unsupported .pikelet format version ${formatVersion}${formatVersion === 1 ? `: ${RECOMPILE}` : ''}`);
        }
        const manifestBytes = headerView.getUint32(8, true);
        const segmentCount = headerView.getUint32(12, true);
        const fileBytes = u64(headerView, 16, 'header fileBytes');
        if (manifestBytes < 2 || manifestBytes > MAX_MANIFEST_BYTES || segmentCount < 1 || segmentCount > MAX_SEGMENTS) {
            throw new Error('.pikelet header is implausible');
        }
        if (Number.isSafeInteger(source.size) && source.size !== fileBytes) {
            throw new Error(`.pikelet is truncated or padded: header says ${fileBytes} bytes, source has ${source.size}`);
        }
        const tableBytes = segmentCount * TABLE_ENTRY_BYTES;
        if (HEADER_BYTES + manifestBytes + tableBytes > fileBytes) {
            throw new Error('.pikelet header places the manifest or segment table past the file');
        }
        const identity = toHex(header.subarray(24, 56));
        // A caller pinning an expected identity (a shelf entry, a lockfile,
        // `--pack url#sha256`) is refused at the earliest possible moment —
        // one 64-byte header read in. Wrong knowledge object: don't touch
        // the knowledge object. The manifest hash check below still binds
        // the header's claim to the actual manifest bytes.
        if (options.expectedIdentity !== undefined) {
            if (typeof options.expectedIdentity !== 'string' || !/^[0-9a-f]{64}$/i.test(options.expectedIdentity)) {
                throw new Error('options.expectedIdentity must be a sha256 hex string');
            }
            if (identity !== options.expectedIdentity.toLowerCase()) {
                throw new Error(`.pikelet identity mismatch: expected ${options.expectedIdentity.toLowerCase()}, found ${identity}`);
            }
        }

        const manifestBuf = await readChecked(source, HEADER_BYTES, manifestBytes, 'manifest', maxReadBytes, fileBytes);
        if (await sha256hex(manifestBuf) !== identity) {
            throw new Error('.pikelet manifest failed identity verification');
        }
        let manifest;
        try { manifest = JSON.parse(decoder.decode(manifestBuf)); } catch (err) {
            throw new Error('.pikelet manifest is not valid JSON', { cause: err });
        }
        // 4.1 of the layered profile: a layer carries `pikelet-layer-v1` under
        // formatVersion 2, and a reader MUST refuse it by default — a layer
        // opened alone would silently serve a fraction of a corpus. Only the
        // chain reader, which opens every ancestor and verifies the hash chain,
        // passes asChainMember to accept one.
        const isLayerProfile = manifest?.profile === 'pikelet-layer-v1' && formatVersion === 2;
        const acceptLayer = isLayerProfile && options.asChainMember === true;
        if (!manifest || typeof manifest !== 'object' || (manifest.profile !== profile && !acceptLayer)) {
            const legacy = typeof manifest?.profile === 'string' && manifest.profile.startsWith('pancake-');
            if (isLayerProfile) {
                // A layer alone is part of an updated pack; openPack() follows
                // it to its base and serves the whole chain.
                const err = new Error(`unsupported profile ${manifest.profile} for format version ${formatVersion}: `
                    + 'this file is a layer of an updated pack; open it with openPack(), which follows it to its base');
                err.code = 'PIKELET_LAYER';
                throw err;
            }
            throw new Error(`unsupported profile ${manifest?.profile} for format version ${formatVersion}${legacy ? `: ${RECOMPILE}` : ''}`);
        }
        if (!Array.isArray(manifest.segments) || manifest.segments.length !== segmentCount) {
            throw new Error('.pikelet manifest segment list disagrees with the header segment count');
        }
        const dim = manifest.dim;
        if (!Number.isSafeInteger(dim) || dim < 1 || dim > 65536) {
            throw new Error('.pikelet manifest dim is implausible');
        }
        if (!manifest.corpus || typeof manifest.corpus !== 'object') {
            throw new Error('.pikelet manifest has no corpus block');
        }

        const table = await readChecked(source, HEADER_BYTES + manifestBytes, tableBytes, 'segment table', maxReadBytes, fileBytes);
        const segments = parseSegmentTable(table, manifest, segmentCount, manifestBytes, fileBytes);
        // The evaluation segment, read and hash-verified. Shared by evaluation()
        // and the __chainTier seam, since a chain surfaces its base's (6.2).
        const readEvaluationSegment = async () => {
            const ev = segments.get('evaluation');
            if (!ev) return null;
            const bytes = await readChecked(source, ev.offset, ev.length, 'evaluation segment', maxReadBytes, fileBytes);
            if (await sha256hex(bytes) !== ev.sha256) {
                throw new Error('.pikelet evaluation segment failed hash verification');
            }
            let parsed;
            try { parsed = JSON.parse(decoder.decode(bytes)); } catch (err) {
                throw new Error('.pikelet evaluation segment is not valid JSON', { cause: err });
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                throw new Error('.pikelet evaluation segment must be a JSON object');
            }
            return parsed;
        };
        // The lineage segment (kind 7, LAYERED_PROFILE.md 6.3), present only on a
        // base compacted from a chain; it is what lets citation() translate old ids.
        // Parsed and validated on first use and cached (the parse, never a
        // translation).
        let lineageCache;
        const readLineageSegment = async () => {
            if (lineageCache !== undefined) return lineageCache;
            const seg = segments.get('lineage');
            if (!seg) { lineageCache = null; return null; }
            const bytes = await readChecked(source, seg.offset, seg.length, 'lineage segment', maxReadBytes, fileBytes);
            if (await sha256hex(bytes) !== seg.sha256) {
                throw new Error('.pikelet lineage segment failed hash verification');
            }
            const { parseLineageSegment } = await import('./layer-compact.mjs');
            // Cross-checked against the manifest: the parser refuses a segment
            // whose last head is not compactedFrom.identity, or whose counts
            // disagree, so a tampered pair fails rather than translating.
            lineageCache = parseLineageSegment(bytes, manifest.compactedFrom || null);
            return lineageCache;
        };

        // oldId -> new dense id (6.3): a surviving id loses one position per
        // tombstone below it. A per-byte prefix table keeps this O(1) per citation
        // instead of rescanning the bitset.
        let compactPrefix;
        const compactMapFor = (lineage) => {
            if (compactPrefix === undefined) {
                const bytes = lineage.bitset.length;
                compactPrefix = new Uint32Array(bytes + 1);
                for (let b = 0; b < bytes; b++) {
                    let n = 0;
                    for (let k = 0; k < 8; k++) if ((lineage.bitset[b] >> k) & 1) n++;
                    compactPrefix[b + 1] = compactPrefix[b] + n;
                }
            }
            return (oldId) => {
                if (oldId < 0 || oldId >= lineage.oldRowTotal) return null;
                if ((lineage.bitset[oldId >> 3] >> (oldId & 7)) & 1) return null;
                const byte = oldId >> 3;
                let below = compactPrefix[byte];
                for (let k = 0; k < (oldId & 7); k++) {
                    if ((lineage.bitset[byte] >> k) & 1) below++;
                }
                return oldId - below;
            };
        };

        // Required segments are per-profile (layered profile 4.3). A layer with
        // records adds a tombstones segment; a tombstone-only layer has no index or
        // corpus and is read directly by the chain reader (see openPikeletChain),
        // never through this open.
        if (acceptLayer && manifest.layer?.records === 0) {
            throw new Error('a tombstone-only layer is read by the chain reader, not opened as a member');
        }
        const requiredSegments = acceptLayer
            ? ['index', 'corpus', 'query-interp', 'tombstones']
            : ['index', 'corpus', 'query-interp'];
        for (const required of requiredSegments) {
            if (!segments.has(required)) throw new Error(`.pikelet is missing the ${required} segment`);
        }

        // Corpus tables: count + offsets (+ page table for layout v2),
        // one contiguous region at the segment start, sized from the
        // identity-verified manifest and cross-checked against the segment's
        // own words after the read.
        const qi = segments.get('query-interp');
        const idx = segments.get('index');
        const corpus = segments.get('corpus');
        const declaredRecords = manifest.corpus.records;
        if (!Number.isSafeInteger(declaredRecords) || declaredRecords < 0 || declaredRecords > MAX_RECORDS) {
            throw new Error('.pikelet manifest corpus.records is implausible');
        }
        const layout = manifest.corpus.layout;
        if (layout !== CORPUS_LAYOUT_V2) {
            throw new Error(`.pikelet format ${formatVersion} requires corpus layout ${CORPUS_LAYOUT_V2}, manifest says ${layout}`);
        }
        const pageRecords = manifest.corpus.pageRecords;
        if (!Number.isSafeInteger(pageRecords) || pageRecords < 1 || pageRecords > MAX_PAGE_RECORDS) {
            throw new Error('.pikelet manifest corpus.pageRecords is implausible');
        }
        const pages = Math.ceil(declaredRecords / pageRecords);
        if (manifest.corpus.pages !== pages || !isSha256Hex(manifest.corpus.pageTableSha256)
            || manifest.corpus.recordDigest !== 'sha256') {
            throw new Error('.pikelet manifest corpus integrity block is inconsistent');
        }
        const offsetsAt = 8;
        const tablesBytes = offsetsAt + 8 * (declaredRecords + 1) + 32 * pages;
        const recordDigestsAt = tablesBytes;
        const recordsAt = recordDigestsAt + 32 * declaredRecords;
        if (!Number.isSafeInteger(recordsAt) || recordsAt > corpus.length) {
            throw new Error('.pikelet manifest corpus.records is implausible for the corpus segment');
        }
        // The manifest commits to the embedded sketch's 256-byte header
        // (metric/dim/count and the sketch's residentSha256/vectorsSha256),
        // anchoring the sketch's own integrity chain to the identity; the
        // sketch's self-checks alone verify against fields an attacker who
        // rewrites the segment also controls.
        if (!isSha256Hex(manifest.index?.headerSha256) || idx.length < SKETCH_HEADER_BYTES) {
            throw new Error('.pikelet manifest carries no index header commitment (index.headerSha256)');
        }

        // After the segment table every open-path extent is known, so the
        // query-interp segment, the embedded sketch and the corpus tables fetch as
        // one concurrent wave instead of dependent rounds.
        // A large query-interp segment (kind 3's ~25 MiB encoder) is not read at
        // open: its header joins the wave and the encoder bytes arrive lazily
        // (prefetched in the background, awaited by the first query). The header
        // is byte-compared against the digest-verified segment before any query
        // can complete, so nothing unverified influences a result.
        const qiDeferrable = qi.length > LAZY_QI_BYTES;
        const [qiFirst, sketch, tables, lexicalBytes, rowMapBytes] = await Promise.all([
            (async () => {
                if (qiDeferrable) {
                    return readChecked(source, qi.offset, Math.min(16, qi.length), 'query-interp header', maxReadBytes, fileBytes);
                }
                const bytes = await readChecked(source, qi.offset, qi.length, 'query-interp segment', maxReadBytes, fileBytes);
                if (await sha256hex(bytes) !== qi.sha256) {
                    throw new Error('.pikelet query-interp segment failed hash verification');
                }
                return bytes;
            })(),
            // The header commitment is checked inside open(), against the
            // same bytes the sketch parses (see expectedHeaderSha256).
            PikeletSketchArtifact.open(windowSource(source, idx.offset, idx.length), {
                maxReadBytes,
                ...(options.blobCache ? { blobCache: options.blobCache } : {}),
                expectedHeaderSha256: manifest.index.headerSha256,
            }),
            readChecked(source, corpus.offset, tablesBytes, 'corpus tables', maxReadBytes, fileBytes),
            // Lexical index (kind 5, OPTIONAL). Small segments: eager
            // whole-segment read, digest-verified like the query-interp
            // segment. Wiki-scale segments open lazily — header + doclens
            // resident, term table and postings remote (see
            // LAZY_LEXICAL_BYTES for the integrity stance). Readers that
            // predate the kind skip it (spec 3.3).
            segments.has('lexical') ? (async () => {
                const seg = segments.get('lexical');
                if (seg.length > lazyLexicalBytes) {
                    // Confined to the segment's own window: lazy reads are
                    // not individually verified, so no field they carry may
                    // steer a read into another segment.
                    const lexRead = (off, len) => {
                        if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0 || off + len > seg.length) {
                            throw new Error('.pikelet lexical segment read is outside the segment window');
                        }
                        return readChecked(source, seg.offset + off, len, 'lexical segment', maxReadBytes, fileBytes);
                    };
                    return { lazyIndex: await openLexicalIndexLazy(lexRead, seg.length) };
                }
                const bytes = await readChecked(source, seg.offset, seg.length, 'lexical segment', maxReadBytes, fileBytes);
                if (await sha256hex(bytes) !== seg.sha256) {
                    throw new Error('.pikelet lexical segment failed hash verification');
                }
                return { bytes };
            })() : null,
            // Row map (kind 8, OPTIONAL): a few bytes per record, read
            // eagerly and digest-verified. Present when the index holds
            // several vectors per record (sentence windows).
            segments.has('rowmap') ? (async () => {
                const seg = segments.get('rowmap');
                const bytes = await readChecked(source, seg.offset, seg.length, 'row map segment', maxReadBytes, fileBytes);
                if (await sha256hex(bytes) !== seg.sha256) {
                    throw new Error('.pikelet row map segment failed hash verification');
                }
                return bytes;
            })() : null,
        ]);

        const lexicalIndex = lexicalBytes
            ? (lexicalBytes.lazyIndex || openLexicalIndex(lexicalBytes.bytes))
            : null;
        if (lexicalIndex && lexicalIndex.docCount !== declaredRecords) {
            throw new Error(`.pikelet lexical segment covers ${lexicalIndex.docCount} records, corpus declares ${declaredRecords}`);
        }
        // An eager segment was hashed whole above; a lazy one only once
        // verifyLexical() has streamed it.
        let lexicalVerified = Boolean(lexicalIndex && !lexicalIndex.lazy);

        // Query interpretation: version word, kind, two length-prefixed
        // regions that must tile the segment exactly.
        if (qi.length < 16) throw new Error('.pikelet query-interp segment is too short');
        const qiView = viewOf(qiFirst);
        const qiVersion = qiView.getUint32(0, true);
        if (qiVersion !== 1) throw new Error(`unsupported query-interpretation version ${qiVersion}`);
        const qiKind = qiView.getUint32(4, true);
        const encoderLen = qiView.getUint32(8, true);
        const calibrationLen = qiView.getUint32(12, true);
        if (16 + encoderLen + calibrationLen !== qi.length) {
            throw new Error('.pikelet query-interp segment layout is inconsistent');
        }
        // Laziness only pays for kind 3 (the deferrable bulk IS the
        // encoder); a large segment of any other kind falls back to the
        // eager whole-segment read and verification, one dependent round.
        let qiBytes = qiFirst;
        let qiDeferred = qiDeferrable;
        if (qiDeferrable && qiKind !== 3) {
            qiBytes = await readChecked(source, qi.offset, qi.length, 'query-interp segment', maxReadBytes, fileBytes);
            if (await sha256hex(qiBytes) !== qi.sha256) {
                throw new Error('.pikelet query-interp segment failed hash verification');
            }
            qiDeferred = false;
        }
        // The calibration region (the second one) is reserved: packs before
        // 0.17 could carry a fitted matchQuality model there, which this
        // reader no longer scores, so it reads nothing from it. Its bytes are
        // still covered by the segment digest like the rest.
        const encoderBytes = qiDeferred ? null : qiBytes.subarray(16, 16 + encoderLen);

        // kind 2 (external-transformers-v1): the encoder is a
        // pinned declaration the HOST must satisfy via options.encodeQuery,
        // verified against the declaration's test vectors before serving.
        // kind 3 (inline-transformer-v1): the pinned teacher as data,
        // executed by reader-owned kernels, verified against its own test
        // vectors.
        let embed;
        let encoderInfo;
        let encoderVerified = null;
        if (qiKind === 1) {
            throw new Error(`.pikelet uses the student-inline-v1 encoder: ${RECOMPILE}`);
        } else if (qiKind === 2) {
            let declaration;
            try { declaration = JSON.parse(decoder.decode(encoderBytes)); } catch (err) {
                throw new Error('.pikelet kind-2 encoder declaration is not valid JSON', { cause: err });
            }
            if (!declaration || typeof declaration !== 'object') throw new Error('.pikelet kind-2 encoder declaration must be a JSON object');
            encoderInfo = declaration;
            const encodeQuery = options.encodeQuery;
            if (encodeQuery !== undefined && typeof encodeQuery !== 'function') {
                throw new Error('options.encodeQuery must be a function');
            }
            const hasVectors = Array.isArray(declaration.testVectors) && declaration.testVectors.length > 0;
            if (encodeQuery && verifyEncoder) {
                if (hasVectors) {
                    await verifyHostEncoder(declaration, encodeQuery, dim);
                    encoderVerified = true;
                } else if (options.allowUnverifiedEncoder === true) {
                    encoderVerified = false;
                } else {
                    throw new Error(`.pikelet declares an external encoder (${declaration.model}) without verification vectors, `
                        + 'so the host encoder cannot be checked against it (contract section 4.4); '
                        + 'pass options.allowUnverifiedEncoder: true to serve it anyway, marked unverified');
                }
            } else if (encodeQuery) {
                encoderVerified = false;
            }
            embed = async (text) => {
                if (!encodeQuery) {
                    throw new Error(`.pikelet declares an external encoder (${declaration.model}); `
                        + 'pass options.encodeQuery to openPikeletFile');
                }
                return { vector: toFloat32(await encodeQuery(text), dim, 'options.encodeQuery'), text };
            };
        } else if (qiKind === 3) {
            // Kernels are reader-owned (spec 3.6) and load dynamically so
            // kind-2 files never touch them; the node-only glue is hidden
            // from bundlers, the web glue stays analyzable so browser builds
            // carry it. options.createEncoder overrides the loader.
            let createEncoder = options.createEncoder;
            if (!createEncoder) {
                try {
                    createEncoder = globalThis.process?.versions?.node
                        ? (await import(/* webpackIgnore: true */ /* @vite-ignore */ './encoder-kernels/encoder.node.mjs')).default
                        : (await import('./encoder-kernels/encoder.mjs')).default;
                } catch (err) {
                    throw new Error('kind-3 artifact requires the inline-transformer kernels at '
                        + 'complete/encoder-kernels/ (pikelet-wasm/complete); run '
                        + 'examples/one-file-search/encoder-spike/build-encoder.sh to rebuild them',
                    { cause: err });
                }
            }
            const openHeader = qiDeferred ? qiFirst.slice(0, 16) : null;
            const loadEmbedder = async () => {
                let encBytes = encoderBytes;
                if (qiDeferred) {
                    // The ~25 MiB encoder is the other bulk of a cold mount;
                    // options.blobCache serves it by the manifest's segment
                    // digest (hash-checked on the way out, as a fetch is).
                    const cached = await blobCacheGet(options.blobCache, qi.sha256, qi.length);
                    const full = cached || await readChecked(source, qi.offset, qi.length, 'query-interp segment', maxReadBytes, fileBytes);
                    if (!cached) {
                        if (await sha256hex(full) !== qi.sha256) {
                            throw new Error('.pikelet query-interp segment failed hash verification');
                        }
                        blobCachePut(options.blobCache, qi.sha256, full);
                    }
                    // The header used at open was unverified; the
                    // digest-verified segment must contain it byte for byte,
                    // or the open state is poisoned and every query must fail.
                    if (!bytesEqual(full.subarray(0, 16), openHeader)) {
                        throw new Error('.pikelet query-interp segment bytes changed between open and encoder fetch');
                    }
                    encBytes = full.subarray(16, 16 + encoderLen);
                }
                const { declaration, vocabText, blob } = parseInlineTransformerEncoder(encBytes);
                if (declaration.dim !== undefined && declaration.dim !== dim) {
                    throw new Error(`.pikelet kind-3 declaration dim ${declaration.dim} disagrees with manifest dim ${dim}`);
                }
                const embedder = await createInlineTransformerEmbedder({ declaration, vocabText, blob, createEncoder, verify: verifyEncoder });
                encoderInfo = declaration;
                encoderVerified = verifyEncoder && Array.isArray(declaration.testVectors) && declaration.testVectors.length > 0;
                disposeEncoder = () => embedder.dispose();
                return { embedder, declaration };
            };
            const ensureEmbedder = () => (encoderPending ??= loadEmbedder());
            resolveEmbedder = ensureEmbedder;
            // Until the encoder arrives, info() serves the identity-verified
            // manifest declaration; encoderVerified stays null (unknown, not
            // unverified) and flips once test vectors have run.
            encoderInfo = {
                ...(manifest.encoder && typeof manifest.encoder === 'object' ? manifest.encoder : {}),
                kind: 'inline-transformer-v1',
                ...(qiDeferred ? { deferred: true } : {}),
            };
            if (!qiDeferred) {
                await ensureEmbedder();
            } else if (options.prefetchEncoder !== false) {
                // Background prefetch: the ~25 MiB encoder downloads while
                // the caller renders/collects input; failures are held and
                // surface on the first query, which awaits this promise.
                ensureEmbedder().catch(() => {});
            }
            embed = async (text) => {
                const { embedder, declaration } = await ensureEmbedder();
                const { vector } = await embedder.embed(`${declaration.prefixPolicy?.query || ''}${text}`);
                return { vector: toFloat32(vector, dim, 'inline transformer encoder'), text };
            };
        } else if (qiKind === 4 && acceptLayer) {
            // Kind 4, `inherited-v1` (layered profile 4.5): a layer carries a
            // COMMITMENT to the base's encoder, never encoder bytes. This open
            // therefore installs no embedder — the chain reader resolves the
            // encoder from the base it opened and validates the commitment
            // itself (layer-reader.mjs), and a query on this member alone is
            // refused rather than answered with a missing encoder.
            embed = async () => {
                throw new Error('a layer inherits its encoder from the base: query the chain, not the layer (4.5)');
            };
        } else {
            throw new Error(`unsupported query-interpretation kind ${qiKind}`);
        }

        // Index: the embedded sketch artifact, opened in the wave above
        // against a segment-windowed source (resident hash verified there).
        // The index binds to the corpus positionally (3.4) unless a row map
        // (3.9) says how its rows group into records; the manifest names the
        // policy that produced the rows, so a row map can neither be dropped
        // nor added without changing the identity.
        const rowMapPolicy = manifest.index?.rowMap ?? null;
        if (!!rowMapPolicy !== !!rowMapBytes) {
            throw new Error(rowMapPolicy
                ? '.pikelet manifest declares index.rowMap but carries no row map segment'
                : '.pikelet carries a row map segment its manifest does not declare (index.rowMap)');
        }
        const rowMap = rowMapBytes ? parseRowMapSegment(rowMapBytes, declaredRecords, sketch.count) : null;
        if (!rowMap && sketch.count !== declaredRecords) {
            throw new Error(`.pikelet index count ${sketch.count} != corpus records ${declaredRecords}`);
        }
        if (sketch.dim !== undefined && sketch.dim !== dim) {
            throw new Error(`.pikelet index dim ${sketch.dim} != manifest dim ${dim}`);
        }
        // The metric decides the search semantics; the sketch header's copy
        // must agree with the identity-verified manifest (on format 2 the
        // header itself is hash-anchored above; on format 1 this cross-check
        // is the only binding).
        if (METRIC_NAMES[sketch.metric] !== undefined && typeof manifest.metric === 'string'
            && METRIC_NAMES[sketch.metric] !== manifest.metric) {
            throw new Error(`.pikelet index metric ${METRIC_NAMES[sketch.metric]} != manifest metric ${manifest.metric}`);
        }
        if (verifyIndexVectors) {
            await sketch.verifyVectors();
        }

        // Resident-scan acceleration. options.sketchScanner:
        //   false      - pure JS scan always;
        //   an object  - a ready scanner (createSketchScanner's shape), caller-owned;
        //   a function - async factory (sketchArtifact) => scanner, run in the
        //                background once the sketch is resident (the injection point
        //                for browser bundles, which cannot load the Node engine);
        //   undefined  - auto: in Node, stage the engine's SIMD scan kernel when the
        //                corpus is large enough for the JS scan to dominate.
        // Staging failures are silent: the JS scan answers identically, only slower.
        const scannerOption = options.sketchScanner;
        if (scannerOption !== undefined && scannerOption !== false
            && typeof scannerOption !== 'object' && typeof scannerOption !== 'function') {
            throw new Error('options.sketchScanner must be false, a scanner object, or a factory function');
        }
        if (scannerOption && typeof scannerOption === 'object') {
            scanner = scannerOption;
        } else if (typeof scannerOption === 'function') {
            scannerPending = (async () => {
                await sketch.fullyResident;
                const created = await scannerOption(sketch);
                if (!created || typeof created.scan !== 'function') {
                    throw new Error('sketchScanner factory must resolve to an object with scan()');
                }
                disposeScanner = () => { if (typeof created.dispose === 'function') created.dispose(); };
                scanner = created;
            })();
            scannerPending.catch(() => {});
        } else if (scannerOption === undefined
            && sketch.count * (sketch.sketchDims || 0) >= SCANNER_AUTO_CELLS
            && globalThis.process?.versions?.node) {
            scannerPending = (async () => {
                // Hidden from bundlers like the node encoder kernels: the
                // web entrypoint's ?url wasm imports would break a browser
                // build that statically pulled this in.
                const { default: Pikelet } = await import(/* webpackIgnore: true */ /* @vite-ignore */ '../src/pikelet.node.mjs');
                await sketch.fullyResident;
                const created = await Pikelet.createSketchScanner(sketch, {
                    maxRerank: Math.min(sketch.count, SCANNER_MAX_RERANK),
                });
                disposeScanner = () => created.dispose();
                scanner = created;
            })();
            scannerPending.catch(() => {});
        }

        // Corpus tables: cross-check the segment's own words, then the
        // offsets — monotonic, starting exactly where the tables end, ending
        // inside the segment — and the page table's digest.
        const tablesView = viewOf(tables);
        const recordCount = tablesView.getUint32(0, true);
        if (recordCount !== declaredRecords) {
            throw new Error('.pikelet corpus count disagrees with manifest');
        }
        if (tablesView.getUint32(4, true) !== pageRecords) {
            throw new Error('.pikelet corpus page size disagrees with manifest');
        }
        const recordOffsets = new Float64Array(recordCount + 1);
        for (let i = 0; i <= recordCount; i++) {
            const value = u64(tablesView, offsetsAt + 8 * i, `corpus offset ${i}`);
            if (value > corpus.length || (i > 0 && value < recordOffsets[i - 1]) || (i === 0 && value !== recordsAt)) {
                throw new Error('.pikelet corpus offsets are inconsistent');
            }
            recordOffsets[i] = value;
        }
        const pageTable = tables.slice(offsetsAt + 8 * (recordCount + 1), tablesBytes);
        if (await sha256hex(pageTable) !== manifest.corpus.pageTableSha256) {
            throw new Error('.pikelet corpus page table failed hash verification');
        }
        const corpusIntegrity = verifyRecords ? 'per-record-sha256' : 'per-record-sha256 (unverified by option)';

        // Per-page record-digest cache: a page is fetched (one read of
        // 32 * pageRecords bytes), verified against the page table, and kept
        // for the records that share it. Pending fetches are shared so
        // concurrent hydrations of one page cost one read.
        const digestPages = new Map();
        const pageDigests = (page) => {
            if (digestPages.has(page)) {
                const cached = digestPages.get(page);
                digestPages.delete(page);
                digestPages.set(page, cached);
                return cached;
            }
            const pending = (async () => {
                const from = Math.min(recordCount, page * pageRecords);
                const to = Math.min(recordCount, (page + 1) * pageRecords);
                const key = toHex(pageTable.subarray(32 * page, 32 * page + 32));
                const cached = await blobCacheGet(options.blobCache, key, 32 * (to - from));
                if (cached) return cached;
                const bytes = await readChecked(source, corpus.offset + recordDigestsAt + 32 * from, 32 * (to - from),
                    `corpus digest page ${page}`, maxReadBytes, fileBytes);
                if (await sha256hex(bytes) !== key) {
                    digestPages.delete(page);
                    throw new Error(`.pikelet corpus digest page ${page} failed hash verification`);
                }
                blobCachePut(options.blobCache, key, bytes);
                return bytes;
            })();
            digestPages.set(page, pending);
            // A failed fetch (transport error, short read, hash mismatch) must
            // not stay cached as a rejected promise that every later record in
            // the page re-throws; evict it so the next hydration retries.
            pending.catch(() => { if (digestPages.get(page) === pending) digestPages.delete(page); });
            if (digestPages.size > DIGEST_PAGE_CACHE) digestPages.delete(digestPages.keys().next().value);
            return pending;
        };

        const recordCache = new Map();
        const cacheRecord = (id, record) => {
            if (recordCache.has(id)) recordCache.delete(id);
            recordCache.set(id, record);
            if (recordCache.size > RECORD_CACHE) recordCache.delete(recordCache.keys().next().value);
            return record;
        };

        // One record's stored bytes, read and verified against
        // its per-record digest. hydrate() parses these; `compact` (6.3)
        // copies them verbatim through the chain's __recordBytes seam.
        const readRecordBytes = async (id) => {
            if (!Number.isSafeInteger(id) || id < 0 || id >= recordCount) {
                throw new Error(`.pikelet result id ${id} is outside the corpus`);
            }
            const start = recordOffsets[id];
            const end = recordOffsets[id + 1];
            // With options.blobCache a verified record is keyed by its own
            // digest, so the digest comes first; another process may already
            // have fetched the record. Only verified reads use the cache.
            const cacheable = verifyRecords && options.blobCache;
            let digest = null;
            if (cacheable) {
                const page = Math.floor(id / pageRecords);
                const at = 32 * (id - page * pageRecords);
                digest = toHex((await pageDigests(page)).subarray(at, at + 32));
                const cached = await blobCacheGet(options.blobCache, digest, end - start);
                if (cached) return cached;
            }
            // Without a blob cache the digest page is not needed before the
            // read, so both are fetched together: one round trip, not two.
            const page = Math.floor(id / pageRecords);
            const digestsPending = verifyRecords && !digest ? pageDigests(page) : null;
            digestsPending?.catch(() => {});
            const bytes = await readChecked(source, corpus.offset + start, end - start, `corpus record ${id}`, maxRecordBytes, fileBytes);
            if (verifyRecords) {
                if (!digest) {
                    const at = 32 * (id - page * pageRecords);
                    digest = toHex((await digestsPending).subarray(at, at + 32));
                }
                if (await sha256hex(bytes) !== digest) {
                    throw new Error(`.pikelet corpus record ${id} failed integrity verification`);
                }
                blobCachePut(options.blobCache, digest, bytes);
            }
            return bytes;
        };

        // In-flight hydrations, so a prefetch and the later hydrate of the
        // same record share one read.
        const hydrating = new Map();
        const hydrate = (id) => {
            if (recordCache.has(id)) {
                const cached = recordCache.get(id);
                recordCache.delete(id);
                recordCache.set(id, cached);
                return Promise.resolve(cached);
            }
            if (hydrating.has(id)) return hydrating.get(id);
            const pending = hydrateUncached(id);
            hydrating.set(id, pending);
            const done = () => { if (hydrating.get(id) === pending) hydrating.delete(id); };
            pending.then(done, done);
            return pending;
        };
        // Start reading records a query will probably show, without waiting;
        // a failure here is ignored (the query's own hydrate retries and
        // reports it).
        const prefetch = (ids) => {
            for (const id of ids) hydrate(id).catch(() => {});
        };
        const hydrateUncached = async (id) => {
            if (!Number.isSafeInteger(id) || id < 0 || id >= recordCount) {
                throw new Error(`.pikelet result id ${id} is outside the corpus`);
            }
            const bytes = await readRecordBytes(id);
            let record;
            try { record = JSON.parse(decoder.decode(bytes)); } catch (err) {
                throw new Error(`.pikelet corpus record ${id} is not valid JSON`, { cause: err });
            }
            if (!record || typeof record !== 'object' || Array.isArray(record)) {
                throw new Error(`.pikelet corpus record ${id} is not a JSON object`);
            }
            return cacheRecord(id, record);
        };

        // Lifecycle: close() is idempotent (the encoder's WASM buffers and the
        // file descriptor are released once), and the query surface refuses
        // use after close instead of reading through a freed encoder.
        let closed = false;
        const assertOpen = () => {
            if (closed) throw new Error('.pikelet reader is closed');
        };

        // The rerank's default coalescing gap. A manifest fetch hint sets a floor
        // matched to cluster-ordered layouts (the wiki pack's k-means layout needs
        // ~16 KiB: 440 vs 200 requests/query at C=600 with a 2 KiB gap); a source
        // that prefers a wider gap (HTTP's 256 KiB) keeps its own. A chain reads it
        // per tier through __chainTier.
        // Record prefetch (see retrieve.mjs) pays off only where each
        // read is a round trip: on by default for sources that declare a
        // coalescing gap (the HTTP sources), off for local files.
        // options.prefetchRecords overrides either way.
        const remoteRecords = options.prefetchRecords ?? (Number(source.preferredGapBytes) > 0);

        const rerankGapHint = Number.isFinite(manifest.recommendedGap)
            ? Math.max(manifest.recommendedGap, Number(source.preferredGapBytes) || 0)
            : undefined;

        // Fusion defaults for this pack's declared encoder (fusion.mjs
        // ENCODER_FUSION_DEFAULTS); query({ fusion }) overrides them per call.
        const packFusion = fusionDefaultsFor(encoderInfo?.model);

        // This pack as retrieve()'s one tier (retrieve.mjs): the same path a
        // chain runs over several. Getter for the scanner, which staging sets
        // after open() returns.
        const packTier = {
            rowBase: 0,
            records: recordCount,
            sketch,
            rowMap,
            lexicalIndex,
            mask: null,
            hydrate,
            prefetch: remoteRecords ? prefetch : null,
            rerankGap: rerankGapHint,
            get scanner() { return scanner; },
        };

        return {
            info() {
                return {
                    identity,
                    formatVersion,
                    profile,
                    // 6.3: present when this base was compacted from a chain, and the key to
                    // whether citation() can say anything.
                    compactedFrom: manifest.compactedFrom
                        && typeof manifest.compactedFrom === 'object'
                        && !Array.isArray(manifest.compactedFrom)
                        ? { ...manifest.compactedFrom }
                        : null,
                    // Human-readable pack name from the identity-verified
                    // manifest (compile records it under corpus.provenance);
                    // null when the builder recorded none.
                    name: typeof manifest.corpus?.provenance?.name === 'string'
                        ? manifest.corpus.provenance.name
                        : (typeof manifest.name === 'string' ? manifest.name : null),
                    // Content license recorded at compile (SPDX id or free
                    // text); null when the builder recorded none.
                    license: typeof manifest.corpus?.provenance?.license === 'string'
                        ? manifest.corpus.provenance.license : null,
                    records: recordCount,
                    // Index rows and the policy that produced them when the
                    // index holds several vectors per record (row map, 3.9);
                    // otherwise one row per record and rowMap is null.
                    indexRows: sketch.count,
                    rowMap: rowMapPolicy ? { ...rowMapPolicy } : null,
                    dim,
                    metric: manifest.metric,
                    encoder: encoderInfo,
                    encoderVerified,
                    // The fusion defaults query() applies (per encoder model).
                    fusion: { ...packFusion },
                    corpusIntegrity,
                    fileBytes,
                    residentBytes: sketch.residentBytes + 8 * (recordCount + 1) + (pageTable ? pageTable.length : 0),
                    residentVerified: sketch.stats().residentVerified,
                    // True only after a full vectors pass (verifyIndexVectors
                    // at open, or verifyVectors() later).
                    vectorsVerified: sketch.vectorsVerified === true,
                    // Every rerank row is verified on its own read against
                    // the identity-anchored page-hash table, unless the
                    // caller opened with verification off.
                    indexRowIntegrity: sketch.verifyRows !== false
                        ? 'per-row-sha256' : 'per-row-sha256 (unverified by option)',
                    // 'engine' once a WASM scan kernel serves the resident
                    // scan (auto-staged or injected); 'js' before staging
                    // resolves and forever if it fails or was disabled.
                    residentScan: scanner ? 'engine' : 'js',
                    lexical: lexicalIndex
                        ? {
                            terms: lexicalIndex.termCount,
                            docCount: lexicalIndex.docCount,
                            // Lazy reads are bounded to the segment but not
                            // individually verified (LAZY_LEXICAL_BYTES).
                            integrity: lexicalIndex.lazy ? 'unverified-lazy-reads' : 'segment-sha256',
                            // True once the whole segment matched its digest:
                            // at open for an eager segment, after
                            // verifyLexical() for a lazy one.
                            verified: lexicalVerified,
                            ...(lexicalIndex.lazy ? { lazy: true } : {}),
                        }
                        : null,
                    sampleQueries: Array.isArray(manifest.sampleQueries) ? manifest.sampleQueries : [],
                    // Where each part of the file lives, in file order: the
                    // header (fixed header, manifest and segment table, up to
                    // the first segment's aligned offset) and every segment of
                    // a known kind. Lets a viewer attribute range reads to
                    // what they fetched.
                    layout: [
                        { kind: 'header', offset: 0, length: align16(HEADER_BYTES + manifestBytes + tableBytes) },
                        ...[...segments].map(([kind, seg]) => ({ kind, offset: seg.offset, length: seg.length }))
                            .sort((a, b) => a.offset - b.offset),
                    ],
                };
            },

            async query(text, queryOptions = {}) {
                assertOpen();
                const k = queryK(queryOptions.k, recordCount);
                const trimmed = queryText(text);
                const vector = queryOptions.vector !== undefined
                    ? queryVector(queryOptions.vector, dim)
                    : (await embed(trimmed)).vector;
                return retrieve({
                    tiers: [packTier], text: trimmed, vector, k, queryOptions, mountOptions: options, fusion: packFusion,
                });
            },

            /** Hydrate one corpus record by id (verified per record on format 2). */
            async record(id) {
                assertOpen();
                return hydrate(id);
            },

            /** The absolute byte range one corpus record's stored bytes occupy in the file. */
            recordRange(id) {
                assertOpen();
                if (!Number.isSafeInteger(id) || id < 0 || id >= recordCount) {
                    throw new Error(`.pikelet record id ${id} is outside the corpus`);
                }
                const start = recordOffsets[id];
                return { offset: corpus.offset + start, length: recordOffsets[id + 1] - start };
            },

            /**
             * Full pass over the index's lazy vector rows against the
             * identity-anchored vectorsSha256 (streamed where possible).
             * Until this resolves (or verifyIndexVectors ran at open), rows
             * that feed reranking are committed but not verified per read.
             */
            async verifyVectors(verifyOptions) {
                assertOpen();
                return sketch.verifyVectors(verifyOptions);
            },

            /**
             * Full pass over a lazily opened lexical segment against its
             * identity-anchored digest, streamed in bounded chunks where the
             * runtime has an incremental hash. An eager segment was already
             * verified whole at open. Resolves false when the pack carries no
             * lexical segment.
             */
            async verifyLexical(verifyOptions = {}) {
                assertOpen();
                if (!lexicalIndex) return false;
                if (!lexicalVerified) {
                    const seg = segments.get('lexical');
                    const expected = new Uint8Array(32);
                    for (let b = 0; b < 32; b++) expected[b] = Number.parseInt(seg.sha256.slice(2 * b, 2 * b + 2), 16);
                    await verifySegmentSha256(source, seg.offset, seg.length, expected, 'lexical segment',
                        { chunkBytes: verifyOptions.chunkBytes, oneShotLimit: maxReadBytes });
                    lexicalVerified = true;
                }
                return true;
            },

            async evaluation() {
                assertOpen();
                return readEvaluationSegment();
            },

            /**
             * 6.3: translate a citation made against any head of the chain this
             * base was compacted from. Returns null when this pack carries no
             * lineage segment, i.e. it was not compacted from a chain.
             *
             * Forward translation only, and the shape says so: `{ok: true,
             * newId, via}` for a record that survives, `{ok: true,
             * deleted: true, ...}` for one that does not, and `{ok: false,
             * reason}` for an id or identity this history cannot speak to.
             * It answers what an old id BECAME, never what an old head served
             * — the old record's bytes are not in this file (see the spec's
             * "Translation is not dereference").
             */
            async citation(identity, id) {
                assertOpen();
                const lineage = await readLineageSegment();
                if (!lineage) return null;
                const { translateCitation } = await import('./layer-compact.mjs');
                // oldId -> new dense id, by the spec's own rule: a live id
                // loses one position per tombstone below it. Derived from the
                // segment's bitset rather than passed in, so a caller cannot
                // supply a mapping that disagrees with the bytes.
                return translateCitation(lineage, compactMapFor(lineage), identity, id);
            },

            /**
             * The parsed lineage segment, or null. Exposed so a consumer can
             * enumerate the heads a citation may name without guessing.
             */
            async lineage() {
                assertOpen();
                const parsed = await readLineageSegment();
                if (!parsed) return null;
                return {
                    heads: parsed.heads.map((h) => ({ ...h })),
                    oldRowTotal: parsed.oldRowTotal,
                    tombstoneCount: parsed.tombstoneCount,
                    supersessions: parsed.supersessions.map((e) => [...e]),
                };
            },

            /**
             * Internal seam for the layered profile (LAYERED_PROFILE.md 5.1
             * step 3): a chain reader mounts each member through this same
             * open, then needs each search tier's sketch, lexical index and
             * hydration to merge across tiers (5.3). Exposing them keeps one
             * container parser rather than a second one — decision 1.
             *
             * Deliberately not part of the documented reader API: the names
             * carry no compatibility promise and a caller outside this package
             * should use query()/record() instead.
             */
            get __chainTier() {
                assertOpen();
                return {
                    manifest,
                    identity,
                    recordCount,
                    dim,
                    sketch,
                    // A chain maps sketch rows to records positionally, so
                    // it needs to know when a member's rows are not records.
                    rowMap,
                    lexicalIndex,
                    hydrate,
                    // Record reads started ahead of need, where each read is
                    // a round trip (remote sources); null otherwise.
                    prefetch: remoteRecords ? prefetch : null,
                    // This member's query embedding ({vector}); a chain
                    // embeds with its base's (4.5).
                    embedQuery: embed,
                    readRecordBytes,
                    encoderInfo,
                    segments,
                    // The query-interpretation kind, verbatim from the
                    // segment header. `append` needs it to decide
                    // appendability (6.1), and reverse-mapping it from
                    // encoderInfo.kind loses kind 2, whose encoderInfo is
                    // shaped by the host declaration rather than a fixed name.
                    qiKind,
                    // This member's own evaluation segment, hash-verified.
                    // A chain surfaces the base's through it (6.2).
                    evaluation: readEvaluationSegment,
                    // The tier's staged WASM scan kernel, or null until staging resolves. A
                    // chain calls sketch.search directly, so it needs this to avoid the JS scan
                    // (~450 vs ~50 ms a query on the 456k-record wiki base). A getter because
                    // staging completes after open() returns.
                    get scanner() { return scanner; },
                    // The rerank's default coalescing gap for this member
                    // (manifest hint as a floor under the source's own), so
                    // a chain fetches each tier's rows as this member would.
                    rerankGap: rerankGapHint,
                    // The base's own encoder, for `append` (6.1): a kind-3 base carries the
                    // teacher, so a pack can compile its own successors with no download.
                    // Resolving it here, not in the producer, makes substituting a different
                    // encoder impossible. Null for kinds that cannot embed passages: kind 2
                    // (the host's encoder) and kind 4 (a layer, which inherits).
                    async passageEmbedder() {
                        assertOpen();
                        if (qiKind !== 3 || !resolveEmbedder) return null;
                        const { embedder, declaration } = await resolveEmbedder();
                        return {
                            declaration,
                            // The passage prefix is part of the contract the
                            // base was built with; applying the wrong one (or
                            // none) silently produces vectors in a different
                            // space from the base's.
                            embed: async (text) => {
                                const prefix = declaration.prefixPolicy?.passage || '';
                                const { vector } = await embedder.embed(`${prefix}${text}`);
                                return vector;
                            },
                            // A chain query is a caller's vector, so a host
                            // that searches a chain (the MCP server, the
                            // journal) embeds its text here. Queries take the
                            // query prefix, not the passage one: the asymmetry
                            // is the encoder's contract.
                            embedQuery: async (text) => {
                                const prefix = declaration.prefixPolicy?.query || '';
                                const { vector } = await embedder.embed(`${prefix}${text}`);
                                return vector;
                            },
                        };
                    },
                    // Raw segment bytes for the chain's structural parsing
                    // (tombstones, kind-4). Bounded and digest-checked exactly
                    // as any other segment read: the digest comes from the
                    // identity-verified manifest, so bytes that fail it never
                    // reach a parser.
                    async readSegmentBytes(seg) {
                        assertOpen();
                        const bytes = await readChecked(source, seg.offset, seg.length, 'chain segment', maxReadBytes, fileBytes);
                        if (await sha256hex(bytes) !== seg.sha256) {
                            throw new Error('.pikelet chain segment failed hash verification');
                        }
                        return bytes;
                    },
                };
            },

            async close() {
                if (closed) return;
                closed = true;
                await settleEncoder();
                disposeEncoder();
                await settleScanner();
                disposeScanner();
                await sketch.close();
                if (owned) await source.close();
            },
        };
    } catch (err) {
        await settleEncoder();
        try { disposeEncoder(); } catch { /* already released */ }
        await settleScanner();
        try { disposeScanner(); } catch { /* already released */ }
        if (owned && source.close) await source.close().catch(() => {});
        throw err;
    }
}
