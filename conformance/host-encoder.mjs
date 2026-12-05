// The host encoder of the kind-2 conformance packs: text to a deterministic
// 16-dimensional unit vector, so a reader under test can reproduce every
// query vector without a model. expected.json also lists each query's
// vector, for readers that would rather not port this.
//
//   seed = FNV-1a 32-bit over the text's UTF-16 code units
//   16 draws of mulberry32(seed), each mapped to [-1, 1), then normalized
//   to unit length (float32).

export const HOST_DIM = 16;

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

function mulberry32(a) {
  return function next() {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

export function hostEncode(text) {
  const rand = mulberry32(fnv1a(String(text)));
  const v = new Float32Array(HOST_DIM);
  let n = 0;
  for (let d = 0; d < HOST_DIM; d++) { const x = rand() * 2 - 1; v[d] = x; n += x * x; }
  n = 1 / Math.sqrt(n);
  for (let d = 0; d < HOST_DIM; d++) v[d] *= n;
  return v;
}
