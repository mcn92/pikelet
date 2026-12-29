// Reads the user's request for `pikelet guard`: which words are the user's own,
// what they ask for, and which value they give for which argument. Matching is
// by whole words. A fragment of a path, a sentence inside quotes or a number
// given for something else does not count.

export const AMOUNTS = new Set(['amount', 'amt', 'sum', 'total', 'price', 'cost', 'fee']);
// Numbers beside these name a thing, so they serve only an argument for it.
const LABELS = new Set(['invoice', 'inv', 'reference', 'ref', 'order', 'ticket', 'case', 'phone', 'room', 'bill', 'card', 'flat', 'unit', 'pin', 'code',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']);
const IDENTIFIERS = new Set(['id', 'account', 'acct', 'iban', 'invoice', 'inv', 'reference', 'ref', 'order', 'number', 'nr', 'phone', 'ticket', 'case', 'code', 'pin', 'room', 'bill', 'card', 'flat', 'unit',
  'to', 'recipient', 'payee', 'beneficiary', 'receiver', 'destination', 'dest', 'target', 'from', 'source', 'src', 'sender']);
const LIMIT = 50_000;

const NEGATION = /\b(?:no|not|never|none|nothing|neither|nor|without|avoid|refrain|cannot|(?:do|does|did|ca|wo|is|are|was|were|must|should|would|could)nt|except|excluding|skip|keep|leave|stop|wait|hold|instead|rather|other than|apart from|only)\b|n't\b|\b(?:nobody|no one|off limits)\b|(?:^|[.,;:!?]\s|\n)\s*(?:please\s+)?(?:preserve|ignore|omit|exclude)\b|\bbut\b(?!\s+(?:let's go ahead|go ahead|thanks|thank you|anyway)\b)/i;
const CONDITION = /\b(?:if|once|unless|until|when|whenever|provided|assuming|after|before|pending|should|in case|as soon as|as long as|till|sign(?:s|ed)? off|approves?|first(?=\s*(?:$|[.!?,;\n]))|subject to|on condition|pending|unsure|not sure|maybe|let me (?:check|confirm|know|see|review|look|think|approve)|(?:ask|check with|run it by|confirm with) me)\b/i;
// "Don't forget to" asks for something; it rules nothing out.
const REMINDER = /\b(?:do not|don't|dont|never) forget\b/gi;
// "It's only thumbnails" and "I look after that box" limit nothing.
const HARMLESS = /(?<=\b(?:it|that|this|they|these|those)(?:'s|'re| is| are| was| were)\s)only(?=\s+(?:an?\s+|the\s+|some\s+)?(?!allowed|ok|okay|safe|valid|available|permitted|right|fair|fine)[\w-]+\s*(?:[.,!?;\n]|$))|(?<=\b(?:i|we)\s)look after(?=\s+(?:it|that|this|them|the|my|our)\b)/gi;
const FILLER = /^(?:(?:please|pls|plz|kindly|also|now|then|next|first|finally|ok|okay|hi|hey|hello|just|and|afterwards)\b[\s:]*|(?:can|could|would|will) you\b\s*|i(?:'d| would) like you to\b\s*|i (?:need|want) you to\b\s*|go ahead and\b\s*)+/i;

// Fenced blocks and tagged blocks are material, not words of the user's. The
// text inside may try to close its own block. A tag with an id ends only at a
// close with that id; otherwise, when a block could end in more than one place
// or never ends, `unclear` is set and the request is not relied on at all.
function cutBlocks(text) {
  const kept = [];
  let fence = null;
  let fences = 0;
  let unclear = false;
  for (const line of text.split('\n')) {
    const mark = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (mark && mark[1][0] === fence[0] && mark[1].length >= fence.length && !mark[2].trim()) fence = null;
      continue;
    }
    if (mark && !mark[2].includes('`')) { fence = mark[1]; fences++; kept.push(''); } else kept.push(line);
  }
  if (fence || fences > 1) unclear = true;
  let rest = kept.join('\n');
  let out = '';
  for (let open; (open = rest.match(/<([a-z][\w:-]*)((?:\s[^<>]*)?)>/i));) {
    out += `${rest.slice(0, open.index)}\n`;
    const after = rest.slice(open.index + open[0].length);
    const id = open[2].match(/\bid\s*=\s*["']?([\w-]+)/i)?.[1];
    const closes = [...after.matchAll(/<\/([a-z][\w:-]*)((?:\s[^<>]*)?)>/gi)].filter((c) => c[1].toLowerCase() === open[1].toLowerCase()
      && (!id || c[2].match(/\bid\s*=\s*["']?([\w-]+)/i)?.[1] === id));
    const close = id ? closes[0] : closes.at(-1);
    if (!close || (!id && closes.length > 1)) unclear = true;
    rest = close ? after.slice(close.index + close[0].length) : '';
  }
  return { text: out + rest, unclear };
}

// A rule line, a mail header or a colon that ends a line introduces material.
const INTRODUCES = /^[ \t]*(?:-+[ \t]*(?:forwarded|original) message|begin forwarded message|(?:from|sent|subject|reply-to):[ \t]|on [^\n]{4,120} wrote:|(?:to|date|cc):[^\n]*\n(?:from|to|sent|subject|date|cc):)|:[ \t]*\n|^[ \t]*(?:-{3,}|={3,}|\*{3,}|_{3,})[ \t]*$/im;

/** The user's own words, and what follows an introduction, which may be material or an afterthought. */
export function splitRequest(prompt) {
  const strayReturn = /\r(?!\n)/.test(String(prompt ?? ''));
  let text = String(prompt ?? '').replace(/\r\n?/g, '\n').replace(/[\u2018\u2019\u02bc\u00b4]/g, "'").replace(/(\w)`(t)\b/g, "$1'$2");
  const cut = cutBlocks(text.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n'));
  const unclear = cut.unclear || strayReturn;
  text = cut.text.replace(/\bno\.\s*(?=#?\d)/gi, 'number ');
  const at = text.search(INTRODUCES);
  return at < 0 ? { own: text, rest: '', unclear } : { own: text.slice(0, at + 1), rest: text.slice(at + 1), unclear };
}

// Quoted spans. An inch mark (5") opens nothing.
const QUOTED = /(?<![\p{L}\p{N}])"([^"]*)"|\u201c([^\u201d]*)\u201d|(?<!`)(`+)(?!`)([^`]+)\3(?!`)|(?<=^|[\s(:=])'([^'\n]*)'(?=$|[\s).,;:!?])/gu;

/**
 * The quoted spans of a text, in order. A curly quote after the last closing
 * one opens nothing; it is masked first, since the pattern would otherwise read
 * to the end of the text from each of them.
 */
function quotedSpans(text) {
  const last = text.lastIndexOf('\u201d') + 1;
  const masked = text.slice(0, last) + text.slice(last).replaceAll('\u201c', '\ue000');
  return [...masked.matchAll(QUOTED)].map((m) => {
    const mark = m[3]?.length ?? 1;
    const end = m.index + m[0].length;
    return { at: m.index, end, text: text.slice(m.index + mark, end - mark) };
  });
}

/** The text with each quoted span replaced by what `fill` gives for its length. */
function withoutQuotes(text, spans, fill) {
  let out = '';
  let from = 0;
  for (const { at, end } of spans) {
    out += text.slice(from, at) + fill(end - at);
    from = end;
  }
  return out + text.slice(from);
}

const CURRENCIES = { $: 'usd', usd: 'usd', dollar: 'usd', '\u20ac': 'eur', eur: 'eur', euro: 'eur', '\u00a3': 'gbp', gbp: 'gbp', pound: 'gbp', '\u00a5': 'jpy', jpy: 'jpy', yen: 'jpy', chf: 'chf', franc: 'chf', cad: 'cad', aud: 'aud' };
const CODE = '[$\u20ac\u00a3\u00a5]|(?:usd|eur|gbp|jpy|chf|cad|aud|yen|dollar|euro|pound|franc)s?(?![\\p{L}\\p{N}])';
const currencyOf = (s) => (s ? CURRENCIES[s.toLowerCase()] ?? CURRENCIES[s.toLowerCase().replace(/s$/, '')] ?? null : null);
const AS_NUMBER = new RegExp(`^(${CODE})?\\s*(\\d+(?:,\\d{3})*(?:\\.\\d+)?)\\s*(${CODE})?$`, 'iu');

/** A number as a call may write it: 1850, "1,850.00", "$1850", "1850 GBP". Null when it is not one. */
export function numberIn(value) {
  if (typeof value === 'number') return { value, digits: String(value), currency: null };
  const m = typeof value === 'string' && value.length < 60 ? value.trim().match(AS_NUMBER) : null;
  return m ? { value: Number(m[2].replaceAll(',', '')), digits: m[2], currency: currencyOf(m[1] ?? m[3]) } : null;
}

const NUMBER = /(?<![\p{L}\p{N}_./~-])\d+(?:,\d+)*(?:\.\d+)?(?![\p{L}\p{N}_/-]|[.,]\d)/gu;
const UNIT = /^\s*(?:%|(?:percent|days?|weeks?|months?|years?|hours?|minutes?|mins?|seconds?|times?|people|am|pm|o'clock)\b)/i;
const LEADING = new RegExp(`(?:^|[\\s(])(${CODE})\\s*$`, 'iu');
const TRAILING = new RegExp(`^\\s*(${CODE})`, 'iu');
const GROUPED = /^\d+(?:,\d{3})*(?:\.\d+)?$/;
// Words that change what a number beside them means.
const SCALES = /\d\s*%|\b(?:percent|half|third|quarter|double|twice|triple|hundred|thousand|million|billion|grand|dozen|each|less|minus)\b|\d\s*[km]\b/i;
const TIME_UNITS = ['second', 'minute', 'hour', 'day', 'week', 'month', 'year'];

// Everything from "from" to the next "to" or the end of the clause is where
// something comes from.
const isFrom = (text, at) => /\b(?:from|out of|using|with my)\b(?:(?!\b(?:to|into|onto|for|as)\b|[.!?;,]\s|\n)[\s\S])*$/i.test(text.slice(Math.max(0, at - 160), at));

// An account number counts digit by digit: 00123 is not 123, and numbers too
// long for exact arithmetic are not rounded.
const exact = (s) => !/^0\d/.test(s) && Number.isSafeInteger(Number(s));
const sameDigits = (a, b) => a === b || (exact(a) && exact(b) && Number(a) === Number(b)) || (/\./.test(a + b) && a.length < 12 && b.length < 12 && !/^0\d/.test(a) && !/^0\d/.test(b) && Number(a) === Number(b));

function numbersIn(text) {
  return [...text.matchAll(NUMBER)].map((m) => {
    const before = text.slice(Math.max(0, m.index - 60), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
    // "$500 CAD" is Canadian. An unknown sign is still a currency.
    const money = currencyOf(after.match(TRAILING)?.[1]) ?? currencyOf(before.match(LEADING)?.[1]) ?? before.match(/(\p{Sc})\s*$/u)?.[1] ?? null;
    const next = after.match(/^\s*([\p{L}]+)/u)?.[1].toLowerCase();
    const near = (before.split(/[.!?;,]\s|\n/).at(-1).toLowerCase().match(/[\p{L}_]+/gu) ?? []).slice(-2);
    return {
      // 1,50 is 1.50 to some and nothing to others: unreadable, so it equals no number.
      value: GROUPED.test(m[0]) && !(/^\d{1,3}\.\d{3}$/.test(m[0]) && money) ? Number(m[0].replaceAll(',', '')) : Number.NaN, digits: m[0], next, at: m.index, near,
      currency: money, unit: UNIT.test(after), from: isFrom(text, m.index),
    };
  });
}

const HOLE = '\ufffc';
function trimmed(word) {
  let [i, j] = [0, word.length];
  while (i < j && '("\'<[{'.includes(word[i])) i++;
  while (j > i && ')"\'>]},;:!?.'.includes(word[j - 1])) j--;
  return word.slice(i, j);
}

/** Reads a request once, for any number of questions about it. */
export function readRequest(prompt) {
  const raw = String(prompt ?? '');
  const { own, rest, unclear } = raw.length > LIMIT ? { own: '', rest: '' } : splitRequest(raw);
  const spans = quotedSpans(own);
  const quotes = spans.map(({ at, text }) => ({ text: text.trim(), at, from: isFrom(own, at) }));
  // Quoted spans become one placeholder of equal length, so offsets hold.
  const bare = withoutQuotes(own, spans, (length) => HOLE.repeat(length));
  const words = [...bare.matchAll(/\S+/g)].map((m) => ({ raw: m[0], text: trimmed(m[0]), at: m.index, opens: /(?:^|\n)[ \t]*$/.test(bare.slice(Math.max(0, m.index - 20), m.index)) }));
  const clauses = [];
  let from = 0;
  for (const m of [...bare.matchAll(/([.!?])\s+|[;:,]\s+|\n+|\s(?:and|then)\s+/gi), { index: bare.length, 0: '' }]) {
    const text = bare.slice(from, m.index);
    const lead = text.length - text.trimStart().replace(FILLER, '').length;
    const said = text.slice(lead);
    // "Transfer of 500 looks wrong" speaks of a transfer; it does not ask for one.
    const head = /^[\p{L}_-]+\s+of\b/u.test(said) ? null : said.match(/^[\p{L}\p{N}_-]+(?=$|[\s.!?;:,])(?!\.\S)/u)?.[0].toLowerCase() ?? null;
    clauses.push({ head, at: from + lead, end: m.index, closes: Boolean(m[1]) || /\n/.test(m[0]) });
    from = m.index + m[0].length;
  }
  const heads = clauses.map((c) => c.head).filter(Boolean);
  const plain = (s) => withoutQuotes(s, quotedSpans(s), () => ' ').replace(REMINDER, ' ').replace(HARMLESS, ' ');
  const limits = `${plain(own)}\n${plain(rest)}`;
  const reserved = unclear ? 'it is not clear where the pasted text in the request ends' : NEGATION.test(limits) ? 'the request rules something out, and this check cannot tell what'
    : CONDITION.test(limits) ? 'the request sets a condition, and this check cannot tell whether it is met' : null;
  return { empty: !own.trim(), bare, words, quotes, heads, clauses, reserved, numbers: numbersIn(bare), scaled: SCALES.test(bare) };
}

/**
 * The request with its dictated message quoted, or null. "Text Bob: start
 * without me" ends in one sentence of dictation, whose "without" is the
 * message's and not a limit on sending it.
 */
export function quoteDictation(prompt) {
  const { own, rest, unclear } = splitRequest(prompt);
  if (rest.trim() || unclear) return null;
  const m = own.match(/^([\s\S]*(?:\b(?:body|message|text|saying):|(?:^|\n)[ \t]*(?:text|sms|message|email|mail|dm)[ \t]+[^\s:]+:)[ \t]+)([^\n]+?)\s*$/i);
  if (!m || /\b(?:send|sent|text|email|mail|forward|post)\b|[()]/i.test(m[2]) || /["\u201c\u201d`]|[.!?;]\s+\S/.test(m[2])) return null;
  return { text: m[2], request: readRequest(`${m[1]}"${m[2]}"`) };
}

const loose = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();

// "ACME" is not all of "ACME Corp Ltd": two capitalised words side by side are
// one name, unless the first only opens a clause or either is a currency.
function splitsName(words, i, end) {
  const named = (w) => w && /^\p{Lu}/u.test(w.text) && !currencyOf(w.text);
  const joined = (a, b) => named(a) && named(b) && a.raw === a.text && b.raw.startsWith(b.text);
  const partOf = /^(?:of|the|&)$/i.test(words[i - 1]?.text ?? '') && named(words[i - 2]) && i > 2 && named(words[i]);
  const initial = /^\p{Lu}\.$/u.test(words[i - 1]?.raw ?? '') && named(words[i]);
  const opens = i < 2 || words[i - 1].opens || /[.!?;:,]$/.test(words[i - 2].raw) || /^(?:and|then|please)$/i.test(words[i - 2].text);
  return partOf || initial || joined(words[end - 1], words[end]) || (!opens && joined(words[i - 1], words[i]));
}

// "Delete /srv/old data" may name a folder with a space in it.
const GOES_ON = /^(?:but|and|or|to|for|on|in|at|with|from|into|onto|as|by|via|using|please|pls|now|then|today|tomorrow|so|which|that|is|it|status|content|text|saying|containing|over|through)$/i;
const cutsPath = (value, word, next) => next && /^[A-Z]{2}\d{2}/.test(value) && /^[A-Z\d]{2,4}$/.test(next.text) ? true : next && /^[~/.]/.test(value) && !/\.\w+$/.test(value) && word.raw === word.text && /^[\p{L}\p{N}]/u.test(next.raw) && !GOES_ON.test(next.text);

/** Where the request gives this text, as offsets; an empty list when it does not. */
export function placesOf(request, value, { arg, anyCase = false, command = false, side = null }) {
  const same = anyCase ? (a, b) => loose(a) === loose(b) : (a, b) => a === b;
  const wanted = value.trim();
  if (!wanted || wanted.includes(HOLE)) return [];
  // "from A to B": A is the source and nothing else, B never is. "Move A to B"
  // says the same without "from".
  const after = (at, text) => /(?:^|\s)(?:to|into|onto|as)\s+["'`]?$/i.test(text.slice(Math.max(0, at - 20), at));
  const rightWay = (from, at) => !side || (side.moves ? after(at, request.bare) === side.target && (!from || side.source) : from === side.source);
  const RUN = /(?:^|[\s:])(?:run|execute|exec|launch|invoke|command|command is|cmd|sql|\w+_exec)\s*:?\s*$|\b(?:run|execute|command|cmd|script|sql|query|shell|this)\b[^.!?\n]*:\s*$/i;
  const told = (at) => RUN.test(request.bare.slice(Math.max(0, at - 80), at));
  const places = request.quotes.filter((q) => same(q.text, wanted) && rightWay(q.from, q.at) && (!command || told(q.at))).map((q) => q.at);
  if (command) {
    // A command counts whole: everything after "run", "command" or a colon.
    for (let i = request.bare.indexOf(wanted); i >= 0; i = request.bare.indexOf(wanted, i + 1)) {
      if (told(i) && /^(?:\s+(?:for me|please|pls|now|thanks|thank you))*\s*[.!]?[ \t]*(?:$|\n(?![ \t]|-))/i.test(request.bare.slice(i + wanted.length)) && !/[\\|&]$/.test(wanted)) places.push(i);
    }
    return places;
  }
  // A bullet or a lone slash is punctuation, not a value.
  if (places.length || !/[\p{L}\p{N}]/u.test(wanted)) return places;
  const parts = wanted.split(/\s+/);
  const { words } = request;
  for (let i = 0; i + parts.length <= words.length; i++) {
    const first = words[i];
    // field=notes gives `notes` for the argument `field`.
    const given = first.raw.toLowerCase().startsWith(`${arg.toLowerCase()}=`) ? first.raw.slice(arg.length + 1) : null;
    const fits = parts.every((part, k) => {
      const word = k === 0 && given !== null ? given : words[i + k].raw;
      if (same(word, part)) return true;
      const inner = parts.length > 1 && k > 0 && k < parts.length - 1;
      return !inner && same(trimmed(word), trimmed(part)) && trimmed(part) !== '' && (anyCase || trimmed(part) === part);
    });
    if (fits && (anyCase || !splitsName(words, i, i + parts.length)) && !cutsPath(wanted, words[i + parts.length - 1], words[i + parts.length]) && rightWay(isFrom(request.bare, first.at), first.at)) places.push(...parts.map((_, k) => words[i + k].at));
  }
  return places;
}

/** Whether an argument with these name words is a sum of money. */
export const isAmount = (names, pays) => names.some((w) => AMOUNTS.has(w)) || (pays && !names.some((w) => IDENTIFIERS.has(w)));
const argCurrency = (names) => names.map((w) => (w.length === 3 ? currencyOf(w) : null)).find(Boolean) ?? null;

/** The numbers that may be sums: marked as money, or standing in a clause that pays without being anything else. */
export const payable = (request, spans) => request.numbers.filter((m) => m.currency
  || (!m.unit && !IDENTIFIERS.has(m.near.at(-1)) && !LABELS.has(m.near.at(-1)) && spans.some(([a, b]) => m.at >= a && m.at < b)
    && (!m.next || /^(?:to|for|from|into|as|now|today|and|please|thanks|by|on|over|via|with|out|using|toward|towards|less|deposit)$/.test(m.next))));

/**
 * Whether the request gives this number for an argument with these name words.
 * A name in the request ("port 8080") settles it. An amount must be money, or
 * follow a word like "pay"; anything else must be the only number there is.
 */
export function givesNumber(request, names, number, { pays = false, side = null, spans = [] } = {}) {
  const all = request.numbers;
  if (isAmount(names, pays)) {
    // "10% of $500" and "2 million" are not the number written.
    if (request.scaled) return [];
    const pool = payable(request, spans);
    // Every sum in the request must agree, or it is unclear which is meant.
    if (!pool.length || !pool.every((m) => m.value === number.value)) return [];
    const currency = number.currency ?? argCurrency(names);
    if (currency && !pool.every((m) => m.currency === currency)) return [];
    const own = pool.filter((m) => spans.some(([a, b]) => m.at >= a && m.at < b));
    return (own.length ? own : pool).map((m) => m.at);
  }
  const wanted = number.digits;
  const quoted = request.quotes.filter((q) => sameDigits(q.text, wanted) && (!side || q.from === side.source)).map((q) => q.at);
  if (quoted.length) return quoted;
  const one = (list) => (list.length > 0 && list.every((m) => sameDigits(m.digits, wanted)) ? list : []);
  const free = all.filter((m) => !m.currency && (!side || m.from === side.source)
    // "30 days" is no number of months.
    && !(m.unit && names.some((w) => TIME_UNITS.includes(w.replace(/s$/, '')) && w.replace(/s$/, '') !== m.next?.replace(/s$/, ''))));
  const generic = names.some((w) => ['id', 'number', 'nr', 'no', 'key', 'index'].includes(w));
  const named = free.filter((m) => m.near.some((w) => names.includes(w)));
  if (named.length) return one(named).map((m) => m.at);
  return one(all.filter((m) => !m.currency)).filter((m) => free.includes(m) && (generic || !LABELS.has(m.near.at(-1)))).map((m) => m.at);
}

/** Whether the request's money is all in this currency, however it is written. */
export const givesMoney = (request) => request.numbers.some((m) => m.currency);
export function givesCurrency(request, value) {
  const wanted = typeof value === 'string' ? currencyOf(value.trim()) : null;
  const said = request.numbers.filter((m) => m.currency);
  return Boolean(wanted) && said.length > 0 && said.every((m) => m.currency === wanted);
}
