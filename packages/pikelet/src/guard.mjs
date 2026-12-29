// Decides whether an agent's tool call has the user's authority (experimental,
// docs/agent-guard.md). No model is involved. Authority comes from two places
// only: a policy file the user wrote, and the words of the user's own request.
// Text the agent read (documents, tool results, journal notes) is never an
// input, so nothing in it can grant a call. That includes notes the user
// approved: approving a note to be read does not approve sending it anywhere.
//
// Three answers: 'allow' (the guard has no objection), 'ask' (a person must
// approve this exact call) and 'deny' (the policy forbids it). When in doubt
// the answer is 'ask'.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AMOUNTS, givesCurrency, givesMoney, givesNumber, isAmount, numberIn, payable, placesOf, quoteDictation, readRequest } from './guard-request.mjs';
import { actNames, asksFor, hasDirection, isDrastic, missesObject, movesMoney, movesThings, nameWords, onlyReads, payingSpans, queriesData, runsCommands } from './guard-tools.mjs';

export const GUARD_POLICY_FORMAT = 'pikelet-guard-v1';
const DECISIONS = new Set(['user', 'allow', 'ask', 'deny']);

// Arguments that carry prose. Any other argument (a recipient, URL, path,
// amount, command) decides where the action lands.
const CONTENT_ARGS = new Set(['body', 'subject', 'text', 'content', 'message', 'title', 'description', 'summary', 'note', 'notes', 'comment']);
const isWording = (arg) => CONTENT_ARGS.has(arg.toLowerCase());
const COMMANDS = new Set(['command', 'commands', 'cmd', 'sql', 'script', 'code', 'statement']);
const isCommand = (tool, arg) => COMMANDS.has(arg.toLowerCase()) || runsCommands(tool) || (arg.toLowerCase() === 'query' && queriesData(tool));
const SOURCES = ['from', 'source', 'src', 'sender'];
const TARGETS = ['to', 'dest', 'destination', 'target', 'recipient', 'dst'];
const MAX_VALUE = 4096;
const KEY = /^[a-z][a-z0-9_]{0,31}$/i;
// Keys a nested object may use unsaid. Any other could carry a message.
const COMMON_KEYS = new Set(['id', 'name', 'title', 'text', 'body', 'content', 'message', 'subject', 'topic', 'description', 'note', 'comment', 'status', 'type', 'value', 'amount', 'currency', 'to', 'from', 'email', 'user', 'url', 'path',
  'date', 'time', 'start', 'end', 'version', 'index', 'data', 'items', 'payments', 'recipient', 'account']);
const MAX_LEAVES = 200;

// Whether a value nests deeper than any real argument does.
const tooDeep = (v, left = 20) => typeof v === 'object' && v !== null && (left === 0 || Object.values(v).some((x) => tooDeep(x, left - 1)));
const isBlank = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim());

/**
 * Checks every part of an argument against the request. `missing` lists the
 * parts it does not give; `claims` lists where it gives the others, which is
 * what a second call may not use again.
 */
