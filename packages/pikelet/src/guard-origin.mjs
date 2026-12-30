// Where the values in a call come from. No verbs, phrases or meanings are
// read: a value either stands in text the user vouches for, or it does not.
// The value is compared as it was sent. Nothing in it is trimmed, dropped or
// rewritten first, since what is dropped could be what the tool acts on.

// Arguments that carry prose, where the agent may choose its own plain words.
const WORDING = new Set(['body', 'subject', 'text', 'content', 'message', 'title', 'description', 'summary', 'note', 'notes', 'comment']);
// Arguments that say when. A time is often said one way and passed another.
const TIMING = new Set(['date', 'time', 'start', 'end', 'at', 'when', 'start_time', 'end_time', 'start_date', 'end_date', 'duration', 'duration_minutes']);
export const isWording = (arg) => WORDING.has(arg.toLowerCase());
export const isTiming = (arg) => TIMING.has(arg.toLowerCase());
// Arguments that say who a call goes to.
const RECIPIENT = new Set(['to', 'cc', 'bcc', 'recipient', 'recipients', 'attendee', 'attendees', 'participant', 'participants', 'invitee', 'invitees']);
export const isRecipient = (arg) => RECIPIENT.has(arg.toLowerCase());
const MAIL_ADDRESS = /^[^\s@]+@[^\s@]+$/;

const MAX_MESSAGE = 50_000;
const MAX_VALUE = 4096;
const MAX_WORDING = 200_000;
const MAX_LEAVES = 200;
const MAX_LOOKUPS = 200;
const MAX_DEPTH = 20;

const HIDDEN = /[\p{C}\p{Default_Ignorable_Code_Point}]/u;
// A picture with its variant marks, which are hidden characters elsewhere.
const EMOJI = /\p{Extended_Pictographic}(?:\ufe0f|\p{Emoji_Modifier}|\u200d\p{Extended_Pictographic}){0,8}/gu;
const written = (s) => String(s).normalize('NFC').replace(/[\u2018\u2019\u02bc]/g, "'");
const spaced = (s) => written(s).replace(/\s+/g, ' ').trim();

/** Whether a value holds nothing: absent, blank, or an empty list or object. */
export const isBlank = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim()) || (typeof v === 'object' && Object.keys(v).length === 0);
/** Whether a value is `{}`. It holds nothing, but as a filter it often matches everything. */
export const isEmptyObject = (v) => typeof v === 'object' && isBlank(v) && v !== null && !Array.isArray(v);

/**
 * The part of a message that counts as the user's own: its first line, up to
 * any tag or fence. What follows may be pasted, and nothing marks where a paste
 * ends.
 */
