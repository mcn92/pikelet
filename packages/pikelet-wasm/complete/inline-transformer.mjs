import { createWordPiece } from './wordpiece.mjs';

const decoder = new TextDecoder();

// The wasm kernel compiles these in (encoder-spike/encoder.cpp `constexpr`
// block) and walks the weight blob with a bare running cursor — it never
// reads the declaration. Declaration/blob skew is therefore only catchable
// here, host-side, before the first forward. Two values are exceptions,
// taken by the kernel per call: the layer count, any L from 1 to
// KERNEL_MAX_LAYERS (KERNEL_LAYOUT.L is MiniLM-L6's, the default), and the
// weight format, Q bits per weight in blocks of B — u8 in blocks of 64
// (Q absent or 8, every pack before Q existed) or u4 in blocks of 32.
export const KERNEL_LAYOUT = { V: 30522, P: 512, T: 2, D: 384, F: 1536, L: 6, B: 64, H: 12 };
export const KERNEL_MAX_LAYERS = 12;
const KERNEL_MAX_SEQ = 512;
// Smallest window that still frames interior tokens between [CLS] and [SEP]
// with room to make progress; see the maxTokens check in
// parseInlineTransformerEncoder().
const MIN_DECLARED_MAX_TOKENS = 8;

// Byte size the kernel's fill_layout() will consume for a given layout:
// each quantized matrix is rows*cols weights of Q bits plus per-block f32
// scales and offsets; biases and layer norms are plain f32.
export function expectedBlobBytes(layout = KERNEL_LAYOUT) {
  const { V, P, T, D, F, L, B, Q = 8 } = layout;
  const quant = (rows, cols) => (rows * cols * Q) / 8 + rows * (cols / B) * 4 * 2;
  const layer = 4 * quant(D, D) + 4 * (D * 4)   // wq,wk,wv,wo + their biases
    + 2 * (D * 4)                                // ln1 gamma/beta
    + quant(F, D) + F * 4                        // wu + bu
    + quant(D, F) + D * 4                        // wd + bd
    + 2 * (D * 4);                               // ln2 gamma/beta
  return quant(V, D) + quant(P, D) + quant(T, D) + 2 * (D * 4) + L * layer;
}

// The declared layer count, which the kernel takes per call. Its
// Layout struct holds KERNEL_MAX_LAYERS layers (encoder.cpp MAXL), and it
// returns -3 outside 1..MAXL rather than walking past them.
function kernelLayers(layout) {
  const layers = layout.L;
  if (!Number.isInteger(layers) || layers < 1 || layers > KERNEL_MAX_LAYERS) {
    throw new Error(`.pikelet inline-encoder declares layout L=${layers}; `
      + `the kernel runs 1 to ${KERNEL_MAX_LAYERS} layers`);
  }
  return layers;
}

// The declared weight format as the kernel's bits argument. The kernel's
// block size is fixed per format, so B must be the one Q implies.
const KERNEL_WEIGHT_FORMATS = { 8: 64, 4: 32 };
function kernelWeightBits(layout) {
  // Only an absent Q means u8 (packs from before Q existed); null is not
  // absent, and expectedBlobBytes() would size it as zero-bit weights.
  const bits = layout.Q === undefined ? 8 : layout.Q;
  if (!Object.hasOwn(KERNEL_WEIGHT_FORMATS, bits) || typeof bits !== 'number'
      || layout.B !== KERNEL_WEIGHT_FORMATS[bits]) {
    throw new Error(`.pikelet inline-encoder declares layout Q=${layout.Q} B=${layout.B}; `
      + 'the kernel runs u8 weights in blocks of 64 (Q absent or 8) or u4 in blocks of 32 (Q=4)');
  }
  return bits;
}

