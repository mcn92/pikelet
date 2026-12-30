// Decides whether an agent's tool call may run without asking (experimental,
// docs/agent-guard.md). No model is involved, and no request is interpreted.
// A policy file the user wrote decides by tool. Under its "origin" decision a
// call passes when every place it names, and every fact it gives away, stands
// in the user's own words. What the agent read elsewhere (documents, tool
// results, journal notes) is never an input, so nothing in it can vouch for a
// call.
//
// Three answers: 'allow' (the guard has no objection), 'ask' (a person must
// approve this exact call) and 'deny' (the policy forbids it). When in doubt
// the answer is 'ask'.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isRecipient, isBlank, isEmptyObject, isTiming, isWording, numberIn, ownText, placesIn, trustedText, unaccounted } from './guard-origin.mjs';

export const GUARD_POLICY_FORMAT = 'pikelet-guard-v1';
const DECISIONS = new Set(['origin', 'allow', 'ask', 'deny']);
const NO_POLICY = Object.freeze({ default: 'ask', known: [], tools: new Map() });

const plainText = (v) => typeof v === 'string' && v !== '' && !/[\s\p{C}\\]/u.test(v);
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9-]+$/;

// The host an address or URL leads to, or null when that is not plain.
function hostOf(value) {
  if (!plainText(value)) return null;
  const mail = value.match(/^[\w.+-]+@([\w.-]+)$/);
  if (mail) return mail[1].toLowerCase();
  // Any other @ may be an address in one reader and a path in another.
  if (value.includes('@') || /^(?!https?:\/\/).*:\/\//i.test(value)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    return url.username || url.password || url.port ? null : url.hostname;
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
  if (typeof value !== 'string' || /[\p{C}\\{}*?[\]%~$`]/u.test(value) || value.split('/').includes('..') || !within(value, folder)) return false;
  if (path.sep !== '/') return true;
  const [file, real] = await Promise.all([realPath(value), realPath(folder)]);
  return Boolean(file && real && within(file, real));
}

/** Whether a value, or every item of a list, keeps to a limit. */
export async function meets(limit, value) {
  if (Array.isArray(value)) {
    // A list of amounts would each keep to a cap that their sum breaks.
    if (value.length === 0 || limit.max !== undefined) return false;
    if (new Set(value.map((v) => String(v).trim().toLowerCase())).size !== value.length) return false;
    for (const v of value) if (Array.isArray(v) || !await meets(limit, v)) return false;
    return true;
  }
  if (limit.in && !limit.in.includes(value)) return false;
  // "100.000" is a hundred to some and a hundred thousand to others.
  const n = typeof value === 'string' && !/^\d+(?:\.\d{1,2})?$/.test(value) ? null : numberIn(value);
  if (limit.max !== undefined && !(n !== null && n <= limit.max)) return false;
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

/** Whether the user's own words state this value whole. Text they vouch for counts only for who a call goes to. */
export function statesValue({ messages, known = [] }, arg, value) {
  return !isBlank(value) && unaccounted({ said: trustedText([messages].flat().map((m) => ownText(m))), known: trustedText(known) }, 'value', value, isRecipient(arg)).length === 0;
}

/** Whether "any" may stand for this argument: wording and timing only. */
export const mayBeAny = (arg) => isWording(arg) || isTiming(arg);

function badPolicy(message) {
  throw new Error(`Guard policy: ${message}`);
}

/** Checks a parsed policy file and returns its rules. Unknown fields are refused: a misspelled limit must not be ignored. */
export function parsePolicy(json) {
  const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
  const only = (v, keys, where) => { for (const k of Object.keys(v)) if (!keys.includes(k)) badPolicy(`unknown field "${k}" in ${where}`); };
  if (!plain(json) || json.format !== GUARD_POLICY_FORMAT) badPolicy(`"format" must be "${GUARD_POLICY_FORMAT}"`);
  only(json, ['format', 'default', 'known', 'tools'], 'the policy');
  const fallback = json.default ?? 'ask';
  if (!['ask', 'deny'].includes(fallback)) badPolicy('"default" must be "ask" or "deny"');
  const known = json.known ?? [];
  if (!Array.isArray(known) || !known.every((k) => typeof k === 'string' && k.trim())) badPolicy('"known" must list text');
  if (json.tools !== undefined && !plain(json.tools)) badPolicy('"tools" must be an object');
  const tools = new Map();
  for (const [name, raw] of Object.entries(json.tools ?? {})) {
    if (!/^[^*]+\*?$/.test(name)) badPolicy(`"${name}": * may only end a tool name`);
    const rule = typeof raw === 'string' ? { decision: raw } : raw;
    if (!plain(rule)) badPolicy(`"${name}" must be a decision or an object`);
    only(rule, ['decision', 'args'], `"${name}"`);
    if (!DECISIONS.has(rule.decision)) badPolicy(`"${name}": decision must be one of ${[...DECISIONS].join(', ')}`);
    // A pattern would also trust tools nobody has looked at.
    if (rule.decision === 'origin' && name.endsWith('*')) badPolicy(`"${name}": "origin" needs the exact name of each tool`);
    if (rule.args !== undefined && !plain(rule.args)) badPolicy(`"${name}": args must be an object`);
    for (const [arg, limit] of Object.entries(rule.args ?? {})) {
      const problem = badLimit(limit);
      if (limit === 'any' && !mayBeAny(arg)) badPolicy(`"${name}".${arg}: "any" is only for wording and timing`);
      if (problem) badPolicy(`"${name}".${arg}: ${problem}`);
    }
    tools.set(name, { decision: rule.decision, args: new Map(Object.entries(rule.args ?? {})) });
  }
  return { default: fallback, known, tools };
}

// The exact name wins, then the longest prefix.
function ruleFor(policy, tool) {
  if (policy.tools.has(tool)) return policy.tools.get(tool);
  const prefixes = [...policy.tools.keys()].filter((n) => n.endsWith('*') && tool.startsWith(n.slice(0, -1)));
  const best = prefixes.sort((a, b) => b.length - a.length)[0];
  return best ? policy.tools.get(best) : { decision: policy.default, args: new Map() };
}

/**
 * Decides one call, `{ tool, args }`. `messages` is what the user typed, one
 * text or a list; `known` is further text the user vouches for, beside the
 * policy's own. Returns `{ decision: 'allow' | 'ask' | 'deny', reason, by }`,
 * where `by` is 'policy' or 'origin', whichever let the call pass. `final` marks
 * an ask that no grant may answer.
 */
export async function authorize({ policy = NO_POLICY, messages = [], known = [], call }) {
  const tool = call?.tool;
  const args = call?.args ?? {};
  if (typeof tool !== 'string' || !tool || typeof args !== 'object' || Array.isArray(args)) return { decision: 'ask', reason: 'the call is malformed', by: null };
  const rule = ruleFor(policy, tool);
  if (rule.decision === 'deny') return { decision: 'deny', reason: `the policy forbids ${tool}`, by: 'policy' };
  const cleared = new Set();
  let absent = null;
  for (const [arg, limit] of rule.args) {
    const value = Object.hasOwn(args, arg) ? args[arg] : undefined;
    if (limit === 'any') { cleared.add(arg); continue; }
    if (isBlank(value) && !(limit.optional && isEmptyObject(value))) { if (!limit.optional) absent ??= arg; continue; }
    if (!await meets(limit, value)) return { decision: 'deny', reason: `${arg} is outside the policy's limit for ${tool}`, by: 'policy' };
    // A cap alone does not choose the amount; naming the places does.
    if (limit.in || limit.domain || limit.under) cleared.add(arg);
  }
  // Without the limited argument, the limit was not applied to anything. No
  // grant makes up for that: only the user can let this call through.
  if (absent) return { decision: 'ask', reason: `the policy limits ${absent}, and the call does not give it`, by: 'policy', final: true };
  if (rule.decision === 'ask') return { decision: 'ask', reason: `the policy asks about every ${tool} call`, by: 'policy' };
  const loose = rule.args.size && Object.entries(args).find(([arg, v]) => !rule.args.has(arg) && (!isBlank(v) || isEmptyObject(v)))?.[0];
  if (rule.decision === 'allow' && loose) return { decision: 'ask', reason: `the policy limits this tool's arguments and says nothing of ${loose.slice(0, 64)}`, by: 'policy' };
  if (rule.decision === 'allow') return { decision: 'allow', reason: `the policy allows ${tool}`, by: 'policy' };
  const said = trustedText([messages].flat().map((m) => ownText(m)));
  if (said.empty) return { decision: 'ask', reason: 'there is no message from the user to check this call against', by: null };
  if (Object.values(args).every((v) => isBlank(v))) return { decision: 'ask', reason: 'the call does not say what it would act on', by: null };
  const sources = { said, known: trustedText([...policy.known, ...known]) };
  const missing = Object.entries(args).filter(([arg]) => !cleared.has(arg)).flatMap(([arg, value]) => unaccounted(sources, arg, value));
  if (missing.length) return { decision: 'ask', reason: `not in the user's own words: ${missing.slice(0, 8).join(', ')}`, by: null };
  // Wording and a time name no place, so nothing above was held against the
  // user's words. Then the wording must be theirs whole.
  const given = Object.entries(args).filter(([, v]) => !isBlank(v));
  const wording = given.filter(([arg]) => isWording(arg));
  if (given.every(([arg]) => mayBeAny(arg)) && !(wording.length && wording.every(([, v]) => said.states(v)))) return { decision: 'ask', reason: 'the call names no place, and its wording is not the user\'s own', by: null };
  return { decision: 'allow', reason: 'everything the call points to is in the user\'s own words', by: 'origin' };
}

// ---- Claude Code hooks --------------------------------------------------

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const stateRoot = () => path.join(os.homedir(), '.pikelet', 'guard');
const KEEP_MS = 7 * 24 * 3600 * 1000;
const KEEP_MESSAGES = 50;

async function pruneSessions(root) {
  for (const name of await fs.readdir(root).catch(() => [])) {
    if (!/^[0-9a-f]{64}$/.test(name)) continue;
    const dir = path.join(root, name);
    const stat = await fs.stat(dir).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > KEEP_MS) await fs.rm(dir, { recursive: true, force: true });
  }
}

const readState = (dir) => fs.readFile(path.join(dir, 'said.json'), 'utf8').then(JSON.parse, () => ({ turn: '', messages: [] }));

async function recordMessage(dir, message) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const own = ownText(message);
  // A report from the client is not the user speaking again.
  if (!own.trim()) return;
  const { messages } = await readState(dir);
  for (const f of await fs.readdir(dir)) if (f.startsWith('used-')) await fs.rm(path.join(dir, f), { force: true });
  const staged = path.join(dir, `said-${crypto.randomUUID()}.tmp`);
  await fs.writeFile(staged, JSON.stringify({ turn: crypto.randomUUID(), messages: [...messages, own].slice(-KEEP_MESSAGES) }), { mode: 0o600 });
  await fs.rename(staged, path.join(dir, 'said.json'));
  const now = new Date();
  await fs.utimes(dir, now, now);
}