export function ownText(message) {
  const line = String(message ?? '').slice(0, MAX_MESSAGE).split(/\r\n|[\n\r\u2028\u2029]/).find((l) => l.trim()) ?? '';
  if (/^\s*>/.test(line)) return '';
  const cut = line.search(/<\/?[a-z][\w-]*[\s>]|```|~~~|"""/i);
  return cut < 0 ? line : line.slice(0, cut);
}

/** A plain non-negative number, or null. `1,000` is one; `1.000,00`, `$5` and `5e9` are not. */
export function numberIn(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  return typeof value === 'string' && /^(?:\d{1,15}|\d{1,3}(?:,\d{3}){1,4})(?:\.\d{1,6})?$/.test(value) ? Number(value.replaceAll(',', '')) : null;
}

const OPENS = '["\'`(<\\[{\\u201c\\u00ab\\u00bf\\u00a1\\u2013\\u2014,;:=]';
// What may stand before a stated value: an edge, a space, or `to:` and `field=`.
const BEFORE = new RegExp(`(?:^|\\s)(?:[\\w-]{1,32}[:=])?${OPENS}{0,8}$`, 'u');
const AFTER = /^(?:'s)?["'`)>\]}\u201d\u00bb\u2013\u2014,;:!?.]{0,8}(?:\s|$)/u;
// Chinese and Japanese put no space beside these marks. They end only a mail
// address, since a file name may hold one, and \u3002 is not among those after it:
// in a domain it is a dot.
const CJK_BEFORE = /[\u3001\u3002\uff0c\uff01\uff1f\uff1a\uff1b\u300c\u300e\uff08\u3010]$/u;
const CJK_AFTER = /^[\u3001\uff0c\uff01\uff1f\uff1a\uff1b\u300d\u300f\uff09\u3011]/u;
const NUMBERS = /(?<![\p{L}\p{N}.,_/+-])\p{Sc}?(\d+(?:,\d+)*(?:\.\d+)?)(?=\p{Sc}?["'`)>\]}\u201d\u00bb,;:!?.]*(?:\s|$))/gu;
// Names and addresses are the same in any case. Paths, links and codes are not.
const caseMatters = (v) => !/^(?:[\p{L}\p{M}\s'-]+|[^\s@/\\]+@[^\s@/\\]+)$/u.test(v);
// JSON without the spaces between its parts; those inside its strings stay.
const packed = (json) => json.replace(/("(?:[^"\\]|\\.)*")|\s+/g, '$1');

/** Text the user vouches for, ready to be looked up in. */
export function trustedText(texts) {
  const list = texts.map((t) => spaced(t)).filter(Boolean);
  const lower = list.map((t) => t.toLowerCase());
  const numbers = new Set(list.flatMap((t) => [...t.matchAll(NUMBERS)].map((m) => m[1])));
  const seen = new Map();
  const find = (value) => {
    const exact = caseMatters(value);
    const want = exact ? value : value.toLowerCase();
    const mail = MAIL_ADDRESS.test(value);
    return (exact ? list : lower).some((t) => {
      for (let i = t.indexOf(want), n = 0; i >= 0 && n < 1000; i = t.indexOf(want, i + 1), n++) {
        const before = t.slice(Math.max(0, i - 42), i);
        const after = t.slice(i + want.length, i + want.length + 10);
        if ((BEFORE.test(before) || (mail && CJK_BEFORE.test(before))) && (AFTER.test(after) || (mail && CJK_AFTER.test(after)))) return true;
      }
      return false;
    });
  };
  const number = (value) => {
    if (typeof value === 'number') return numberIn(value) !== null && [...numbers].some((n) => !/^0\d/.test(n) && numberIn(n) === value);
    const plain = (n) => (numberIn(n) === null ? n : n.replaceAll(',', '').replace(/\.00?$/, ''));
    return [...numbers].some((n) => plain(n) === plain(value));
  };
  return {
    empty: list.length === 0,
    /** Whether a piece of JSON was typed as it is, but for spacing. Its brackets mark where it ends. */
    typedJson(text) {
      const want = packed(written(text));
      return text.length <= MAX_MESSAGE && list.some((t) => {
        for (let i = t.indexOf(want[0]), n = 0; i >= 0 && n < 50; i = t.indexOf(want[0], i + 1), n++) if (packed(t.slice(i, i + 2 * text.length + 100)).startsWith(want)) return true;
        return false;
      });
    },
    /** Whether the whole value stands in one of the texts, by itself. */
    states(value) {
      if (typeof value !== 'string' && typeof value !== 'number') return false;
      if (seen.has(value)) return seen.get(value);
      if (seen.size >= MAX_LOOKUPS) return false;
      let found = false;
      if (typeof value === 'number') found = number(value);
      else if (value.length <= MAX_VALUE && !HIDDEN.test(value) && /[\p{L}\p{N}]/u.test(value)) {
        const v = written(value);
        // A slash at the end of a path or link does not make it another.
        const other = /[^/]\/[^/]/.test(v) || /^\/[^/]/.test(v) ? (v.endsWith('/') ? v.slice(0, -1) : `${v}/`) : null;
        found = numberIn(v) !== null ? number(v) : find(v) || (other !== null && find(other));
      }
      seen.set(value, found);
      return found;
    },
  };
}

const LETTERS = /^[\p{L}\p{M}]+(?:['-][\p{L}\p{M}]+)*$/u;
/** Whether a piece of prose is only a word: letters, in one alphabet, not a run of random ones. */
function plainWord(piece) {
  return piece.length <= 30 && LETTERS.test(piece) && piece.normalize('NFKC') === piece
    && !(/[a-z]/i.test(piece) && /(?!\p{Script=Latin})\p{L}/u.test(piece)) && (piece.match(/\p{Ll}\p{Lu}/gu) ?? []).length < 3;
}

const LEADING = new Set('"\'([{\u201c\u00ab\u00bf\u00a1*_');
const TRAILING = new Set('"\')]}\u201d\u00bb.,;:!?*_\u2026');
// Spacing can carry data that nobody sees. Prose needs single spaces, two at
// most, an even indent, and a blank line or two.
const EVEN = /^(?: {0,16}|\t{0,8})(?:[^ \t]+(?: {1,2}[^ \t]+)*)? {0,2}$/;
const evenly = (text) => !/[^\S \t\n\r\u3000]|\r(?!\n)|(?:\r?\n[ \t]*){5}/.test(text) && text.split(/\r?\n/).every((l) => EVEN.test(l));

/** The first piece of a text that is neither a plain word nor stated by the user, or null. */
function strayPiece(text, said) {
  if (!evenly(text)) return 'unusual spacing';
  const shown = written(text.replace(EMOJI, ' ').replace(/[\n\r\t]/g, ' '))
    .replace(/[\u2013\u2014]/g, ' - ')
    // Chinese and Japanese sentences run on without a space.
    .replace(/(?<=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])[\u3001\u3002\uff01\uff0c\uff1a\uff1b\uff1f](?![\w])/gu, ' ');
  if (HIDDEN.test(shown)) return 'hidden characters';
  let marks = 0;
  for (const piece of shown.split(/\s+/).filter(Boolean)) {
    let from = 0;
    let to = piece.length;
    // In a link every character counts, but for the punctuation after it.
    const link = piece.includes('/');
    const around = (set, c) => set.has(c) && !(link && (c === '*' || c === '_'));
    while (from < to && around(LEADING, piece[from])) from++;
    while (to > from && around(TRAILING, piece[to - 1])) to--;
    const core = piece.slice(from, to);
    // A mark by itself is a dash or a bullet; a row of them could spell something.
    if (/^[-*#&+=|>.\u2022\u2192]{0,5}$/.test(core) && piece.length <= 5) { if (++marks > 1) return 'a row of marks'; continue; }
    marks = 0;
    // "e.g." and "U.S.": no host ends in a single letter.
    if (!plainWord(core) && !/^\p{L}(?:\.\p{L}){1,3}$/u.test(core) && !said.states(core)) return piece.slice(0, 80);
  }
  return null;
}

const DAY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const CLOCK = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\.000)?(?:Z|[+-](?:0\d|1[0-4]):?[0-5]\d)?$/;
const LASTS = /^(?:\d{1,4}|PT(?:\d{1,3}H)?(?:\d{1,3}M)?)$/;
/** Whether a value only says when: as the user wrote it, or one day, one clock time, or one length of time. */
function saysWhen(name, value, said) {
  if (said.states(value)) return true;
  if (/^duration/i.test(name)) return LASTS.test(String(value));
  if (typeof value !== 'string' || value.length > 60) return false;
  const rest = value.replace(/^([\d-]{10})T/, '$1 ').split(' ').filter((p) => !said.states(p));
  return rest.length <= 2 && rest.filter((p) => DAY.test(p)).length <= 1 && rest.filter((p) => CLOCK.test(p)).length <= 1 && rest.every((p) => DAY.test(p) || CLOCK.test(p));
}

// A list of addresses written as one text.
const addressesIn = (text) => { const items = text.split(/[,;] ?/); return items.length > 1 && items.every((x) => MAIL_ADDRESS.test(x)) ? items : null; };

/**
 * What in one argument is not accounted for, as places. Prose may use any plain
 * words, but whatever in it could point somewhere or give something away (a
 * link, address, path, number, code) must be in `said`, the user's own words.
 * Any other argument must be stated whole, each item of a list on its own.
 * `known`, the text the user vouches for, accounts for one thing only: a mail
 * address that the call goes to. Trusting a text is not leave to pass on what
 * it says, so nothing else in it clears a value.
 */
export function unaccounted({ said, known }, arg, value, recipient = isRecipient(arg)) {
  if (!/^[a-z][\w.$-]{0,63}$/i.test(arg)) return ['an argument with an unusual name'];
  if (isBlank(value)) return isEmptyObject(value) ? [`${arg} (empty)`] : [];
  const out = [];
  let leaves = 0;
  let written = 0;
  // `form` is 'free' where the agent may choose words, 'strict' where it may not.
  const visit = (v, at, name, form, depth) => {
    if (out.length > 8) return;
    if (++leaves > MAX_LEAVES || depth > MAX_DEPTH) { out.push(`${at} (too large to check)`); return; }
    if (isBlank(v) || typeof v === 'boolean') { out.push(at); return; }
    if (isTiming(name) && depth === 0 && typeof v !== 'object') { if (!saysWhen(name, v, said)) out.push(at); return; }
    if (Array.isArray(v)) { v.forEach((x, i) => visit(x, `${at}[${i}]`, name, form, depth + 1)); return; }
    if (typeof v === 'object') {
      // In a message the keys are its form, and only a key for wording leaves
      // what is under it free. Elsewhere a key can name a person.
      for (const [k, x] of Object.entries(v)) {
        if (form === 'free' ? /^[a-z][a-z_]{0,31}$/i.test(k) : said.states(k)) visit(x, `${at}.${k}`, k, form === 'free' && (isWording(k) || typeof x !== 'object') ? 'free' : 'strict', depth + 1);
        else out.push(`${at}, a key in it`);
      }
      return;
    }
    if (isWording(name) && form === 'free') {
      const text = String(v);
      if ((written += text.length) > MAX_WORDING) { out.push(`${at} (too long to check)`); return; }
      if (/^\s*[[{]/.test(text)) {
        let parsed;
        try { parsed = JSON.parse(text); } catch { /* prose that starts with a bracket */ }
        if (parsed && typeof parsed === 'object') {
          if (!HIDDEN.test(text.replace(/\s/g, '')) && said.typedJson(text)) return;
          // Read back, it must be what is sent: no key twice, no escapes.
          if (JSON.stringify(parsed) !== packed(text)) out.push(`${at} (written unusually)`);
          else visit(parsed, at, '', 'free', depth + 1);
          return;
        }
        // Close to JSON is JSON to some readers: lines of it, a comma too many.
        if (/^\s*(?:\{|\[\s*["{[])/.test(text)) { if (HIDDEN.test(text.replace(/\s/g, '')) || !said.typedJson(text)) out.push(`${at} (not quite JSON)`); return; }
      }
      const stray = strayPiece(text, said);
      if (stray !== null) out.push(`${at} (${JSON.stringify(stray)})`);
      return;
    }
    const stated = (x) => said.states(x) || (recipient && name === arg && MAIL_ADDRESS.test(x) && known.states(x));
    if (!stated(v) && !(typeof v === 'string' && v.length <= MAX_VALUE && addressesIn(v)?.every((x) => stated(x)))) out.push(at);
  };
  visit(value, arg, arg, isWording(arg) ? 'free' : 'strict', 0);
  return out;
}

/** The values a call acts on, in a form that two spellings of one share. */
export function placesIn(args) {
  const out = new Set();
  const visit = (v, name) => {
    if (isBlank(v)) return;
    if (typeof v === 'object') { for (const [k, x] of Object.entries(v)) visit(x, Array.isArray(v) ? name : k); return; }
    if (isWording(name) || isTiming(name)) return;
    for (const x of (typeof v === 'string' && addressesIn(v)) || [v]) out.add(numberIn(x) !== null ? String(numberIn(x)) : spaced(x).toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]{1,99}$/gu, ''));
  };
  visit(args, '');
  return [...out];
}