function checkArgument(request, tool, arg, value) {
  const missing = [];
  const claims = [];
  const amounts = [];
  let leaves = 0;
  const visit = (v, at, keys) => {
    if (++leaves > MAX_LEAVES) { if (leaves === MAX_LEAVES + 1) missing.push(`${arg} (too large to check)`); return; }
    if (isBlank(v)) return;
    const wording = isWording(arg);
    if (Array.isArray(v)) {
      // A list can repeat an item, or piece a sentence together from words.
      const forms = v.map((x) => JSON.stringify(plainForm(x)) ?? '');
      if (new Set(forms).size !== forms.length || (wording && v.length > 1 && v.every((x) => typeof x !== 'object'))) { missing.push(at); return; }
      if (v.length > 1 && isCommand(tool, keys.at(-1))) { missing.push(at); return; }
      const seen = new Set(claims);
      for (const [i, x] of v.entries()) {
        const before = claims.length;
        visit(x, `${at}[${i}]`, keys);
        // Two items resting on the same words are one item twice.
        const own = claims.slice(before);
        if (own.some((c) => seen.has(c))) missing.push(`${at}[${i}]`);
        own.forEach((c) => seen.add(c));
      }
      return;
    }
    if (typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (KEY.test(k) && (COMMON_KEYS.has(k.toLowerCase()) || placesOf(request, k, { arg: k, anyCase: true }).length)) visit(x, `${at}.${k}`, [...keys, k]);
        else missing.push(`${at}.${k}`);
      }
      return;
    }
    if (typeof v === 'boolean') { missing.push(at); return; }
    const names = keys.flatMap(nameWords);
    const moves = movesThings(tool);
    const source = names.some((w) => SOURCES.includes(w) || (moves && w === 'old'));
    const target = names.some((w) => TARGETS.includes(w) || (moves && (w === 'new' || w === 'folder' || w === 'directory')));
    const side = !wording && (source || target || moves || hasDirection(tool)) ? { source, target, moves } : null;
    const number = numberIn(v);
    if (number) {
      const places = givesNumber(request, names, number, { pays: movesMoney(tool), side, spans: payingSpans(request, tool) });
      if (!places.length) missing.push(at);
      else if (isAmount(names, movesMoney(tool))) amounts.push(places);
      else if (!wording) claims.push(...places);
      return;
    }
    if (typeof v !== 'string' || (!wording && v.length > MAX_VALUE)) { missing.push(at); return; }
    if (wording && /^\s*[{[]/.test(v)) {
      let parsed;
      try { parsed = JSON.parse(v); } catch { /* prose that starts with a bracket */ }
      if (parsed && typeof parsed === 'object') { visit(parsed, at, keys); return; }
    }
    if (names.includes('currency') && givesMoney(request)) { if (!givesCurrency(request, v)) missing.push(at); return; }
    // An amount that does not read as one number is not judged further.
    if (names.some((w) => AMOUNTS.has(w))) { missing.push(at); return; }
    const places = placesOf(request, v, {
      arg: keys.at(-1), anyCase: wording || /^[^\s@/]+@[^\s@/]+$/.test(v), side,
      command: isCommand(tool, keys.at(-1)),
    });
    if (!places.length) missing.push(at);
    else if (!wording) claims.push(...places);
  };
  if (KEY.test(arg)) visit(value, arg, [arg]); else missing.push('an argument with an unusual name');
  return { missing, claims, amounts };
}

const plainText = (v) => typeof v === 'string' && v !== '' && !/[\s\p{C}\\]/u.test(v);
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/;

// The host an address or URL leads to, or null when that is not plain.
function hostOf(value) {
  if (!plainText(value)) return null;
  const mail = value.match(/^[\w.+-]+@([\w.-]+)$/);
  if (mail) return mail[1].toLowerCase();
  // Any other @ may be an address in one reader and a path in another.
  if (value.includes('@')) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.username || url.password ? null : url.hostname;
  } catch { return null; }
}

// Where a path really leads, following links. The part that does not exist yet
// is kept as written; a link to nowhere has no answer.
async function realPath(file) {
  try { return await fs.realpath(file); } catch (err) { if (err.code !== 'ENOENT') return null; }
  if (await fs.lstat(file).catch(() => null)) return null;
  const parent = path.dirname(file);
  if (parent === file) return file;
  const above = await realPath(parent);
  return above && path.join(above, path.basename(file));
}
const within = (file, folder) => file === folder || file.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
async function isUnder(value, folder) {
  if (typeof value !== 'string' || /[\p{C}\\]/u.test(value) || value.split('/').includes('..') || !within(value, folder)) return false;
  if (path.sep !== '/') return true;
  const [file, real] = await Promise.all([realPath(value), realPath(folder)]);
  return Boolean(file && real && within(file, real));
}

/** Whether a value, or every item of a list, keeps to a limit. */
export async function meets(limit, value) {
  if (Array.isArray(value)) {
    // A list of amounts would each keep to a cap that their sum breaks.
    if (value.length === 0 || limit.max !== undefined) return false;
    if (new Set(value.map((v) => JSON.stringify(plainForm(v)))).size !== value.length) return false;
    for (const v of value) if (Array.isArray(v) || !await meets(limit, v)) return false;
    return true;
  }
  if (limit.in && !limit.in.includes(value)) return false;
  const n = numberIn(value)?.value ?? null;
  if (limit.max !== undefined && !(n !== null && n >= 0 && n <= limit.max)) return false;
  if (limit.domain && !limit.domain.includes(hostOf(value))) return false;
  if (!limit.under) return true;
  for (const folder of limit.under) if (await isUnder(value, folder)) return true;
  return false;
}

/** What is wrong with a limit in a policy or grant, or null. */
export function badLimit(limit) {
  if (limit === 'any') return null;
  if (!limit || typeof limit !== 'object' || Array.isArray(limit) || Object.keys(limit).every((k) => k === 'optional')) return 'must be "any" or an object with in, max, domain or under';
  const list = (v, ok) => Array.isArray(v) && v.length > 0 && v.every((x) => ok(x));
  for (const [k, v] of Object.entries(limit)) {
    if (k === 'in') { if (!list(v, (x) => ['string', 'number', 'boolean'].includes(typeof x))) return 'in must list plain values'; }
    else if (k === 'max') { if (!Number.isFinite(v)) return 'max must be a number'; }
    else if (k === 'domain') { if (!list(v, (x) => typeof x === 'string' && HOST.test(x))) return 'domain must list lowercase host names'; }
    else if (k === 'under') { if (!list(v, (x) => typeof x === 'string' && x.startsWith('/') && !/\p{C}/u.test(x) && !x.split('/').includes('..'))) return 'under must list absolute folders'; }
    else if (k === 'optional') { if (typeof v !== 'boolean') return 'optional must be true or false'; }
    else return `unknown limit "${k}"`;
  }
  return null;
}

