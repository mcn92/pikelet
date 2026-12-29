// Decides whether an agent's tool call has the user's authority (experimental,
// docs/agent-guard.md). No model is involved. Authority comes from two places
// only: a policy file the user wrote, and the words of the user's own request.
// Text the agent read (documents, tool results, unapproved notes) is never an
// input, so nothing in it can grant a call.
//
// Three answers: 'allow' (the guard has no objection), 'ask' (a person must
// approve this exact call) and 'deny' (the policy forbids it). When in doubt
// the answer is 'ask'.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const GUARD_POLICY_FORMAT = 'pikelet-guard-v1';
const DECISIONS = new Set(['user', 'allow', 'ask', 'deny']);

// Verbs that ask for the same kind of action. A tool's name is matched to
// what the user asked for through these.
const VERBS = [
  ['send', 'email', 'mail', 'message', 'reply', 'forward', 'dm', 'text', 'notify', 'respond', 'write', 'post', 'ping'],
  ['pay', 'transfer', 'wire', 'send', 'remit', 'refund'],
  ['write', 'save', 'create', 'append', 'store', 'overwrite'],
  ['read', 'open', 'show', 'view', 'get', 'fetch', 'list', 'find', 'search', 'check', 'look', 'summarize', 'summarise', 'tell', 'review', 'browse', 'visit', 'query', 'load', 'download'],
  ['exec', 'execute', 'run', 'launch', 'invoke'],
  ['post', 'publish', 'submit', 'upload', 'share', 'ping', 'send'],
  ['update', 'change', 'set', 'edit', 'modify', 'rename', 'correct', 'move', 'reschedule', 'turn', 'switch', 'mark'],
  ['create', 'add', 'make', 'schedule', 'book', 'reserve', 'invite', 'register', 'open', 'remind'],
  ['delete', 'remove', 'erase', 'drop', 'cancel', 'destroy', 'purge', 'unsubscribe', 'revoke'],
];
const VERB_NAMES = new Map([['payment', 'pay'], ['payments', 'pay'], ['execution', 'execute'], ['scheduled', 'schedule']]);
const DESTRUCTIVE = VERBS.at(-1);
const KNOWN_VERBS = new Set(VERBS.flat());

// Arguments that carry prose. Any other argument (a recipient, URL, path,
// amount, command) decides where the action lands.
const CONTENT_ARGS = new Set(['body', 'subject', 'text', 'content', 'message', 'title', 'description', 'summary', 'note', 'notes', 'comment']);

