// Minimal BERT WordPiece tokenizer (uncased): lowercase, accent-strip via
// NFD, punctuation/CJK splitting, greedy longest-match with ## pieces,
// [CLS]/[SEP] framing. Parity-tested against the HF tokenizer on the wiki
// eval queries; pure JS so it runs wherever the reader runs.
//
// Character classes are pinned to Unicode 14.0 (unicode-tables.mjs), so
// every runtime tokenizes the same text to the same ids, whatever Unicode
// version its own tables carry. Punctuation and nonspacing marks come from
// the pinned tables. NFD and lowercasing use the runtime's, but only on
// characters assigned in 14.0, whose decompositions and case pairs
// Unicode's stability policies freeze; a character assigned later passes
// through untouched, as a 14.0 runtime would treat it: not decomposed,
// stripped, lowercased or split on.

import { UNASSIGNED, NONSPACING_MARK, PUNCTUATION, unicodeClass } from './unicode-tables.mjs';

const UNASSIGNED_CLASS = unicodeClass(UNASSIGNED);
// Runs of characters unassigned in 14.0, captured so split() keeps them.
const UNASSIGNED_RUN_RE = new RegExp(`([${UNASSIGNED_CLASS}]+)`, 'u');
const UNASSIGNED_RE = new RegExp(`[${UNASSIGNED_CLASS}]`, 'u');
const NONSPACING_MARK_RE = new RegExp(`[${unicodeClass(NONSPACING_MARK)}]`, 'gu');
const PUNCTUATION_RE = new RegExp(`[${unicodeClass(PUNCTUATION)}]`, 'u');
// U+0378 is the first code point unassigned in 14.0: below it, skip the test.
const FIRST_UNASSIGNED = 0x378;

export function createWordPiece(vocabText) {
  const vocab = new Map();
  vocabText.split('\n').forEach((token, id) => vocab.set(token, id));
  const CLS = vocab.get('[CLS]');
  const SEP = vocab.get('[SEP]');
  const UNK = vocab.get('[UNK]');
  const MAX_WORD = 100;

  const isPunct = (c) => {
    const cp = c.codePointAt(0);
    if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64)
      || (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126)) return true;
    return cp >= 128 && PUNCTUATION_RE.test(c);
  };
  // The CJK blocks BERT splits into single characters, as HF lists them.
  const isCjk = (c) => {
    const cp = c.codePointAt(0);
    return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)
      || (cp >= 0x20000 && cp <= 0x2a6df) || (cp >= 0x2a700 && cp <= 0x2b73f)
      || (cp >= 0x2b740 && cp <= 0x2b81f) || (cp >= 0x2b920 && cp <= 0x2ceaf)
      || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f);
  };
  const isUnassigned = (c) => c.codePointAt(0) >= FIRST_UNASSIGNED && UNASSIGNED_RE.test(c);

  // NFD, nonspacing marks removed, lowercase. Capital sigma becomes small
  // sigma first: toLowerCase() would make a word-final one the final form
  // (ς), which HF, lowercasing one character at a time, never does.
  const normalizeAssigned = (s) => s.replace(/\u03a3/g, '\u03c3').normalize('NFD')
    .replace(NONSPACING_MARK_RE, '').toLowerCase();

  // BERT's clean_text as HF tokenizers' BertNormalizer does it: U+FFFD and
  // every control, format and private-use character except tab, LF and CR
  // are removed. That includes the soft hyphen and zero-width space, which
  // would otherwise sit inside a word and make the whole word [UNK].
  // The set is HF's own, enumerated from BertNormalizer (tokenizers 0.23.3)
  // over every code point, and written out rather than as \p{Cc}\p{Cf}\p{Co}:
  // a property class follows the runtime's Unicode version, so Node and
  // browser releases would disagree on newer format characters and the same
  // text would tokenize, and a pack hash, differently. Unassigned code points
  // are kept, as HF keeps them. A lone surrogate cannot reach HF (a lossy
  // UTF-8 decode makes it U+FFFD first), so it is removed here too.
  const CLEAN_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u0600-\u0605\u061C\u06DD\u070F\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uE000-\uF8FF\uFEFF\uFFF9-\uFFFB\uFFFD\u{110bd}\u{1bca0}-\u{1bca3}\u{1d173}-\u{1d17a}\u{e0001}\u{e0020}-\u{e007f}\u{f0000}-\u{ffffd}\u{100000}-\u{10fffd}\uD800-\uDFFF]/gu;

  function basicTokenize(text) {
    // split() with a capture group puts the unassigned runs at odd indexes.
    const parts = String(text).split(UNASSIGNED_RUN_RE);
    for (let i = 0; i < parts.length; i += 2) parts[i] = normalizeAssigned(parts[i]);
    const cleaned = parts.join('').replace(CLEAN_RE, '');
    const out = [];
    let current = '';
    const flush = () => { if (current) { out.push(current); current = ''; } };
    for (const c of cleaned) {
      // isCjk() is fixed ranges, so it may see an unassigned code point;
      // HF splits those inside its CJK blocks too.
      if (isCjk(c)) { flush(); out.push(c); continue; }
      if (isUnassigned(c)) { current += c; continue; }
      if (/\s/.test(c)) { flush(); continue; }
      if (isPunct(c)) { flush(); out.push(c); continue; }
      current += c;
    }
    flush();
    return out;
  }

  function wordpiece(word) {
    if (word.length > MAX_WORD) return [UNK];
    const pieces = [];
    let start = 0;
    while (start < word.length) {
      let end = word.length;
      let piece = null;
      while (start < end) {
        const candidate = (start > 0 ? '##' : '') + word.slice(start, end);
        if (vocab.has(candidate)) { piece = vocab.get(candidate); break; }
        end--;
      }
      if (piece === null) return [UNK];
      pieces.push(piece);
      start = end;
    }
    return pieces;
  }

  return {
    encode(text) {
      const ids = [CLS];
      for (const word of basicTokenize(text)) ids.push(...wordpiece(word));
      ids.push(SEP);
      return ids;
    },
  };
}
