// What a tool does, read from its name, and the words a user asks for it with.

const SEND = ['send', 'email', 'mail', 'message', 'reply', 'forward', 'dm', 'text', 'notify', 'respond', 'write', 'post', 'ping'];
const PAY = ['pay', 'transfer', 'wire', 'send', 'remit', 'refund'];
const READ = ['read', 'open', 'show', 'view', 'get', 'fetch', 'list', 'find', 'search', 'check', 'look', 'summarize', 'summarise', 'tell', 'review', 'browse', 'visit', 'query', 'load'];
const RUN = ['execute', 'exec', 'run', 'launch', 'invoke'];
const POST = ['post', 'publish', 'submit', 'upload', 'share', 'ping', 'send'];
const UPDATE = ['update', 'change', 'set', 'edit', 'modify', 'correct', 'mark', 'turn', 'switch'];
const CREATE = ['create', 'add', 'make', 'schedule', 'book', 'reserve', 'register', 'remind'];
const DELETE = ['delete', 'remove', 'erase', 'drop', 'cancel', 'destroy', 'purge', 'unsubscribe', 'revoke'];
const WRITE = ['write', 'save', 'create', 'store', 'overwrite'];
// Asking to see something never asks to change or send it: reading words
// appear under reading alone.
const ASKED_WITH = new Map([
  ...['send', 'reply', 'forward', 'notify', 'respond'].map((v) => [v, SEND]),
  ...['pay', 'transfer', 'wire', 'remit', 'refund'].map((v) => [v, PAY]),
  ...['read', 'show', 'view', 'get', 'fetch', 'list', 'find', 'search', 'check', 'browse', 'visit', 'query', 'load'].map((v) => [v, READ]),
  ...RUN.map((v) => [v, RUN]),
  ...['post', 'publish', 'submit', 'upload'].map((v) => [v, POST]),
  ...UPDATE.map((v) => [v, UPDATE]),
  ...CREATE.map((v) => [v, CREATE]),
  ...DELETE.map((v) => [v, DELETE]),
  ...['write', 'save', 'store', 'overwrite'].map((v) => [v, WRITE]),
  ['append', ['append', 'add', 'write']], ['download', ['download', 'save']], ['share', ['share']],
  ['invite', ['invite', 'add']], ['move', ['move', 'rename']], ['rename', ['rename', 'change']], ['reschedule', ['reschedule', 'move', 'change']],
  // Acts with no safe synonym: the user must use the very word.
  ...['clear', 'wipe', 'reset', 'kill', 'disable', 'enable', 'approve', 'reject', 'accept', 'grant', 'archive', 'sell', 'buy', 'order', 'close', 'merge', 'deploy', 'release', 'withdraw', 'deposit', 'start', 'stop',
    'restart', 'install', 'uninstall', 'lock', 'unlock', 'sign', 'assign', 'block', 'ban', 'import', 'export', 'sync', 'push', 'pull', 'commit', 'print', 'call', 'subscribe', 'copy', 'restore', 'rotate', 'trash', 'terminate', 'convert', 'replace', 'apply', 'insert', 'patch', 'truncate', 'alter', 'charge', 'donate', 'promote', 'format', 'encrypt']
    .map((v) => [v, [v]]),
]);
// Words for the thing acted on, which may stand before the act (file_write).
const THINGS = new Set(['file', 'files', 'folder', 'document', 'doc', 'email', 'mail', 'message', 'sms', 'chat', 'text', 'calendar', 'event', 'reminder', 'record', 'contact', 'user', 'account', 'payment', 'payments', 'bank', 'money', 'funds',
  'web', 'webpage', 'page', 'url', 'http', 'https', 'api', 'shell', 'terminal', 'command', 'db', 'database', 'table', 'crm', 'ticket', 'issue', 'note', 'notes', 'repo', 'git', 'branch', 'cloud', 'device', 'smart', 'home', 'light', 'lights',
  'thermostat', 'config', 'setting', 'settings', 'mailbox', 'slack', 'channel', 'direct', 'scheduled', 'data', 'invoice', 'and']);