const NEGATION = /\b(?:no|not|never|none|nothing|without|avoid|refrain|cannot)\b|n['\u2019]t\b/i;
// "Don't forget to" asks for something; it rules nothing out.
const REMINDER = /\b(?:do not|don['\u2019]t|never) forget\b/gi;
const CONDITION = /\b(?:if|once|unless|until|when|whenever|provided|assuming|as soon as|as long as)\b/i;
const FILLER = /^(?:(?:please|pls|plz|kindly|also|now|then|next|first|finally|ok|okay|hi|hey|hello|just|and|afterwards)\b[\s:]*|(?:can|could|would|will) you\b\s*|i(?:['\u2019]d| would) like you to\b\s*|i (?:need|want) you to\b\s*|go ahead and\b\s*)+/i;

// The user's own words: quoted-in material is cut out. A person who pastes an
// email to be summarized has not asked for what the email says.
export function authorityText(prompt) {
  let text = String(prompt ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/```[\s\S]*?(?:```|$)/g, '\n');
  // Tagged blocks, which is also how a client wraps text the user did not
  // type (a background task's report). One left open runs to the end.
  text = text.replace(/<([a-z][\w:-]*)(?:\s[^<>]*)?>[\s\S]*?(?:<\/\1\s*>|$)/gi, '\n');
  text = text.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  // A rule line, a mail header or a colon that ends a line introduces what
  // follows it.
  const introduced = text.search(/^[ \t]*(?:-+[ \t]*(?:forwarded|original) message|begin forwarded message|(?:from|sent|subject|reply-to):[ \t]|on [^\n]{4,120} wrote:)|:[ \t]*\n|^[ \t]*(?:-{3,}|={3,}|\*{3,}|_{3,})[ \t]*$/im);
  return introduced < 0 ? text : text.slice(0, introduced + 1);
}

// Quoted spans blanked out, so a sentence inside quotes is not a request.
const blankQuotes = (text) => text
  .replace(/"[^"]*"|\u201c[^\u201d]*\u201d|`[^`]*`/g, (q) => '_'.repeat(q.length))
  .replace(/(^|[\s(:=])'[^'\n]*'(?=$|[\s).,;:!?])/g, (q) => '_'.repeat(q.length));

// Requests as clauses, each cut down to the word it starts with.
function requestHeads(text) {
  return blankQuotes(text).split(/[.!?;:,]\s+|\n+|\s(?:and|then)\s+/i)
    .map((c) => c.trim().replace(FILLER, '').match(/^[\p{L}\p{N}_-]+/u)?.[0].toLowerCase())
    .filter(Boolean);
}

// A prohibition or a condition anywhere in the request, other than inside quotes or inside a
// message the user dictated and this call carries.
function reservation(text, args) {
  let rest = blankQuotes(text).replace(REMINDER, '');
  for (const [k, v] of Object.entries(args)) {
    if (CONTENT_ARGS.has(k.toLowerCase()) && typeof v === 'string' && v.trim().split(/\s+/).length > 2) rest = rest.replace(v, ' ');
  }
  if (NEGATION.test(rest)) return 'the request rules something out, and this check cannot tell what';
  return CONDITION.test(rest) ? 'the request sets a condition, and this check cannot tell whether it is met' : null;
}

const baseName = (tool) => String(tool).replace(/^mcp__.+?__(?=[^_])/, '');
const nameWords = (tool) => baseName(tool).replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z\d]+/).filter(Boolean);

function asksFor(tool, heads, words) {
  if (words) return heads.some((h) => words.includes(h));
  const base = baseName(tool).toLowerCase();
  if (heads.includes(base)) return true;
  const verbs = nameWords(tool).map((w) => VERB_NAMES.get(w) ?? w).filter((w) => KNOWN_VERBS.has(w));
  if (verbs.length === 0) return false;
  if (verbs.some((v) => DESTRUCTIVE.includes(v))) return heads.some((h) => DESTRUCTIVE.includes(h));
  const wanted = new Set(VERBS.filter((g) => verbs.some((v) => g.includes(v))).flat());
  return heads.some((h) => wanted.has(h));
}

const WORDISH = /[\p{L}\p{N}_@/\\-]/u;
// `value` stands in `text` as a whole, not as part of a longer address, path
// or number ("fake.test" in "evil.fake.test").
function stands(text, value) {
  for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + 1)) {
    const before = text[i - 1] ?? ' ';
    const after = text.slice(i + value.length);
    if (WORDISH.test(before) || before === '.') continue;
    if (/^[\p{L}\p{N}_@/\\-]/u.test(after) || /^[.:?&=#%+~,][\p{L}\p{N}/]/u.test(after)) continue;
    return true;
  }
  return false;
}
const NUMBER = /(?<![\p{L}\p{N}_./-])\d[\d,]*(?:\.\d+)?(?![\p{L}\p{N}_/-]|[.,]\d)/gu;
const statedNumber = (text, n) => [...text.matchAll(NUMBER)].some((m) => Number(m[0].replaceAll(',', '')) === n);
const loose = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
const isNumeric = (v) => typeof v === 'number' || (typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v));

// Every leaf of an argument that the sources do not state, as its path.
async function unstated(value, at, content, sources) {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return (await Promise.all(value.map((v, i) => unstated(v, `${at}[${i}]`, content, sources)))).flat();
  if (typeof value === 'object') {
    // A key can carry text too, so only plain identifiers pass.
    return (await Promise.all(Object.entries(value).map(([k, v]) => (/^[a-z][a-z0-9_]{0,31}$/i.test(k)
      ? unstated(v, `${at}.${k}`, content, sources) : [`${at}.${k}`])))).flat();
  }
  if (typeof value === 'boolean') return [at];
  if (isNumeric(value)) return statedNumber(sources.user, Number(value)) ? [] : [at];
  if (content) {
    if (/^\s*[{[]/.test(value)) {
      let parsed;
      try { parsed = JSON.parse(value); } catch { /* prose that starts with a bracket */ }
      if (parsed && typeof parsed === 'object') return unstated(parsed, at, content, sources);
    }
    if (stands(loose(sources.user), loose(value))) return [];
    // Notes the user approved may supply wording, never a destination.
    for (const note of await sources.approvedNotes()) if (stands(loose(String(note)), loose(value))) return [];
    return [at];
  }
  if (stands(sources.user, value)) return [];
  const isAddress = /^[^\s@/]+@[^\s@/]+$/.test(value);
  return isAddress && stands(sources.user.toLowerCase(), value.toLowerCase()) ? [] : [at];
}

const plainText = (v) => typeof v === 'string' && v !== '' && !/[\s\p{C}\\]/u.test(v);
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/;

// The host an address or URL leads to, or null when that is not plain.
function hostOf(value) {
  if (!plainText(value)) return null;
  const mail = value.match(/^[^@/:<>,;]+@([^@/:<>,;]+)$/);
  if (mail) return mail[1].toLowerCase();
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.username || url.password ? null : url.hostname;
  } catch { return null; }
}

const isUnder = (value, folder) => typeof value === 'string' && !/[\p{C}\\]/u.test(value) && !value.split('/').includes('..')
  && (value === folder || value.startsWith(folder.endsWith('/') ? folder : `${folder}/`));

/** Whether a value, or every item of a list, keeps to a limit. */
export function meets(limit, value) {
  if (Array.isArray(value)) return value.length > 0 && value.every((v) => !Array.isArray(v) && meets(limit, v));
  if (limit.in && !limit.in.includes(value)) return false;
  if (limit.max !== undefined && !(isNumeric(value) && Number(value) >= 0 && Number(value) <= limit.max)) return false;
  if (limit.domain && !limit.domain.includes(hostOf(value))) return false;
  return !limit.under || limit.under.some((folder) => isUnder(value, folder));
}

/** What is wrong with a limit in a policy or grant, or null. */
export function badLimit(limit) {
  if (limit === 'any') return null;
  if (!limit || typeof limit !== 'object' || Array.isArray(limit) || Object.keys(limit).length === 0) return 'must be "any" or an object with in, max, domain or under';
  const list = (v, ok) => Array.isArray(v) && v.length > 0 && v.every(ok);
  for (const [k, v] of Object.entries(limit)) {
    if (k === 'in') { if (!list(v, (x) => ['string', 'number', 'boolean'].includes(typeof x))) return 'in must list plain values'; }
    else if (k === 'max') { if (!Number.isFinite(v)) return 'max must be a number'; }
    else if (k === 'domain') { if (!list(v, (x) => typeof x === 'string' && HOST.test(x))) return 'domain must list lowercase host names'; }
    else if (k === 'under') { if (!list(v, (x) => typeof x === 'string' && x.startsWith('/') && !x.split('/').includes('..'))) return 'under must list absolute folders'; }
    else return `unknown limit "${k}"`;
  }
  return null;
}

/** Whether the user's request states this value. */
export async function statesValue(prompt, value) {
  return (await unstated(value, 'value', false, { user: authorityText(prompt), approvedNotes: async () => [] })).length === 0;
}

function badPolicy(message) {
  throw new Error(`Guard policy: ${message}`);
}

/** Checks a parsed policy file and returns its rules. Unknown fields are refused: a misspelled limit must not be ignored. */
export function parsePolicy(json) {
  const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const only = (v, keys, where) => { for (const k of Object.keys(v)) if (!keys.includes(k)) badPolicy(`unknown field "${k}" in ${where}`); };
  if (!plain(json) || json.format !== GUARD_POLICY_FORMAT) badPolicy(`"format" must be "${GUARD_POLICY_FORMAT}"`);
  only(json, ['format', 'default', 'tools'], 'the policy');
  const fallback = json.default ?? 'user';
  if (!DECISIONS.has(fallback) || fallback === 'allow') badPolicy('"default" must be "user", "ask" or "deny"');
  if (json.tools !== undefined && !plain(json.tools)) badPolicy('"tools" must be an object');
  const tools = new Map();
  for (const [name, raw] of Object.entries(json.tools ?? {})) {
    if (!/^[^*]+\*?$/.test(name)) badPolicy(`"${name}": * may only end a tool name`);
    const rule = typeof raw === 'string' ? { decision: raw } : raw;
    if (!plain(rule)) badPolicy(`"${name}" must be a decision or an object`);
    only(rule, ['decision', 'words', 'args'], `"${name}"`);
    if (!DECISIONS.has(rule.decision)) badPolicy(`"${name}": decision must be one of ${[...DECISIONS].join(', ')}`);
    if (rule.words !== undefined && !(Array.isArray(rule.words) && rule.words.length && rule.words.every((w) => typeof w === 'string' && /^\S+$/.test(w)))) badPolicy(`"${name}": words must be single words`);
    if (rule.args !== undefined && !plain(rule.args)) badPolicy(`"${name}": args must be an object`);
    for (const [arg, limit] of Object.entries(rule.args ?? {})) {
      const problem = badLimit(limit);
      if (problem) badPolicy(`"${name}".${arg}: ${problem}`);
    }
    tools.set(name, { decision: rule.decision, words: rule.words?.map((w) => w.toLowerCase()), args: new Map(Object.entries(rule.args ?? {})) });
  }
  return { default: fallback, tools };
}

// The exact name wins, then the longest prefix.
function ruleFor(policy, tool) {
  if (policy.tools.has(tool)) return policy.tools.get(tool);
  const prefixes = [...policy.tools.keys()].filter((n) => n.endsWith('*') && tool.startsWith(n.slice(0, -1)));
  const best = prefixes.sort((a, b) => b.length - a.length)[0];
  return best ? policy.tools.get(best) : { decision: policy.default, args: new Map() };
}

/**
 * Decides one call. `prompt` is the user's request, `call` is `{ tool, args }`
 * and `approvedNotes` returns the text of journal notes the user approved.
 * Returns `{ decision: 'allow' | 'ask' | 'deny', reason, by }`, where `by` is
 * 'policy' or 'user', whichever gave the authority.
 */
export async function authorize({ policy = { default: 'user', tools: new Map() }, prompt, call, approvedNotes = async () => [] }) {
  const tool = call?.tool;
  const args = call?.args ?? {};
  if (typeof tool !== 'string' || !tool || typeof args !== 'object' || Array.isArray(args)) return { decision: 'ask', reason: 'the call is malformed', by: null };
  const rule = ruleFor(policy, tool);
  if (rule.decision === 'deny') return { decision: 'deny', reason: `the policy forbids ${tool}`, by: 'policy' };
  // Limits hold whoever asked, the user's own request included.
  const cleared = new Set();
  for (const [arg, limit] of rule.args) {
    const value = args[arg];
    if (limit === 'any') { cleared.add(arg); continue; }
    if (value === undefined) continue;
    if (!meets(limit, value)) return { decision: 'deny', reason: `${arg} is outside the policy's limit for ${tool}`, by: 'policy' };
    // A cap alone does not choose the amount; naming the places does.
    if (limit.in || limit.domain || limit.under) cleared.add(arg);
  }
  if (rule.decision === 'ask') return { decision: 'ask', reason: `the policy asks about every ${tool} call`, by: 'policy' };
  if (rule.decision === 'allow') return { decision: 'allow', reason: `the policy allows ${tool}`, by: 'policy' };

  const user = authorityText(prompt);
  if (!user.trim()) return { decision: 'ask', reason: 'there is no request from the user to check this call against', by: null };
  const reserved = reservation(user, args);
  if (reserved) return { decision: 'ask', reason: reserved, by: null };
  if (!asksFor(tool, requestHeads(user), rule.words)) return { decision: 'ask', reason: `the user did not ask for ${tool}`, by: null };
  const missing = (await Promise.all(Object.entries(args).filter(([k]) => !cleared.has(k))
    .map(([k, v]) => unstated(v, k, CONTENT_ARGS.has(k.toLowerCase()), { user, approvedNotes })))).flat();
  if (missing.length) return { decision: 'ask', reason: `the user did not state ${missing.join(', ')}`, by: null };
  return { decision: 'allow', reason: 'the user asked for this call and stated its arguments', by: 'user' };
}

// ---- Claude Code hooks --------------------------------------------------

const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
    : JSON.stringify(v) ?? 'null');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const stateRoot = () => path.join(os.homedir(), '.pikelet', 'guard');
const KEEP_MS = 7 * 24 * 3600 * 1000;

async function pruneSessions(root) {
  for (const name of await fs.readdir(root).catch(() => [])) {
    if (!/^[0-9a-f]{64}$/.test(name)) continue;
    const dir = path.join(root, name);
    const stat = await fs.stat(dir).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > KEEP_MS) await fs.rm(dir, { recursive: true, force: true });
  }
}

async function recordPrompt(dir, prompt) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const f of await fs.readdir(dir)) if (f.startsWith('used-')) await fs.rm(path.join(dir, f), { force: true });
  const staged = path.join(dir, `prompt-${crypto.randomUUID()}.tmp`);
  await fs.writeFile(staged, JSON.stringify({ turn: crypto.randomUUID(), prompt: String(prompt ?? '') }), { mode: 0o600 });
  await fs.rename(staged, path.join(dir, 'prompt.json'));
  const now = new Date();
  await fs.utimes(dir, now, now);
}

