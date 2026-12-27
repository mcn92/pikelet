// The one retrieval path behind every query(): a single pack and a layered
// chain both run it, a pack as a chain of one tier.
//
// A tier is one member's searchable part: its sketch index, keyword index,
// deletion mask and record reader, and the ids it owns, rowBase up to
// rowBase + records. Per tier, BM25 candidates are scored (with chain-global
// statistics when there is more than one tier, 5.4), the sketch is scanned
// with the tier's mask, and the tier's keyword matches join its exact
// rerank; then the tiers' candidates merge by distance and everything after
// that happens once: rank fusion, phrase pinning, record reads and
// grounding.

import { fuseCandidates, resolveFusionOptions } from './fusion.mjs';
import { groundQuery, GROUNDING_PASSAGES } from './grounding.mjs';

// Hybrid retrieval: the top LEXICAL_CANDIDATES BM25 hits from the lexical
// segment join fusion, however far below the best hit they score. A long
// query (an agent's, listing synonyms) often matches its evidence on one or
// two terms while some other passage matches many, so a cutoff relative to
// the best hit drops exactly the partial matches it needed. The fusion rule
// and its constants live in fusion.mjs.
export const LEXICAL_CANDIDATES = 24;
// Records prefetched per side (lexical, vector) while a remote query's rows
// are read: the grounding window.
const PREFETCH_RECORDS = 5;

const RETRIEVALS = ['hybrid', 'vector', 'lexical', 'augmented'];

export function bitAt(bitset, id) {
    const byte = id >> 3;
    if (!bitset || byte >= bitset.length) return false;
    return ((bitset[byte] >> (id & 7)) & 1) === 1;
}

// query()'s k: absent means 5; anything supplied must be a positive integer
// (an explicit 0, -1, or 2.5 is an error, not a silent fallback), and it is
// capped to the corpus size before it sizes the search.
export function queryK(k, records) {
    if (k !== undefined && (!Number.isSafeInteger(k) || k < 1)) {
        throw new Error('query() k must be a positive integer');
    }
    return Math.min(k ?? 5, Math.max(records, 1));
}

export function queryText(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) throw new Error('query text is required');
    return trimmed;
}

// query()'s optional precomputed embedding (queryOptions.vector), for a host
// that embeds the question itself; it is the caller's to have embedded with
// the pack's encoder and query prefix.
export function queryVector(vector, dim) {
    const v = vector instanceof Float32Array ? vector
        : (Array.isArray(vector) || ArrayBuffer.isView(vector)) ? Float32Array.from(vector) : null;
    if (!v || v.length !== dim) throw new Error(`query() vector must have ${dim} dimensions`);
    for (let d = 0; d < dim; d++) {
        if (!Number.isFinite(v[d])) throw new Error('query() vector has a non-finite component');
    }
    return v;
}

// Lowercased words and apostrophes, for phrase pinning's verbatim test.
const normalizePhrase = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * @param {object} args
 * @param {Array<object>} args.tiers  in id order, each
 *   { rowBase, records, sketch, rowMap, lexicalIndex, mask, hydrate(localId),
 *     prefetch(localIds) | null, rerankGap, scanner, resultFields() | undefined }.
 *   mask is null when the tier deletes nothing; prefetch is null where a
 *   record read is not a round trip.
 * @param {string} args.text      the trimmed query text
 * @param {Float32Array} args.vector  its embedding
 * @param {number} args.k         a positive integer, already capped
 * @param {object} args.queryOptions  the caller's query() options
 * @param {object} args.mountOptions  the reader's open options
 * @param {object} args.fusion    the pack's fusion defaults
 * @param {{N: number, avgdl: number}} [args.lexicalStats]  chain-global BM25
 *   statistics; used only with more than one tier
 */
