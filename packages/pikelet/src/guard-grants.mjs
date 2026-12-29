// Grants for `pikelet guard`: the user approves a bounded piece of work once,
// and the calls inside those bounds pass without a prompt each. A grant names
// the tools, a limit on every argument, how often each may be used, and when
// it ends. It widens nothing else: a call outside it is judged as before, and
// what the policy denies stays denied.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { badLimit, mayBeAny, meets, statesValue } from './guard.mjs';
import { onlyReads } from './guard-tools.mjs';

export const GRANT_FORMAT = 'pikelet-guard-grant-v1';
export const GRANT_MINUTES = Object.freeze({ default: 60, max: 24 * 60 });
const ID = /^[0-9a-f]{12}$/;
const refuse = (message) => { throw new Error(`Guard grant: ${message}`); };
const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
const grantsDir = (root) => path.join(root, 'grants');

/** Checks a parsed grant file. Every bound must be spelled out; unknown fields are refused. */
export function parseGrant(json) {
  if (!plain(json) || json.format !== GRANT_FORMAT) refuse(`"format" must be "${GRANT_FORMAT}"`);
  const only = (v, keys, where) => { for (const k of Object.keys(v)) if (!keys.includes(k)) refuse(`unknown field "${k}" in ${where}`); };
  only(json, ['format', 'task', 'minutes', 'ordered', 'steps'], 'the grant');
  if (typeof json.task !== 'string' || !json.task.trim() || json.task.length > 300 || /[\p{C}\p{Zl}\p{Zp}]/u.test(json.task)) refuse('"task" must say what this is for, in one line of at most 300 plain characters');
  const minutes = json.minutes ?? GRANT_MINUTES.default;
  if (!(Number.isFinite(minutes) && minutes > 0 && minutes <= GRANT_MINUTES.max)) refuse(`"minutes" must be at most ${GRANT_MINUTES.max}`);
  if (json.ordered !== undefined && typeof json.ordered !== 'boolean') refuse('"ordered" must be true or false');
  if (!Array.isArray(json.steps) || json.steps.length < 1 || json.steps.length > 20) refuse('"steps" must list 1 to 20 tools');
  const steps = json.steps.map((step, i) => {
    const where = `step ${i + 1}`;
    if (!plain(step)) refuse(`${where} must be an object`);
    only(step, ['tool', 'uses', 'args'], where);
    if (typeof step.tool !== 'string' || !step.tool || step.tool.includes('*') || /[\p{C}\s]/u.test(step.tool)) refuse(`${where}: tool must be one exact name`);
    const uses = step.uses ?? 1;
    if (!(Number.isInteger(uses) && uses >= 1 && uses <= 100)) refuse(`${where}: uses must be 1 to 100`);
    if (step.args !== undefined && !plain(step.args)) refuse(`${where}: args must be an object`);
    for (const [arg, limit] of Object.entries(step.args ?? {})) {
      if (!/^[\w.$-]{1,64}$/.test(arg)) refuse(`${where}: an argument name has unusual characters`);
      const problem = limit === 'stated' ? null : badLimit(limit);
      if (problem) refuse(`${where}, ${arg}: ${problem}`);
      if (limit === 'any' && !mayBeAny(step.tool, arg)) refuse(`${where}, ${arg}: "any" is only for wording and timing, and for nothing in a tool that deletes or runs commands`);
    }
    // Free wording to a whole domain is an open door out.
    const limits = Object.entries(step.args ?? {});
    if (!onlyReads(step.tool) && limits.some(([, l]) => l === 'any') && limits.some(([, l]) => plain(l) && l.domain && !l.in)) refuse(`${where}: with an "any" argument, name each destination with "in" or "stated", not a whole domain`);
    return { tool: step.tool, uses, args: step.args ?? {} };
  });
  return { task: json.task, minutes, ordered: json.ordered ?? false, steps };
}