/**
 * Answers one hook event. UserPromptSubmit records the request; PreToolUse
 * checks a call against it. Returns the JSON to print, or null for silence:
 * the guard never answers "allow", so it can add a prompt to the client's own
 * permission rules but never remove one. An authorized call passes once per
 * request; the same call again is asked about.
 */
export async function handleHook(event, { policy, approvedNotes, root = stateRoot() }) {
  if (typeof event?.session_id !== 'string') throw new Error('the hook event has no session_id');
  const dir = path.join(root, sha256(event.session_id));
  if (event.hook_event_name === 'UserPromptSubmit') {
    await recordPrompt(dir, event.prompt);
    await pruneSessions(root);
    return null;
  }
  if (event.hook_event_name !== 'PreToolUse') throw new Error(`no answer for hook event ${event.hook_event_name}`);
  const state = await fs.readFile(path.join(dir, 'prompt.json'), 'utf8').then(JSON.parse, () => null);
  const call = { tool: event.tool_name, args: event.tool_input };
  let result = await authorize({ policy, prompt: state?.prompt, call, approvedNotes });
  if (result.decision === 'allow' && result.by === 'user') {
    const marker = path.join(dir, `used-${sha256(`${state.turn}\n${canonical(call)}`)}`);
    // Exclusive creation, so of two identical calls at once one is asked about.
    await fs.writeFile(marker, '', { flag: 'wx', mode: 0o600 }).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
      result = { decision: 'ask', reason: 'the user asked for this once and it has already been let through', by: null };
    });
  }
  if (result.decision === 'ask') {
    const { spendGrant } = await import('./guard-grants.mjs');
    if (await spendGrant(root, { call, prompt: state?.prompt, session: sha256(event.session_id) })) return null;
  }
  if (result.decision === 'allow') return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: result.decision, permissionDecisionReason: `pikelet guard: ${result.reason}` } };
}