export async function retrieve({ tiers, text, vector, k, queryOptions = {}, mountOptions = {}, fusion: packFusion, lexicalStats = null }) {
    // retrieval: 'hybrid' (default with a lexical segment) - BM25 top matches
    // join the exact rerank as extra candidates (recovering known items the
    // sketch's top-C missed), and the final order fuses distance and BM25 ranks
    // (fuseCandidates, fusion.mjs).
    // 'augmented' - lexical candidates join the rerank but order stays by pure
    // distance, for workloads scored against exact nearest neighbors.
    // 'vector' | 'lexical' - for measurement and debugging.
    const retrieval = queryOptions.retrieval ?? 'hybrid';
    if (!RETRIEVALS.includes(retrieval)) {
        throw new Error(`query() retrieval must be hybrid, vector, lexical, or augmented, got ${retrieval}`);
    }
    if (queryOptions.fusion !== undefined && (queryOptions.fusion === null || typeof queryOptions.fusion !== 'object')) {
        throw new Error('query() fusion must be an object of rrfK, lexicalWeight and guardMargin');
    }
    // Checked here, not only where fusion runs, so a bad value fails every
    // query and not just those with keyword matches.
    const fusion = resolveFusionOptions(queryOptions.fusion ? { ...packFusion, ...queryOptions.fusion } : packFusion);
    const several = tiers.length > 1;

    // Global id -> its tier and the tier's own id.
    const locate = (id) => {
        for (let j = tiers.length - 1; j >= 0; j--) {
            const t = tiers[j];
            if (id >= t.rowBase && id < t.rowBase + t.records) return { tier: t, localId: id - t.rowBase };
        }
        throw new Error(`result id ${id} owns no search tier`);
    };
    const hydrate = (id) => {
        const { tier, localId } = locate(id);
        return tier.hydrate(localId);
    };

    // --- Keyword candidates ------------------------------------------------
    // With several tiers, df is summed across them per query term and the
    // corpus size and mean length are the chain's, so a term scores with one
    // idf everywhere (per-tier statistics would let layer records outrank
    // base records on the same term). With comparable scores, each tier's own
    // top LEXICAL_CANDIDATES holds its share of the merged top, so the cap
    // is exact over the merged, live-only list. A deleted record is
    // excluded inside search(), so it never takes a slot before the cap.
    let lexicalHits = [];
    const lexTiers = tiers.map((t, j) => ({ t, j })).filter((x) => x.t.lexicalIndex);
    if (retrieval !== 'vector' && lexTiers.length) {
        let df;
        if (several) {
            const perTierDf = await Promise.all(lexTiers.map(({ t }) => t.lexicalIndex.documentFrequencies(text)));
            df = new Map();
            for (const m of perTierDf) for (const [term, n] of m) df.set(term, (df.get(term) || 0) + n);
        }
        const merged = [];
        for (const { t, j } of lexTiers) {
            const hits = await t.lexicalIndex.search(text, LEXICAL_CANDIDATES, {
                ...(t.mask ? { exclude: (id) => bitAt(t.mask, id) } : {}),
                // globalLexicalStats names the corpus size `N`; search()
                // takes `docCount`.
                ...(several ? { stats: { docCount: lexicalStats.N, avgdl: lexicalStats.avgdl }, df } : {}),
            });
            for (const h of hits) merged.push({ id: t.rowBase + h.id, localId: h.id, tier: j, score: h.score });
        }
        if (several) merged.sort((a, b) => (b.score - a.score) || (a.id - b.id));
        lexicalHits = merged.slice(0, LEXICAL_CANDIDATES);
    }

    // The records this query will most likely show are read while the
    // rerank's rows are in flight: the top lexical hits now, each tier's top
    // scan candidates (by sketch distance) once the scan picks them. Over a
    // range-read source this takes the record reads off the critical path
    // when the guess is right; a wrong guess costs a few KiB.
    for (const h of lexicalHits.slice(0, PREFETCH_RECORDS)) tiers[h.tier].prefetch?.([h.localId]);

    // --- Vector candidates, per tier --------------------------------------
    const perTier = await Promise.all(tiers.map(async (t, j) => {
        // The keyword matches this tier owns join its exact rerank, so a
        // known-item match the sketch scan's top-C missed is still scored by
        // true distance. They were masked while postings scored; the check
        // here is belt and braces, since extraCandidates bypass the mask.
        const extraIds = lexicalHits.filter((h) => h.tier === j && !(t.mask && bitAt(t.mask, h.localId))).map((h) => h.localId);
        // With a row map (COMPLETE_PROFILE.md 3.9) the sketch searches rows:
        // a record's keyword match joins the rerank with every row it owns, k
        // is scaled to the mean rows per record, and the reranked rows
        // collapse to records below, each scored by its best row.
        const { rowMap } = t;
        if (rowMap && t.mask) throw new Error('a deletion mask over a tier with a row map is not defined');
        const extraRows = rowMap
            ? extraIds.flatMap((id) => Array.from({ length: rowMap.offsets[id + 1] - rowMap.offsets[id] }, (_, i) => rowMap.offsets[id] + i))
            : extraIds;
        const searchK = rowMap
            ? Math.min(t.sketch.count, Math.ceil(k * t.sketch.count / t.records))
            : Math.min(k, t.records);
        const onCandidates = t.prefetch
            ? (rows) => {
                const owners = [];
                for (const row of rows) {
                    const id = rowMap ? rowMap.owner[row] : row;
                    if (!owners.includes(id)) owners.push(id);
                    if (owners.length === PREFETCH_RECORDS) break;
                }
                t.prefetch(owners);
            }
            : undefined;
        const reranked = (await t.sketch.search(vector, searchK, {
            rerank: queryOptions.rerank,
            // The query's own fetch tuning, then the mount's, then this
            // tier's default gap (its manifest hint as a floor under its
            // source's preference).
            parallelism: queryOptions.parallelism ?? queryOptions.rerankParallelism ?? mountOptions.rerankParallelism,
            gap: queryOptions.gap ?? queryOptions.rerankGap ?? mountOptions.rerankGap ?? t.rerankGap,
            maxRangeBytes: queryOptions.maxRangeBytes ?? mountOptions.rerankMaxRangeBytes,
            ...(t.mask ? { exclude: t.mask } : {}),
            // The tier's staged WASM scan kernel, read per query: staging
            // finishes in the background after open() returns. The sketch
            // reader ignores it for any query whose C exceeds its buffers.
            ...(t.scanner ? { scanner: t.scanner } : {}),
            ...(extraRows.length ? { extraCandidates: extraRows } : {}),
            ...(onCandidates ? { onCandidates } : {}),
            // The full reranked list, not k: fusion ranks the whole window
            // and grounding reads its top passages whatever the caller's k.
            fullRerankOutput: true,
        })).results;
        // The rerank output is distance-ordered, so a record's first row is
        // its best: keeping first occurrences gives the records in order of
        // their best row's distance.
        const out = [];
        const seen = rowMap ? new Set() : null;
        for (const row of reranked) {
            const localId = rowMap ? rowMap.owner[row.id] : row.id;
            if (seen) { if (seen.has(localId)) continue; seen.add(localId); }
            out.push({ id: t.rowBase + localId, localId, tier: j, distance: row.distance });
        }
        return out;
    }));
    // Equal distances across tiers break by ascending global id.
    const searched = several
        ? perTier.flat().sort((a, b) => (a.distance - b.distance) || (a.id - b.id))
        : perTier[0];

    // --- Fusion and phrase pinning, once -----------------------------------
    // fusedFull is the full-window order (not k-truncated): grounding grades
    // what fusion ranks first, whatever the caller's k. Null where the mode
    // keeps distance order.
    let fusedFull = null;
    if (retrieval === 'lexical') {
        const byId = new Map(searched.map((hit) => [hit.id, hit]));
        fusedFull = lexicalHits.map((h) => byId.get(h.id)).filter(Boolean);
    } else if (retrieval === 'hybrid' && lexicalHits.length) {
        fusedFull = fuseCandidates(searched, lexicalHits.map((h) => h.id), fusion);
        // One batched read for phrase pinning's candidates (top lexical hits)
        // and grounding's (fusedFull's top few): over a range-read source
        // each uncached read is a round trip, so the two stages share one. A
        // record that fails here does not fail the query; it is just missing
        // from the map, and a site that needs it reads (and fails) itself.
        const phraseCandidates = lexicalHits.slice(0, 3);
        const groundingCandidates = fusedFull.slice(0, GROUNDING_PASSAGES);
        const batchIds = [...new Set([...phraseCandidates, ...groundingCandidates].map((h) => h.id))];
        const batch = new Map();
        await Promise.all(batchIds.map(async (id) => {
            try { batch.set(id, await hydrate(id)); } catch { /* see above */ }
        }));
        // Phrase pinning: a verbatim occurrence of the query (>= 3 words) in
        // one of the top lexical hits is the strongest evidence of support
        // there is; rank it first.
        const phrase = normalizePhrase(text);
        if (phrase.split(' ').length >= 3) {
            for (const h of phraseCandidates) {
                if (normalizePhrase(batch.get(h.id)?.text).includes(phrase)) {
                    fusedFull = [searched.find((x) => x.id === h.id), ...fusedFull.filter((x) => x.id !== h.id)].filter(Boolean);
                    break;
                }
            }
        }
        // Rank transparency: a consumer can see a verbatim hit sitting at
        // fused rank 3 behind two semantic near-misses.
        const lexRank = new Map(lexicalHits.map((h, i) => [h.id, i]));
        const vecRank = new Map(searched.map((h, i) => [h.id, i]));
        fusedFull = fusedFull.map((hit, i) => ({
            ...hit,
            fusedRank: i + 1,
            lexicalRank: lexRank.has(hit.id) ? lexRank.get(hit.id) + 1 : null,
            vectorRank: vecRank.get(hit.id) + 1,
        }));
    }

    // --- Records and grounding --------------------------------------------
    // The search's id and distance are authoritative: they are written after
    // the record's fields so a record carrying its own `id` or `distance`
    // cannot overwrite them (reserved names).
    const top = (fusedFull ?? searched).slice(0, k);
    const results = await Promise.all(top.map(async (hit) => {
        const record = await hydrate(hit.id);
        return {
            ...record, id: hit.id, distance: hit.distance,
            ...(tiers[hit.tier].resultFields ? tiers[hit.tier].resultFields() : {}),
            ...(hit.fusedRank ? { fusedRank: hit.fusedRank, lexicalRank: hit.lexicalRank, vectorRank: hit.vectorRank } : {}),
        };
    }));
    // Grounding: which query words the best of the top passages contains and
    // which none does, so a consumer can tell a topical match from an answer
    // (grounding.mjs), from the passages fusion ranks first; recordId names
    // the graded passage. A lexical query that matched nothing has an empty
    // order and so no grounding: it must not cite a record it did not return.
    const passageOrder = (fusedFull ?? searched).slice(0, GROUNDING_PASSAGES);
    const passageTexts = await Promise.all(passageOrder.map(async (hit) => (await hydrate(hit.id))?.text ?? ''));
    const graded = groundQuery(text, passageTexts);
    const grounding = graded ? { ...graded, recordId: passageOrder[graded.passageIndex]?.id ?? null } : null;
    return { results, ...(grounding ? { grounding } : {}) };
}