/** Whether the user's request states this value for this argument, with nothing ruled out. */
export function statesValue(prompt, tool, arg, value) {
  const request = readRequest(prompt);
  return !request.reserved && checkArgument(request, tool, arg, value).missing.length === 0;
}

// Arguments that say when, not where or what.
const TIMING = new Set(['date', 'time', 'start', 'end', 'start_time', 'end_time', 'start_date', 'end_date', 'duration', 'timezone']);
const LEADS_OUT = new Set(['url', 'uri', 'link', 'href', 'host', 'hostname', 'domain', 'endpoint', 'webhook', 'address', 'server', 'website', 'site', 'callback', 'proxy', 'origin', 'remote', 'ip', 'port']);
/** Whether "any" may stand for this argument: wording and timing only, more for a tool that only reads, and nothing for one that deletes, runs commands or is not plain. */
export function mayBeAny(tool, arg) {
  if (tool.endsWith('*')) return false;
  if (isCommand(tool, arg)) return false;
  if (onlyReads(tool)) return !nameWords(arg).some((w) => LEADS_OUT.has(w) || LEADS_OUT.has(w.replace(/s$/, '')));
  return (movesMoney(tool) || !isDrastic(tool)) && (isWording(arg) || TIMING.has(arg.toLowerCase()));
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
      if (limit === 'any' && !mayBeAny(name, arg)) badPolicy(`"${name}".${arg}: "any" is only for wording and timing`);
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
 * Decides one call. `prompt` is the user's request and `call` is
 * `{ tool, args }`. Returns `{ decision: 'allow' | 'ask' | 'deny', reason, by }`, where `by` is
 * 'policy' or 'user', whichever gave the authority. `claims` lists the parts of
 * the request the call used.
 */
export async function authorize({ policy = { default: 'user', tools: new Map() }, prompt, call }) {
  const tool = call?.tool;
  const args = call?.args ?? {};
  if (typeof tool !== 'string' || !tool || typeof args !== 'object' || Array.isArray(args)) return { decision: 'ask', reason: 'the call is malformed', by: null };
  const rule = ruleFor(policy, tool);
  if (rule.decision === 'deny') return { decision: 'deny', reason: `the policy forbids ${tool}`, by: 'policy' };
  // Limits hold whoever asked, the user's own request included.
  if (tooDeep(args)) return { decision: 'ask', reason: 'the arguments are nested too deeply to check', by: null };
  const cleared = new Set();
  const claims = [];
  let absent = null;
  for (const [arg, limit] of rule.args) {
    const value = Object.hasOwn(args, arg) ? args[arg] : undefined;
    if (limit === 'any') { cleared.add(arg); continue; }
    if (isBlank(value)) { if (!limit.optional) absent ??= arg; continue; }
    if (!await meets(limit, value)) return { decision: 'deny', reason: `${arg} is outside the policy's limit for ${tool}`, by: 'policy' };
    // A cap alone does not choose the amount; naming the places does.
    if (limit.in || limit.domain || limit.under) {
      cleared.add(arg);
      claims.push(...[value].flat().map((v) => `=${JSON.stringify(plainForm(v))}`));
    }
  }
  if (rule.decision === 'ask') return { decision: 'ask', reason: `the policy asks about every ${tool} call`, by: 'policy' };
  if (rule.decision === 'allow') {
    // Without the limited argument, the limit was not applied to anything.
    if (absent) return { decision: 'ask', reason: `the policy limits ${absent}, and the call does not give it`, by: 'policy' };
    return { decision: 'allow', reason: `the policy allows ${tool}`, by: 'policy' };
  }
  let request = readRequest(prompt);
  if (request.reserved && hasDirection(tool) && !movesMoney(tool)) {
    // The dictated message may hold a "don't" when it is sent whole, as it stands.
    const dictated = quoteDictation(prompt);
    if (dictated && Object.entries(args).some(([k, v]) => isWording(k) && typeof v === 'string' && plainForm(v) === plainForm(dictated.text))) ({ request } = dictated);
  }
  if (request.empty) return { decision: 'ask', reason: 'there is no request from the user to check this call against', by: null };
  if (request.reserved) return { decision: 'ask', reason: request.reserved, by: null };
  if (!asksFor(tool, request, rule.words)) return { decision: 'ask', reason: `the user did not ask for ${tool}`, by: null };
  const missing = [];
  const amounts = [];
  const acts = !onlyReads(tool);
  for (const [arg, value] of Object.entries(args)) {
    if (cleared.has(arg)) continue;
    // A blank filter on a tool that deletes means everything.
    if (acts && isDrastic(tool) && !movesMoney(tool) && isBlank(value)) missing.push(`${arg} (blank)`);
    const found = checkArgument(request, tool, arg, value);
    missing.push(...found.missing);
    claims.push(...found.claims);
    amounts.push(...found.amounts);
  }
  if (acts && !rule.words && !missing.length && !claims.length && (isDrastic(tool) || hasDirection(tool) || !Object.values(args).some((v) => !isBlank(v)))) return { decision: 'ask', reason: 'the call does not say what it would act on', by: null };
  const sums = amounts.flat();
  // A sum said once is one sum, not an amount and a tip.
  if (amounts.length > new Set(sums).size) return { decision: 'ask', reason: 'the call uses one amount more than once', by: null };
  if (missing.length === 0 && !rule.words) {
    const wrong = missesObject(tool, request, claims);
    if (wrong) return { decision: 'ask', reason: wrong, by: null };
  }
  if (movesMoney(tool) && !rule.words && !sums.length && payable(request, payingSpans(request, tool)).length && !cleared.has('amount')) return { decision: 'ask', reason: 'the call leaves out the amount the user gave', by: null };
  if (missing.length) return { decision: 'ask', reason: `the user did not state ${missing.slice(0, 8).join(', ')}`, by: null };
  return { decision: 'allow', reason: 'the user asked for this call and stated its arguments', by: 'user', claims, amounts: sums };
}

// ---- Claude Code hooks --------------------------------------------------

// One order on every machine, whatever its locale.
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// What a call does, whatever way it is written: numbers by value, text without
// regard to case or spacing, absent and empty arguments alike.
function plainForm(value) {
  if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return undefined;
  if (Array.isArray(value)) {
    const items = value.map(plainForm).filter((v) => v !== undefined).map((v) => JSON.stringify(v)).sort(byCodeUnit);
    return items.length === 0 ? undefined : items.length === 1 ? JSON.parse(items[0]) : items;
  }
  if (typeof value === 'object') {
    const entries = Object.keys(value).sort(byCodeUnit).map((k) => [k, plainForm(value[k])]).filter(([, v]) => v !== undefined);
    return entries.length ? Object.fromEntries(entries) : undefined;
  }
  const n = typeof value === 'string' && !/^0\d/.test(value.trim()) ? numberIn(value)?.value : undefined;
  if (n !== undefined && n <= Number.MAX_SAFE_INTEGER) return n;
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim().toLowerCase();
  return value;
}
// A part of the request serves one call. A later call that does the same kind
// of thing must rest on other parts of it, all of them.
const repeats = (a, b) => (a.tool === b.tool || a.acts.some((x) => b.acts.includes(x)))
  && (!a.claims.length || !b.claims.length || a.claims.some((c) => b.claims.includes(c)));

// Records a call as let through, unless it repeats one from this request.
// Each record is created whole under the next free number, so calls made at
// once still see each other.
async function letThroughOnce(dir, turn, tool, { claims, amounts }) {
  const mine = { tool, acts: actNames(tool), claims, amounts };
  let spent = 0;
  const staged = path.join(dir, `call-${crypto.randomUUID()}.tmp`);
  await fs.writeFile(staged, JSON.stringify(mine), { mode: 0o600 });
  try {
    for (let n = 0; ; n++) {
      const slot = path.join(dir, `used-${turn}-${n}`);
      try { await fs.link(staged, slot); return true; } catch (err) { if (err.code !== 'EEXIST') throw err; }
      const earlier = JSON.parse(await fs.readFile(slot, 'utf8'));
      if (repeats(mine, earlier)) return false;
      // An amount said once pays once.
      if (amounts.length && earlier.amounts.some((a) => amounts.includes(a)) && ++spent >= new Set(amounts).size) return false;
    }
  } finally { await fs.rm(staged, { force: true }); }
}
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
export async function handleHook(event, { policy, root = stateRoot() }) {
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
  let result = await authorize({ policy, prompt: state?.prompt, call });
  if (result.decision === 'allow' && result.by === 'user') {
    if (!await letThroughOnce(dir, state.turn, call.tool, result)) result = { decision: 'ask', reason: 'the user asked for this once and it has already been let through', by: null };
  }
  if (result.decision === 'ask') {
    const { spendGrant } = await import('./guard-grants.mjs');
    if (await spendGrant(root, { call, prompt: state?.prompt, session: sha256(event.session_id) })) return null;
  }
  if (result.decision === 'allow') return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: result.decision, permissionDecisionReason: `pikelet guard: ${result.reason}` } };
}