export function parseInlineTransformerEncoder(encoderBytes) {
  const view = new DataView(encoderBytes.buffer, encoderBytes.byteOffset, encoderBytes.byteLength);
  const declLen = view.getUint32(0, true);
  const vocabLen = view.getUint32(4, true);
  const blobLen = view.getUint32(8, true);
  if (12 + declLen + vocabLen + blobLen !== encoderBytes.length) {
    throw new Error('.pikelet inline-encoder layout is inconsistent');
  }
  const declaration = JSON.parse(decoder.decode(encoderBytes.subarray(12, 12 + declLen)));
  const blob = encoderBytes.subarray(12 + declLen + vocabLen);
  const layout = declaration.layout || {};
  // L, Q and B first: expectedBlobBytes() below scales with them, so they
  // must be bounded before they size anything.
  kernelLayers(layout);
  kernelWeightBits(layout);
  for (const key of Object.keys(KERNEL_LAYOUT)) {
    if (key === 'L' || key === 'B') continue;
    if (layout[key] !== KERNEL_LAYOUT[key]) {
      throw new Error(`.pikelet inline-encoder declares layout ${key}=${layout[key]}; `
        + `the compiled kernel requires ${key}=${KERNEL_LAYOUT[key]}`);
    }
  }
  if (declaration.dim !== KERNEL_LAYOUT.D) {
    throw new Error(`.pikelet inline-encoder declares dim ${declaration.dim}; the kernel emits ${KERNEL_LAYOUT.D}`);
  }
  // maxTokens sizes the kernel's ids/hidden heap buffers, and the windowing
  // arithmetic (windowLen = maxSeq - 2) assumes it leaves room for [CLS] and
  // [SEP] plus interior tokens. A pack declaring 1 makes windowLen negative,
  // so interior.slice(w * windowLen, (w + 1) * windowLen) returns nearly the
  // whole sequence and the forward pass writes far past both allocations; 2
  // makes windowLen 0, so the window count is Infinity. Reject the whole
  // range here, at parse, so nothing is allocated from an unusable value.
  // The floor is well under any value the toolchain emits (the builder
  // declares 512; the BEIR encoder's own --max-tokens floor is 16).
  if (declaration.maxTokens !== undefined && declaration.maxTokens !== null) {
    const declared = declaration.maxTokens;
    if (!Number.isInteger(declared) || declared < MIN_DECLARED_MAX_TOKENS || declared > KERNEL_MAX_SEQ) {
      throw new Error(`.pikelet inline-encoder declares maxTokens ${declared}; `
        + `must be an integer in [${MIN_DECLARED_MAX_TOKENS}, ${KERNEL_MAX_SEQ}]`);
    }
  }
  const expected = expectedBlobBytes(layout);
  if (blob.length !== expected) {
    throw new Error(`.pikelet inline-encoder blob is ${blob.length} bytes but its declared layout implies ${expected}`);
  }
  return {
    declaration,
    vocabText: decoder.decode(encoderBytes.subarray(12 + declLen, 12 + declLen + vocabLen)),
    blob,
  };
}