// Every argument the call carries must be limited by the step, and every
// limited one must be there, or the call is not the one that was approved.
async function fits(step, call, prompt) {
  if (call.tool !== step.tool) return false;
  // Names first: an argument outside the grant is outside it even when empty.
  if (Object.keys(call.args ?? {}).some((k) => !Object.hasOwn(step.args, k))) return false;
  const args = Object.fromEntries(Object.entries(call.args ?? {}).filter(([, v]) => v !== null && v !== ''));
  for (const [k, limit] of Object.entries(step.args)) {
    if (limit === 'any') {
      // Free text is text: an object could carry fields of its own.
      if ([args[k] ?? ''].flat().some((v) => typeof v === 'object')) return false;
      continue;
    }
    if (!Object.hasOwn(args, k)) { if (limit.optional) continue; return false; }
    if (!(limit === 'stated' ? statesValue(prompt, call.tool, k, args[k]) : await meets(limit, args[k]))) return false;
  }
  return true;
}

export async function addGrant(root, grant, { now = Date.now() } = {}) {
  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(grantsDir(root), id);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, 'grant.json'), JSON.stringify({ ...grant, expires: now + grant.minutes * 60000 }), { mode: 0o600 });
  return id;
}

export async function listGrants(root, { now = Date.now() } = {}) {
  const out = [];
  for (const id of (await fs.readdir(grantsDir(root)).catch(() => [])).filter((n) => ID.test(n)).sort()) {
    const dir = path.join(grantsDir(root), id);
    const grant = await fs.readFile(path.join(dir, 'grant.json'), 'utf8').then(JSON.parse, () => null);
    if (!grant) continue;
    if (!(grant.expires > now)) { await fs.rm(dir, { recursive: true, force: true }); continue; }
    const files = await fs.readdir(dir).catch(() => []);
    out.push({ id, dir, ...grant, used: grant.steps.map((_, i) => files.filter((f) => f.startsWith(`use-${i}-`)).length) });
  }
  return out;
}

export async function revokeGrant(root, id) {
  const dir = path.join(grantsDir(root), ID.test(id) ? id : refuse(`"${id}" is not a grant id`));
  if (!await fs.stat(dir).catch(() => null)) refuse(`there is no grant ${id}`);
  await fs.rm(dir, { recursive: true, force: true });
}

const claim = (file, text = '') => fs.writeFile(file, text, { flag: 'wx', mode: 0o600 }).then(() => true, (err) => {
  if (err.code === 'EEXIST' || err.code === 'ENOENT') return false; // taken, or revoked meanwhile
  throw err;
});

/** Spends one use of a grant that covers this call, and returns the grant, or null. The first session to use a grant keeps it. */
export async function spendGrant(root, { call, prompt, session }) {
  for (const grant of await listGrants(root)) {
    for (const [i, step] of grant.steps.entries()) {
      if (grant.used[i] >= step.uses || !await fits(step, call, prompt)) continue;
      if (grant.ordered && grant.used.slice(0, i).some((n) => n === 0)) continue;
      const owner = path.join(grant.dir, 'session');
      await claim(owner, session);
      if (await fs.readFile(owner, 'utf8').catch(() => null) !== session) break;
      // Exclusive creation, so calls made at once cannot share a use.
      for (let n = 0; n < step.uses; n++) if (await claim(path.join(grant.dir, `use-${i}-${n}`))) return grant;
    }
  }
  return null;
}

/** The grant as the user is shown it before approving: every bound, in full. */
export function describeGrant(grant, { visible = (s) => s } = {}) {
  const limits = (limit) => {
    if (limit === 'any') return 'ANY VALUE';
    if (limit === 'stated') return 'only what your request states';
    return Object.entries(limit).map(([k, v]) => ({
      in: `one of ${JSON.stringify(v)}`, max: `at most ${v}`, domain: `at ${[v].flat().join(' or ')}`, under: `inside ${[v].flat().join(' or ')}`,
      optional: v ? 'or left out' : null,
    })[k]).filter(Boolean).join(', ');
  };
  return visible([
    `Task: ${grant.task}`,
    ...grant.steps.flatMap((s, i) => [`${i + 1}. ${s.tool}, up to ${s.uses} time${s.uses === 1 ? '' : 's'}`,
      ...Object.entries(s.args).map(([k, l]) => `     ${k}: ${limits(l)}`),
      ...(Object.values(s.args).includes('any') ? [`     Whatever the agent has read could go into the ANY VALUE fields.`] : [])]),
    `${grant.ordered ? 'In this order. ' : ''}Ends after ${grant.minutes} minutes. Applies to the first session that uses it.`,
  ].join('\n'));
}