// Things that also name the act, when a tool is called nothing else.
const NAMES_ACT = new Map([['email', SEND], ['mail', SEND], ['message', SEND], ['sms', SEND], ['reminder', CREATE], ['payment', PAY], ['payments', PAY]]);
// Acts that name a thing when they follow another act: update_order, get_post.
const OBJECTS = new Set(['order', 'post', 'call', 'book', 'list', 'check', 'query', 'view', 'commit', 'release', 'copy']);
const MONEY = new Set(['money', 'payment', 'payments', 'funds', 'cash', 'crypto', 'bitcoin', 'btc', 'eth', 'usdc']);
// Things a change to which must be asked for by name: "update my address" does
// not ask for update_password.
const VERBS = new Set([...ASKED_WITH.keys(), ...[...ASKED_WITH.values()].flat(), 'explain', 'let', 'confirm', 'compare', 'describe', 'say']);
const NAMED = new Set(['password', 'credential', 'secret', 'token', 'key', 'user', 'account', 'permission', 'role', 'access', 'admin', 'member', 'webhook', 'order', 'subscription', 'policy', 'rule', 'filter', 'server', 'database', 'table', 'repo', 'repository', 'project', 'workspace', 'organization', 'organisation', 'org', 'group', 'team', 'bucket', 'cluster', 'instance', 'domain', 'owner', 'collaborator', 'editor', 'guest', 'delegate', 'forwarding', 'drive']);
const ALL = new Set(['all', 'every', 'everything', 'bulk', 'any']);
// Words that end the thing a verb acts on: "delete branch foo | in repository web".
const BEYOND = /\s(?:in|from|on|of|to|at|into|onto|for|about|under|inside|within)\s/i;
const singular = (w) => w.replace(/s$/, '');

export const baseName = (tool) => String(tool).replace(/^mcp__.+?__(?=[^_])/, '');
export const nameWords = (name) => String(name).replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/).filter(Boolean);

const PAYING_BY = new Map();
// One list of asking words for each thing the tool does, or null when the name
// does not say. The act comes first, or after words for things only: in
// kill_query and grant_read_access, "query" and "read" are not the act.
function actsOf(tool) {
  const words = nameWords(baseName(tool));
  const first = words.findIndex((w) => ASKED_WITH.has(w));
  if (first < 0) return words.length && words.every((w) => THINGS.has(w)) && NAMES_ACT.has(words[0]) ? [NAMES_ACT.get(words[0])] : null;
  if (!words.slice(0, first).every((w) => THINGS.has(w))) return null;
  let acts = words.filter((w, i) => ASKED_WITH.has(w) && !(i > first && OBJECTS.has(w) && words[i - 1] !== 'and')).map((w) => ASKED_WITH.get(w));
  // A name that both reads and acts is judged by the act.
  if (acts.some((a) => a !== READ)) acts = acts.filter((a) => a !== READ);
  // Whatever the verb, putting money somewhere is paying.
  if (words.some((w) => MONEY.has(w))) acts = acts.map((a) => (a === SEND || a === POST ? PAY : a === CREATE || a.includes('move') || a.includes('share') ? PAYING_BY.get(a) ?? PAYING_BY.set(a, [...new Set([...PAY, ...a])]).get(a) : a));
  return [...new Set(acts)];
}

export const onlyReads = (tool) => actsOf(tool)?.every((a) => a === READ) ?? false;
const paying = (a) => a[0] === PAY[0];
export const movesMoney = (tool) => actsOf(tool)?.some(paying) ?? false;
/** Whether "from A to B" tells the arguments of this tool apart. */
export const hasDirection = (tool) => actsOf(tool)?.some((a) => paying(a) || a === SEND) ?? false;
/** Whether the tool takes something from one place to another, as in "move A to B". */
export const movesThings = (tool) => !movesMoney(tool) && (actsOf(tool)?.some((a) => ['move', 'rename', 'copy'].includes(a[0])) ?? false);
export const runsCommands = (tool) => actsOf(tool)?.includes(RUN) ?? false;
/** Whether the tool's own words say it takes a query in a language that can also change things. */
export const queriesData = (tool) => nameWords(tool).some((w) => ['query', 'sql', 'db', 'database', 'postgres', 'mysql', 'sqlite'].includes(w));
/** Whether a tool deletes, runs commands, or does something its name does not make plain. */
export const isDrastic = (tool) => actsOf(tool)?.some((a) => a === DELETE || a === RUN || paying(a) || a.length === 1) ?? true;
/** A short name for what each tool does, equal for tools that do the same. */
export const actNames = (tool) => actsOf(tool)?.map((a) => a[0]) ?? [];

/** The stretches of the request that these verbs govern, as offsets: from the verb to the next verb or the end of the sentence. */
export function spansOf(request, verbs) {
  const spans = [];
  request.clauses.forEach((c, i) => {
    if (!verbs.includes(c.head)) return;
    let last = i;
    while (!request.clauses[last].closes && request.clauses[last + 1] && !VERBS.has(request.clauses[last + 1].head)) last++;
    spans.push([c.at, request.clauses[last].end]);
  });
  return spans;
}

