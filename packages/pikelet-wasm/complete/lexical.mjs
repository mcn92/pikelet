// Reader for the lexical index segment (kind 5, layout bm25-v1) — the
// static inverted index a complete artifact MAY carry for hybrid retrieval.
// Byte layout and hashing mirror buildLexicalSegment in builder.mjs; this
// module must stay runtime-neutral (browsers, Workers, Node).
//
// The phase-1 reader receives the whole hash-verified segment; the format
// itself is lazy-friendly (fixed-width hash-sorted term table, absolute
// offsets) so a range-reading opener can replace this one without a format
// revision.

const BM25_K1 = 1.2;
const BM25_B = 0.75;

function fnv1a32(str, seed) {
    let h = 0x811c9dc5 ^ seed;
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
}

// Query tokens follow the builder's shape (lowercase [a-z0-9']+, 2..32
// chars). No stopword list ships or is needed: a token the builder skipped
// simply finds no postings.
const tokenize = (text) => (String(text).toLowerCase().match(/[a-z0-9']+/g) || [])
    .filter((w) => w.length >= 2 && w.length <= 32);

// Lazy opener for wiki-scale lexical segments: only the 64-byte header and
// the doclen array (4 bytes per record — 4 MiB at a million chunks) become
// resident; term lookups and postings stay remote. Term lookup exploits the
// format's own structure: the term table is sorted by fnv hash, so it is an
// implicit interpolation index — predict the entry position from the hash
// value and read a window around it, with bounded re-aims. The hashes are
// not spread evenly enough for a uniform guess alone, so a few knots (exact
// hashes at evenly spaced positions, read once after open) correct it; a
// query term then costs one window read plus one postings read, issued in
// parallel across the query's terms.
//
// Integrity stance is transitional, like format-1 sketch rows: the segment
// is committed via the manifest digest but lazy reads are not individually
// verified (the eager opener verifies the whole segment; per-page digests
// are the format-v2 path if this gap needs closing).
// The df a term is scored with: the chain-global one from options.df when the
// caller supplied it (LAYERED_PROFILE.md 5.4), else the index's own. A global
// df below the local one is impossible for a real sum, so it is refused rather
// than producing a negative-count idf.
function globalDf(options, term, localDf) {
    const g = options.df instanceof Map ? options.df.get(term) : undefined;
    if (g === undefined) return localDf;
    if (!Number.isSafeInteger(g) || g < localDf) {
        throw new Error(`lexical options.df for "${term}" (${g}) is below this index's own df (${localDf})`);
    }
    return g;
}

export async function openLexicalIndexLazy(read, segLength) {
    const headerBytes = await read(0, 64);
    if (!(headerBytes instanceof Uint8Array) || headerBytes.length < 64 || segLength < 64) {
        throw new Error('.pikelet lexical segment is too short');
    }
    const hv = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.byteLength);
    const version = hv.getUint32(0, true);
    if (version !== 1) throw new Error(`unsupported lexical segment version ${version}`);
    const docCount = hv.getUint32(4, true);
    const termCount = hv.getUint32(8, true);
    const totalTokens = Number(hv.getBigUint64(12, true));
    const doclenOffset = hv.getUint32(20, true);
    const termTableOffset = hv.getUint32(24, true);
    const postingsOffset = hv.getUint32(28, true);
    const postingsBytes = Number(hv.getBigUint64(32, true));
    if (doclenOffset !== 64
        || termTableOffset !== doclenOffset + 4 * docCount
        || postingsOffset !== termTableOffset + 24 * termCount
        || postingsOffset + postingsBytes !== segLength) {
        throw new Error('.pikelet lexical segment regions do not tile the segment');
    }
    const avgdl = docCount > 0 ? Math.max(1, totalTokens / docCount) : 1;
    const doclenBytes = docCount > 0 ? await read(doclenOffset, 4 * docCount) : new Uint8Array(0);
    const doclenView = new DataView(doclenBytes.buffer, doclenBytes.byteOffset, doclenBytes.byteLength);
    const doclenOf = (id) => doclenView.getUint32(4 * id, true);

    const WINDOW = 512;
    // Both caches hold the pending read, not its result, so concurrent
    // lookups of one window (two query terms whose hashes land in it) or one
    // postings list share a single read; a failed read is evicted so the
    // next query retries rather than re-throwing a cached rejection.
    const windowCache = new Map(); // `${startIdx}:${count}` -> Promise<entry bytes> (small LRU)
    function readWindow(startIdx, count) {
        const key = `${startIdx}:${count}`;
        const hit = windowCache.get(key);
        if (hit) {
            windowCache.delete(key);
            windowCache.set(key, hit);
            return hit;
        }
        const pending = read(termTableOffset + 24 * startIdx, 24 * count);
        if (windowCache.size >= 64) windowCache.delete(windowCache.keys().next().value);
        windowCache.set(key, pending);
        pending.catch(() => { if (windowCache.get(key) === pending) windowCache.delete(key); });
        return pending;
    }
    // Postings, LRU by bytes: a repeated or overlapping query re-reads only
    // the terms it has not seen. A list larger than POSTINGS_CACHE_MAX_ENTRY
    // (a very common term) is read every time rather than evicting
    // everything else.
    const POSTINGS_CACHE_BYTES = 4 * 1024 * 1024;
    const POSTINGS_CACHE_MAX_ENTRY = 1024 * 1024;
    const postingsCache = new Map(); // postingsRel -> { pending, bytes }
    let postingsCachedBytes = 0;
    function readPostings(rel, len) {
        const hit = postingsCache.get(rel);
        if (hit && hit.bytes === len) {
            postingsCache.delete(rel);
            postingsCache.set(rel, hit);
            return hit.pending;
        }
        const pending = read(postingsOffset + rel, len);
        if (len > POSTINGS_CACHE_MAX_ENTRY) return pending;
        const entry = { pending, bytes: len };
        if (hit) postingsCachedBytes -= hit.bytes;
        postingsCache.set(rel, entry);
        postingsCachedBytes += len;
        while (postingsCachedBytes > POSTINGS_CACHE_BYTES && postingsCache.size > 1) {
            const [oldRel, old] = postingsCache.entries().next().value;
            postingsCache.delete(oldRel);
            postingsCachedBytes -= old.bytes;
        }
        pending.catch(() => {
            if (postingsCache.get(rel) === entry) {
                postingsCache.delete(rel);
                postingsCachedBytes -= len;
            }
        });
        return pending;
    }
    const entryAt = (bytes, i) => {
        const view = new DataView(bytes.buffer, bytes.byteOffset + 24 * i, 24);
        return {
            hashLo: view.getUint32(0, true),
            hashHi: view.getUint32(4, true),
            postingsRel: Number(view.getBigUint64(8, true)),
            postingsLen: view.getUint32(16, true),
            df: view.getUint32(20, true),
        };
    };
    const cmp = (aHi, aLo, bHi, bLo) => (aHi !== bHi ? (aHi < bHi ? -1 : 1) : aLo === bLo ? 0 : (aLo < bLo ? -1 : 1));

    // Knots: the hashes at KNOTS+1 evenly spaced table positions, read once
    // in the background after open. The uniform guess above is off by up to
    // ~1,400 entries on a 785k-term table (fnv's high bits are not evenly
    // spread), so a 512-entry window missed on four terms in five and most
    // queries paid a second window round. Between two knots the error is a
    // few hundred entries, and a window of KNOT_SIGMAS standard deviations
    // of that interval held every entry of the Wikipedia pack's table on
    // the first read. Knots only narrow where the search starts: a window's
    // own entries still decide, and a lookup the knots leave unresolved
    // (a stale or wrong knot) reruns from the whole table.
    const KNOTS = 16;
    const KNOT_SIGMAS = 4;
    let knots = null;
    if (termCount > KNOTS * WINDOW) {
        const at = Array.from({ length: KNOTS + 1 }, (_, j) => Math.round(j * (termCount - 1) / KNOTS));
        Promise.all(at.map((i) => read(termTableOffset + 24 * i, 8))).then((parts) => {
            const k = parts.map((b, j) => {
                const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
                return { idx: at[j], hashLo: v.getUint32(0, true), hashHi: v.getUint32(4, true) };
            });
            for (let j = 1; j < k.length; j++) {
                if (cmp(k[j].hashHi, k[j].hashLo, k[j - 1].hashHi, k[j - 1].hashLo) < 0) return;
            }
            knots = k;
        }, () => {});
    }

    async function findTerm(hashLo, hashHi) {
        if (termCount === 0) return null;
        if (knots) {
            // The knot interval holding the hash, ends included.
            let a = 0;
            let b = knots.length - 1;
            if (cmp(hashHi, hashLo, knots[0].hashHi, knots[0].hashLo) >= 0
                && cmp(hashHi, hashLo, knots[b].hashHi, knots[b].hashLo) <= 0) {
                while (b - a > 1) {
                    const m = (a + b) >> 1;
                    if (cmp(hashHi, hashLo, knots[m].hashHi, knots[m].hashLo) >= 0) a = m;
                    else b = m;
                }
                const n = knots[b].idx - knots[a].idx + 1;
                const window = Math.max(WINDOW, 2 * Math.ceil(KNOT_SIGMAS * Math.sqrt(n / 4)));
                const found = await searchRange(hashLo, hashHi, knots[a].idx, knots[b].idx, knots[a].hashHi, knots[b].hashHi, window);
                if (found !== undefined) return found;
            }
        }
        const found = await searchRange(hashLo, hashHi, 0, termCount - 1, 0, 0xffffffff, WINDOW);
        return found === undefined ? null : found;
    }

    // Interpolation search over table entries [loIdx, hiIdx]: the entry,
    // null when a window brackets the hash without it (definitive), or
    // undefined when the range is exhausted or the re-aims run out.
    async function searchRange(hashLo, hashHi, loIdx, hiIdx, loHash, hiHash, firstWindow) {
        for (let iter = 0; iter < 10 && loIdx <= hiIdx; iter++) {
            const span = hiHash > loHash ? hiHash - loHash : 1;
            let guess = loIdx + Math.floor((hiIdx - loIdx) * ((hashHi - loHash) / span));
            guess = Math.min(hiIdx, Math.max(loIdx, guess));
            const size = iter === 0 ? firstWindow : WINDOW;
            const start = Math.min(Math.max(loIdx, guess - (size >> 1)), Math.max(loIdx, hiIdx - size + 1));
            const count = Math.min(size, hiIdx - start + 1);
            const bytes = await readWindow(start, count);
            const first = entryAt(bytes, 0);
            const last = entryAt(bytes, count - 1);
            if (cmp(hashHi, hashLo, first.hashHi, first.hashLo) < 0) {
                hiIdx = start - 1;
                hiHash = first.hashHi;
                continue;
            }
            if (cmp(hashHi, hashLo, last.hashHi, last.hashLo) > 0) {
                loIdx = start + count;
                loHash = last.hashHi;
                continue;
            }
            let a = 0;
            let b = count - 1;
            while (a <= b) {
                const mid = (a + b) >> 1;
                const e = entryAt(bytes, mid);
                const c = cmp(hashHi, hashLo, e.hashHi, e.hashLo);
                if (c === 0) return e;
                if (c < 0) b = mid - 1;
                else a = mid + 1;
            }
            return null; // window brackets the hash; absence is definitive
        }
        return undefined;
    }

    return {
        docCount,
        termCount,
        totalTokens,
        lazy: true,
        // This index's df for each of the query's terms (absent terms omitted).
        async documentFrequencies(text) {
            const terms = [...new Set(tokenize(text))];
            const out = new Map();
            await Promise.all(terms.map(async (t) => {
                const e = await findTerm(fnv1a32(t, 0), fnv1a32(t, 0x9e3779b9));
                if (e) out.set(t, e.df);
            }));
            return out;
        },
        // `options.exclude(id)` drops a row BEFORE the cap, and
        // `options.stats` supplies chain-global {docCount, avgdl} for IDF and
        // length normalization. Both exist for the layered profile
        // (LAYERED_PROFILE.md 5.3, 5.4): a chain used to cap each tier at n
        // and mask afterwards, so a tier whose top-n were all tombstoned
        // contributed nothing while live rows below the cap were discarded;
        // and each tier scored BM25 against its own docCount, making scores
        // from different tiers incomparable before fusion. `options.df`
        // (Map term -> df) is the chain-global df summed over tiers from each
        // tier's documentFrequencies(); a term absent from it keeps this
        // index's own df.
        async search(text, n, options = {}) {
            const exclude = typeof options.exclude === 'function' ? options.exclude : null;
            const statDocCount = Number.isFinite(options.stats?.docCount) && options.stats.docCount > 0
                ? options.stats.docCount : docCount;
            const statAvgdl = Number.isFinite(options.stats?.avgdl) && options.stats.avgdl > 0
                ? options.stats.avgdl : avgdl;
            const terms = [...new Set(tokenize(text))];
            if (!terms.length || docCount === 0) return [];
            const found = (await Promise.all(terms.map(async (t) => {
                const e = await findTerm(fnv1a32(t, 0), fnv1a32(t, 0x9e3779b9));
                return e && { ...e, term: t };
            }))).filter(Boolean);
            if (!found.length) return [];
            // Term entries arrive by lazy read, unverified (see the stance
            // note above), so each one is held to the segment before its
            // postings are fetched: inside the postings region (spec 3.8, as
            // the eager reader enforces), a df no larger than the corpus, and
            // a length a df-entry list can actually occupy (a doc-gap and a
            // tf varint, each at most 6 bytes). Without these, one forged
            // entry could steer a read anywhere in the file or ask for
            // hundreds of MiB per query term.
            for (const e of found) {
                if (!Number.isSafeInteger(e.postingsRel) || e.postingsRel + e.postingsLen > postingsBytes
                    || e.df > docCount || e.postingsLen > 12 * e.df) {
                    throw new Error('.pikelet lexical postings out of bounds');
                }
            }
            const postings = await Promise.all(found.map((e) => readPostings(e.postingsRel, e.postingsLen)));
            const scores = new Map();
            found.forEach((e, i) => {
                const bytes = postings[i];
                const df = globalDf(options, e.term, e.df);
                const idf = Math.log(1 + (statDocCount - df + 0.5) / (df + 0.5));
                const cursor = { at: 0, end: bytes.length };
                const readVarint = () => {
                    let value = 0;
                    let shift = 0;
                    for (;;) {
                        if (cursor.at >= cursor.end) throw new Error('.pikelet lexical postings truncated');
                        const b = bytes[cursor.at++];
                        value += (b & 0x7f) * 2 ** shift;
                        if (!(b & 0x80)) return value;
                        shift += 7;
                        if (shift > 35) throw new Error('.pikelet lexical postings varint overflow');
                    }
                };
                let docId = 0;
                for (let p = 0; p < e.df; p++) {
                    docId = p === 0 ? readVarint() : docId + readVarint();
                    const tf = readVarint();
                    if (docId >= docCount) throw new Error('.pikelet lexical postings doc id out of range');
                    if (exclude && exclude(docId)) continue;
                    const dl = doclenOf(docId);
                    const norm = tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / statAvgdl);
                    scores.set(docId, (scores.get(docId) || 0) + (idf * tf * (BM25_K1 + 1)) / norm);
                }
            });
            return [...scores.entries()]
                .map(([id, score]) => ({ id, score }))
                .sort((a, b) => (b.score - a.score) || (a.id - b.id))
                .slice(0, n);
        },
    };
}

export function openLexicalIndex(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 64) {
        throw new Error('.pikelet lexical segment is too short');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const version = view.getUint32(0, true);
    if (version !== 1) throw new Error(`unsupported lexical segment version ${version}`);
    const docCount = view.getUint32(4, true);
    const termCount = view.getUint32(8, true);
    const totalTokens = Number(view.getBigUint64(12, true));
    const doclenOffset = view.getUint32(20, true);
    const termTableOffset = view.getUint32(24, true);
    const postingsOffset = view.getUint32(28, true);
    const postingsBytes = Number(view.getBigUint64(32, true));
    if (doclenOffset !== 64
        || termTableOffset !== doclenOffset + 4 * docCount
        || postingsOffset !== termTableOffset + 24 * termCount
        || postingsOffset + postingsBytes !== bytes.length) {
        throw new Error('.pikelet lexical segment regions do not tile the segment');
    }
    const avgdl = docCount > 0 ? Math.max(1, totalTokens / docCount) : 1;

    const entryAt = (i) => termTableOffset + 24 * i;
    function findTerm(hashLo, hashHi) {
        let lo = 0;
        let hi = termCount - 1;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            const eLo = view.getUint32(entryAt(mid), true);
            const eHi = view.getUint32(entryAt(mid) + 4, true);
            if (eHi === hashHi && eLo === hashLo) return mid;
            if (eHi < hashHi || (eHi === hashHi && eLo < hashLo)) lo = mid + 1;
            else hi = mid - 1;
        }
        return -1;
    }

    function readVarint(cursor) {
        let value = 0;
        let shift = 0;
        for (;;) {
            if (cursor.at >= cursor.end) throw new Error('.pikelet lexical postings truncated');
            const b = bytes[cursor.at++];
            value += (b & 0x7f) * 2 ** shift;
            if (!(b & 0x80)) return value;
            shift += 7;
            if (shift > 35) throw new Error('.pikelet lexical postings varint overflow');
        }
    }

    return {
        docCount,
        termCount,
        totalTokens,
        // This index's df for each of the query's terms (absent terms omitted).
        documentFrequencies(text) {
            const out = new Map();
            for (const term of new Set(tokenize(text))) {
                const i = findTerm(fnv1a32(term, 0), fnv1a32(term, 0x9e3779b9));
                if (i >= 0) out.set(term, view.getUint32(entryAt(i) + 20, true));
            }
            return out;
        },
        // BM25 over the query's unique tokens; returns [{id, score}] sorted
        // by score descending (ties by id), at most n entries.
        // `options.exclude(id)` drops a row BEFORE the cap, and
        // `options.stats` supplies chain-global {docCount, avgdl} for IDF and
        // length normalization. Both exist for the layered profile
        // (LAYERED_PROFILE.md 5.3, 5.4): a chain used to cap each tier at n
        // and mask afterwards, so a tier whose top-n were all tombstoned
        // contributed nothing while live rows below the cap were discarded;
        // and each tier scored BM25 against its own docCount, making scores
        // from different tiers incomparable before fusion. `options.df`
        // (Map term -> df) is the chain-global df summed over tiers from each
        // tier's documentFrequencies(); a term absent from it keeps this
        // index's own df.
        search(text, n, options = {}) {
            const exclude = typeof options.exclude === 'function' ? options.exclude : null;
            const statDocCount = Number.isFinite(options.stats?.docCount) && options.stats.docCount > 0
                ? options.stats.docCount : docCount;
            const statAvgdl = Number.isFinite(options.stats?.avgdl) && options.stats.avgdl > 0
                ? options.stats.avgdl : avgdl;
            const terms = [...new Set(tokenize(text))];
            if (!terms.length || docCount === 0) return [];
            const scores = new Map();
            for (const term of terms) {
                const i = findTerm(fnv1a32(term, 0), fnv1a32(term, 0x9e3779b9));
                if (i < 0) continue;
                const rel = Number(view.getBigUint64(entryAt(i) + 8, true));
                const len = view.getUint32(entryAt(i) + 16, true);
                const df = view.getUint32(entryAt(i) + 20, true);
                if (rel + len > postingsBytes) throw new Error('.pikelet lexical postings out of bounds');
                const scoringDf = globalDf(options, term, df);
                const idf = Math.log(1 + (statDocCount - scoringDf + 0.5) / (scoringDf + 0.5));
                const cursor = { at: postingsOffset + rel, end: postingsOffset + rel + len };
                let docId = 0;
                for (let p = 0; p < df; p++) {
                    docId = p === 0 ? readVarint(cursor) : docId + readVarint(cursor);
                    const tf = readVarint(cursor);
                    if (docId >= docCount) throw new Error('.pikelet lexical postings doc id out of range');
                    if (exclude && exclude(docId)) continue;
                    const dl = view.getUint32(doclenOffset + 4 * docId, true);
                    const norm = tf + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / statAvgdl);
                    scores.set(docId, (scores.get(docId) || 0) + (idf * tf * (BM25_K1 + 1)) / norm);
                }
            }
            return [...scores.entries()]
                .map(([id, score]) => ({ id, score }))
                .sort((a, b) => (b.score - a.score) || (a.id - b.id))
                .slice(0, n);
        },
    };
}