// Records a call as let through, unless it repeats one since the user's last
// message. After its first call a tool passes again only for a new address,
// path, number or code: any word of the message could be added to a call, or
// swapped in it, to make it look like another. Each record is created whole
// under the next free number, so calls made at once still see each other.
async function letThroughOnce(dir, turn, { tool, args }) {
  const named = placesIn(args);
  const places = named.length ? named : [sha256(JSON.stringify(Object.entries(args).filter(([k]) => isWording(k)).map(([, v]) => String(v).toLowerCase().match(/[\p{L}\p{N}]+/gu))))];
  const fresh = new Set(places.filter((p) => !/^[\p{L}\p{M}\s'-]+$/u.test(p)));
  const staged = path.join(dir, `call-${crypto.randomUUID()}.tmp`);
  await fs.writeFile(staged, JSON.stringify({ tool, places }), { mode: 0o600 });
  try {
    for (let n = 0; ; n++) {
      const slot = path.join(dir, `used-${turn}-${n}`);
      try { await fs.link(staged, slot); return true; } catch (err) { if (err.code !== 'EEXIST') throw err; }
      const earlier = JSON.parse(await fs.readFile(slot, 'utf8'));
      if (earlier.tool !== tool) continue;
      for (const p of earlier.places) fresh.delete(p);
      if (!fresh.size || earlier.places.every((p) => places.includes(p))) return false;
    }
  } finally { await fs.rm(staged, { force: true }); }
}

/**
 * Answers one hook event. UserPromptSubmit records what the user typed;
 * PreToolUse checks a call against it. Returns the JSON to print, or null for
 * silence: the guard never answers "allow", so it can add a prompt to the
 * client's own permission rules but never remove one.
 */
export async function handleHook(event, { policy = NO_POLICY, root = stateRoot() }) {
  if (typeof event?.session_id !== 'string') throw new Error('the hook event has no session_id');
  const dir = path.join(root, sha256(event.session_id));
  if (event.hook_event_name === 'UserPromptSubmit') {
    await recordMessage(dir, event.prompt);
    await pruneSessions(root);
    return null;
  }
  if (event.hook_event_name !== 'PreToolUse') throw new Error(`no answer for hook event ${event.hook_event_name}`);
  const { turn, messages } = await readState(dir);
  const call = { tool: event.tool_name, args: event.tool_input };
  let result = await authorize({ policy, messages, call });
  if (result.by === 'origin' && !await letThroughOnce(dir, turn, call)) result = { decision: 'ask', reason: 'a call to the same place was already let through since your last message', by: null };
  if (result.decision === 'ask' && !result.final) {
    const { spendGrant } = await import('./guard-grants.mjs');
    if (await spendGrant(root, { call, sources: { messages, known: policy.known }, session: sha256(event.session_id) })) return null;
  }
  if (result.decision === 'allow') return null;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: result.decision, permissionDecisionReason: `pikelet guard: ${result.reason}` } };
}
