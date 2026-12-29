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
  ['append', ['append', 'add', 'write']], ['download', ['download', 'save']], ['share', ['share', 'send']],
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
const MONEY = new Set(['money', 'payment', 'payments', 'funds']);
// Things a change to which must be asked for by name: "update my address" does
// not ask for update_password.
const NAMED = new Set(['password', 'credential', 'secret', 'token', 'key', 'user', 'account', 'permission', 'role', 'access', 'admin', 'member', 'webhook', 'order', 'subscription', 'policy', 'rule', 'filter', 'server', 'database', 'table', 'repo', 'repository']);
const ALL = new Set(['all', 'every', 'everything', 'bulk', 'any']);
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

export function asksFor(tool, { heads, bare: text }, words) {
  const said = new Set(text.toLowerCase().match(/[\p{L}]+/gu)?.map(singular));
  const name = nameWords(baseName(tool));
  // The named thing, and "all", must be the user's idea.
  if (!words && !onlyReads(tool) && name.some((w) => (NAMED.has(singular(w)) && !said.has(singular(w))) || (ALL.has(w) && ![...ALL].some((x) => said.has(x))))) return false;
  if (words) return heads.some((h) => words.includes(h));
  if (heads.includes(baseName(tool).toLowerCase())) return true;
  return actsOf(tool)?.every((a) => heads.some((h) => a.includes(h))) ?? false;
}