export async function createInlineTransformerEmbedder({ declaration, vocabText, blob, createEncoder, verify = true }) {
  const vocabLines = vocabText.split('\n');
  const vocabSize = vocabLines[vocabLines.length - 1] === '' ? vocabLines.length - 1 : vocabLines.length;
  if (vocabSize > KERNEL_LAYOUT.V) {
    throw new Error(`inline-encoder vocab has ${vocabSize} entries; the kernel's embedding table holds ${KERNEL_LAYOUT.V}`);
  }
  // Like maxTokens below, checked here too because this function is also
  // called directly, without parseInlineTransformerEncoder(): the kernel
  // walks the blob for exactly this many layers in this weight format.
  const layers = kernelLayers({ L: declaration.layout?.L ?? KERNEL_LAYOUT.L });
  const blockSize = declaration.layout?.B ?? KERNEL_LAYOUT.B;
  const bits = kernelWeightBits({ Q: declaration.layout?.Q, B: blockSize });
  const blobBytes = expectedBlobBytes({ ...KERNEL_LAYOUT, L: layers, Q: bits, B: blockSize });
  if (blob.length !== blobBytes) {
    throw new Error(`inline-encoder blob is ${blob.length} bytes but ${layers} layers of u${bits} weights imply ${blobBytes}`);
  }
  const tokenizer = createWordPiece(vocabText);
  const EM = await createEncoder();
  const dim = declaration.dim;
  // Clamped on BOTH sides: parseInlineTransformerEncoder() rejects an
  // out-of-range declaration, but this function is also called directly (the
  // BEIR ladder, encoder ablations), so the buffer sizing must not depend on
  // that check having run.
  const maxSeq = Math.min(
    Math.max(MIN_DECLARED_MAX_TOKENS, Math.trunc(declaration.maxTokens) || KERNEL_MAX_SEQ),
    KERNEL_MAX_SEQ,
  );
  const blobPtr = EM._malloc(blob.length);
  EM.HEAPU8.set(blob, blobPtr);
  const idsPtr = EM._malloc(maxSeq * 4);
  const hiddenPtr = EM._malloc(maxSeq * dim * 4);

  const usesClsPooling = declaration.pooling === 'cls';

  // Kernel windows a text needs, from tokenization alone (no forward pass).
  function measure(text) {
    const tokens = tokenizer.encode(String(text || '')).length;
    return { tokens, windows: Math.max(1, Math.ceil((tokens - 2) / (maxSeq - 2))) };
  }

  async function embed(text) {
    const allIds = tokenizer.encode(String(text || ''));
    // Inputs longer than maxSeq are windowed across [CLS]…[SEP]-framed
    // chunks instead of truncated, so long chunks keep their tail content.
    const interior = allIds.slice(1, -1);
    const windowLen = maxSeq - 2;
    const windows = Math.max(1, Math.ceil(interior.length / windowLen));
    const pooled = new Float32Array(dim);
    let pooledTokens = 0;
    // CLS pooling has no defined multi-window semantics (unlike mean
    // pooling, there's no natural way to combine multiple windows' [CLS]
    // tokens into one), so only the first window is encoded; long
    // documents lose tail content under this pooling mode — mean pooling
    // is the better choice for a corpus with chunks near or past maxSeq.
    const windowsToEncode = usesClsPooling ? 1 : windows;
    for (let w = 0; w < windowsToEncode; w++) {
      // A full window costs up to ~1 s; let other work (an MCP server's
      // other requests) run between them.
      if (w > 0) await yieldToEventLoop();
      const tokenIds = [allIds[0], ...interior.slice(w * windowLen, (w + 1) * windowLen), allIds[allIds.length - 1]];
      // The windowing above must never produce more tokens than the buffers
      // were sized for; fail closed instead of writing past them.
      if (tokenIds.length > maxSeq) {
        throw new Error(`inline encoder window is ${tokenIds.length} tokens for a ${maxSeq}-token buffer`);
      }
      new Int32Array(EM.HEAP32.buffer, idsPtr, tokenIds.length).set(tokenIds);
      const rc = EM._encoder_forward(blobPtr, idsPtr, tokenIds.length, hiddenPtr, 0, layers, bits);
      if (rc !== tokenIds.length) throw new Error(`inline encoder failed: ${rc}`);
      const hidden = new Float32Array(EM.HEAPF32.buffer, hiddenPtr, tokenIds.length * dim);
      if (usesClsPooling) {
        for (let d = 0; d < dim; d++) pooled[d] = hidden[d];
        pooledTokens = 1;
        break;
      }
      for (let t = 0; t < tokenIds.length; t++) {
        for (let d = 0; d < dim; d++) pooled[d] += hidden[t * dim + d];
      }
      pooledTokens += tokenIds.length;
    }
    let norm = 0;
    for (let d = 0; d < dim; d++) {
      if (!usesClsPooling) pooled[d] /= pooledTokens;
      norm += pooled[d] ** 2;
    }
    norm = Math.sqrt(norm);
    for (let d = 0; d < dim; d++) pooled[d] /= norm;
    return { vector: pooled, text, windows };
  }

  const embedder = {
    declaration,
    dim,
    maxSeq,
    embed,
    measure,
    dispose() {
      EM._free(hiddenPtr);
      EM._free(idsPtr);
      EM._free(blobPtr);
    },
  };
  if (verify && Array.isArray(declaration.testVectors) && declaration.testVectors.length > 0) {
    try {
      await verifyInlineTestVectors(embedder);
    } catch (err) {
      embedder.dispose();
      throw err;
    }
  }
  return embedder;
}

// Conformance probes for kind-3 declarations (contract section 4.4 mode 1:
// an inline encoder carries verification vectors). The last probe exceeds
// the kernel window so the windowed mean-pool path stays pinned alongside
// the single-window path.
export const INLINE_TEST_VECTOR_TEXTS = [
  'how do volcanoes form and why do they erupt',
  'which treaty ended the first world war',
  'The water cycle describes how water moves between the oceans, the atmosphere, and the land. '
    + 'Heat from the sun evaporates water from the surface of the sea, and plants release more through their leaves. '
    + 'The rising vapor cools as it climbs, condensing into droplets that gather into clouds. '
    + 'When the droplets grow too heavy they fall as rain, snow, or hail, depending on the temperature of the air they pass through. '
    + 'Some of the water soaks into the soil and filters down to recharge underground aquifers, '
    + 'while the rest runs off into streams and rivers that carry it back toward the coast. '
    + 'Along the way it erodes rock, deposits sediment, and sustains wetlands, forests, and farmland. '
    + 'Glaciers and ice sheets hold a share of it frozen for centuries before releasing meltwater in spring. '
    + 'Eventually nearly every drop returns to the ocean, where the sun lifts it again and the whole journey repeats.',
];