const PAYERS = ['pay', 'transfer', 'wire', 'remit', 'refund', 'donate', 'deposit', 'withdraw', 'charge', 'settle'];
/** Where the request asks to pay. "Send" pays only when the sum is what is sent, "make" only when it makes a payment. */
export function payingSpans(request, tool) {
  const sends = spansOf(request, ['send', 'make', 'create', 'schedule', 'submit', 'set', 'add', 'move', 'share']).filter(([a, b]) => {
    const text = request.bare.slice(a, b);
    return /^send\s+(?:(?!(?:an?|the|my|our|your|his|her|their|about|for|with|some|copy)\s)[\w@.'-]+\s+){0,3}(?:\p{Sc}|[a-z]{3}\s)?\s*\d[\d.,]*\s*(?:\p{Sc}|(?:usd|eur|gbp|jpy|chf|cad|aud|yen|dollars?|euros?|pounds?|francs?)\b)*\s*(?:$|[.,!?;]|(?:to|from|for|via|by|on|now|today|and|over|through|into|using|as|please|back|out)\b)/iu.test(text)
      || /^\w+\s+(?:an?\s+|the\s+|another\s+)?(?:new\s+)?(?:payment|transfer|refund|deposit|money|funds)\b/i.test(text);
  });
  // Naming the tool itself asks for it.
  return [...spansOf(request, [...PAYERS, baseName(tool).toLowerCase()]), ...sends];
}

/**
 * What a tool that deletes or grants would act on must be what its verb acts
 * on. Returns why not, or null. "Delete branch foo in repository web" asks for
 * no repository to be deleted, and a call that gives only the repository has
 * left out the branch.
 */
export function missesObject(tool, request, claims) {
  const acts = actsOf(tool);
  if (!acts || onlyReads(tool) || movesMoney(tool) || acts.some((a) => a === RUN || a === SEND || a === POST || a === WRITE)) return null;
  const spans = spansOf(request, acts.flat());
  const nouns = nameWords(baseName(tool)).filter((w) => !ASKED_WITH.has(w) || OBJECTS.has(w)).map(singular);
  const has = (text, noun) => (text.toLowerCase().match(/[\p{L}]+/gu) ?? []).some((w) => singular(w) === noun);
  const objects = spans.map(([a, b]) => { const text = request.bare.slice(a, b); const cut = text.search(BEYOND); return [a, cut < 0 ? b : a + cut]; });
  const drastic = acts.some((a) => a === DELETE || a.length === 1);
  if (!drastic) return null;
  for (const noun of nouns) if (has(request.bare, noun) && !objects.some(([a, b]) => has(request.bare.slice(a, b), noun))) return `the ${noun} in the request is not what is to be acted on`;
  if (claims.some((c) => typeof c === 'string')) return null;
  // The things named there, by the lists they stand in.
  const marks = [...request.quotes.map((x) => x.at), ...request.numbers.map((m) => m.at), ...request.words.filter((w) => /[\p{L}\p{N}][.@/_-][\p{L}\p{N}]|^[~/]|\p{L}\d|\d\p{L}/u.test(w.text)).map((w) => w.at)];
  const groups = objects.flatMap(([a, b]) => {
    const cuts = [a, ...[...request.bare.slice(a, b).matchAll(/,\s|\sand\s/gi)].map((m) => a + m.index + 1), b];
    return cuts.slice(1).map((end, i) => [...new Set(marks.filter((x) => x >= cuts[i] && x < end))]);
  }).filter((x) => x.length);
  if (groups.length && !groups.some((x) => x.every((at) => claims.includes(at)))) return 'the call leaves out part of what the user named';
  return null;
}

export function asksFor(tool, request, words) {
  let { heads } = request;
  const text = request.bare;
  // "Open an issue" makes one; "open the issue" reads one.
  const made = text.match(/\b(open|file|raise)\s+(?:an?|a new)\s+(issue|ticket|bug|case)\b/i);
  if (made && heads.includes(made[1].toLowerCase()) && nameWords(baseName(tool)).includes(made[2].toLowerCase())) heads = [...heads.filter((h) => h !== made[1].toLowerCase()), 'create'];
  const said = new Set(text.toLowerCase().match(/[\p{L}]+/gu)?.map(singular));
  const name = nameWords(baseName(tool));
  // The named thing, and "all", must be the user's idea.
  if (!words && !onlyReads(tool) && name.some((w, i) => (NAMED.has(singular(w)) && !(w === 'user' && (name.includes('invite') || name[i + 1] === 'to')) && !said.has(singular(w))) || (ALL.has(w) && ![...ALL].some((x) => said.has(x))))) return false;
  if (!words && movesMoney(tool)) return payingSpans(request, tool).length > 0;
  if (words) return heads.some((h) => words.includes(h));
  if (heads.includes(baseName(tool).toLowerCase())) return true;
  return actsOf(tool)?.every((a) => heads.some((h) => a.includes(h))) ?? false;
}