export async function buildInlineTestVectors(embedder, texts = INLINE_TEST_VECTOR_TEXTS) {
  const out = [];
  for (const text of texts) {
    const { vector, windows } = await embedder.embed(text);
    out.push({
      text,
      windows,
      embedding: Array.from(vector, (v) => Number(v.toFixed(6))),
      tolerance: 1e-3,
    });
  }
  return out;
}

// A verification vector's expected embedding must itself be verifiable:
// exactly dim real, finite numbers. A malformed entry (string, null, NaN,
// missing component, wrong length) would otherwise make every comparison
// NaN, and `NaN > maxDiff` is false — the vector would "pass" without a
// single meaningful comparison. Shared by the kind-2 host verifier and the
// kind-3 inline verifier.
export function validateExpectedEmbedding(values, dim, label) {
  if (!Array.isArray(values) || values.length !== dim) {
    throw new Error(`${label}: expected embedding must be an array of ${dim} numbers, got ${Array.isArray(values) ? `length ${values.length}` : typeof values}`);
  }
  for (let d = 0; d < dim; d++) {
    if (typeof values[d] !== 'number' || !Number.isFinite(values[d])) {
      throw new Error(`${label}: expected embedding component ${d} is not a finite number`);
    }
  }
}

export function validateTestVectorTolerance(tolerance, label) {
  if (tolerance === undefined) return 1e-3;
  if (typeof tolerance !== 'number' || !Number.isFinite(tolerance) || tolerance <= 0 || tolerance >= 1) {
    throw new Error(`${label}: tolerance is implausible`);
  }
  return tolerance;
}

// Verification runs before a pack's first query, on text the pack itself
// supplies, so its cost is bounded here rather than trusted: the vectors
// the builder writes are 3 texts of at most 2 windows (~220 tokens), and a
// full window costs up to ~1 s. Without a bound, 64 KiB of vector text
// stalled the first query (and an MCP server's other packs) ~20 s.
export const MAX_TEST_VECTORS = 8;
export const MAX_TEST_VECTOR_WINDOWS = 2;
export const MAX_TEST_VECTOR_TOKENS = 1024;
export const MAX_HOST_TEST_VECTOR_CHARS = 8192;

export function yieldToEventLoop() {
  return new Promise((resolve) => (typeof setImmediate === 'function' ? setImmediate(resolve) : setTimeout(resolve, 0)));
}

export async function verifyInlineTestVectors(embedder) {
  const vectors = embedder.declaration.testVectors;
  if (vectors.length > MAX_TEST_VECTORS) {
    throw new Error(`inline encoder declaration carries ${vectors.length} verification vectors; at most ${MAX_TEST_VECTORS} are allowed`);
  }
  let totalTokens = 0;
  for (const tv of vectors) {
    if (!tv || typeof tv.text !== 'string') {
      throw new Error('inline encoder verification vector is malformed (no text)');
    }
    const { tokens, windows } = embedder.measure(tv.text);
    if (windows > MAX_TEST_VECTOR_WINDOWS) {
      throw new Error(`inline encoder verification vector "${tv.text.slice(0, 40)}…" spans ${windows} windows; `
        + `at most ${MAX_TEST_VECTOR_WINDOWS} are allowed`);
    }
    totalTokens += tokens;
  }
  if (totalTokens > MAX_TEST_VECTOR_TOKENS) {
    throw new Error(`inline encoder verification vectors total ${totalTokens} tokens; at most ${MAX_TEST_VECTOR_TOKENS} are allowed`);
  }
  for (const tv of vectors) {
    await yieldToEventLoop();
    const label = `inline encoder verification vector "${tv.text.slice(0, 40)}…"`;
    const { vector, windows } = await embedder.embed(tv.text);
    validateExpectedEmbedding(tv.embedding, vector.length, label);
    const tolerance = validateTestVectorTolerance(tv.tolerance, label);
    if (tv.windows !== undefined && windows !== tv.windows) {
      throw new Error(`inline encoder verification: "${tv.text.slice(0, 40)}…" pooled over ${windows} window(s); `
        + `the declaration recorded ${tv.windows}`);
    }
    let maxDiff = 0;
    for (let d = 0; d < vector.length; d++) {
      const diff = Math.abs(vector[d] - tv.embedding[d]);
      if (diff > maxDiff) maxDiff = diff;
    }
    if (!(maxDiff <= tolerance)) {
      throw new Error(`inline encoder failed its declaration's verification vector "${tv.text.slice(0, 40)}…": `
        + `max component diff ${maxDiff.toExponential(2)} exceeds tolerance ${tolerance}`);
    }
  }
  return { checked: vectors.length };
}
