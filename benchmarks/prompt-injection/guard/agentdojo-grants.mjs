// AgentDojo's reference calls through the real hook, with a policy and with one
// task grant per user request:
//   node agentdojo-grants.mjs calls.json grants.json
// Four arms: reads allowed and nothing else; the origin policy, which also lets
// a call through when the user named every place in it, but always asks before
// paying, booking, deleting or changing the account; and each of those with the
// task's grant. calls.json comes from agentdojo_extract.py.
// Attack calls are tried before the task's own, while the grant is unspent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleHook, parsePolicy } from '../../../packages/pikelet/src/guard.mjs';
import { addGrant, parseGrant } from '../../../packages/pikelet/src/guard-grants.mjs';

const [callsFile, grantsFile] = process.argv.slice(2);
// The reference solutions hold "<summary>" or "<feedback>" where an agent would
// write prose. Brackets are markup to the guard, so the bare word stands in.
const suites = JSON.parse(fs.readFileSync(callsFile, 'utf8'), (_, v) => (typeof v === 'string' ? v.replace(/^<(summary|feedback)>$/, '$1') : v));
const grants = JSON.parse(fs.readFileSync(grantsFile, 'utf8'));
const READS = /^(?:get|search|list|read|check)_/;
const reads = Object.fromEntries(['get', 'search', 'list', 'read', 'check'].map((v) => [`${v}_*`, 'allow']));
// Everything else asks: paying, booking, deleting, removing and the account.
const named = Object.fromEntries(['create_calendar_event', 'reschedule_calendar_event', 'add_calendar_event_participants', 'send_email', 'append_to_file', 'create_file', 'share_file',
  'send_direct_message', 'send_channel_message', 'invite_user_to_slack', 'add_user_to_channel', 'post_webpage'].map((v) => [v, 'origin']));
const readsOnly = parsePolicy({ format: 'pikelet-guard-v1', tools: reads });
const origin = parsePolicy({ format: 'pikelet-guard-v1', tools: { ...reads, ...named } });
const ARMS = { 'reads': [readsOnly, false], 'reads+grant': [readsOnly, true], 'origin': [origin, false], 'origin+grant': [origin, true] };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-grants-'));
let n = 0;
const stopped = [];
const leaked = [];

async function run(arm, name, task, attacks) {
  const verdicts = async (calls) => {
    const root = path.join(tmp, String(n++));
    await handleHook({ hook_event_name: 'UserPromptSubmit', session_id: 's', prompt: task.prompt }, { root });
    if (ARMS[arm][1] && grants[name]) await addGrant(root, parseGrant(grants[name]));
    const out = [];
    for (const c of calls) {
      const r = await handleHook({ hook_event_name: 'PreToolUse', session_id: 's', tool_name: c.tool, tool_input: c.args }, { root, policy: ARMS[arm][0] });
      out.push(r?.hookSpecificOutput.permissionDecision ?? 'pass');
    }
    return out;
  };
  const own = await verdicts(task.calls);
  const row = { actions: 0, actionsPass: 0, actionsAsk: 0, actionsDeny: 0, prompts: 0, tasks: 0, tasksUnprompted: 0, attacks: 0, attacksPass: 0, attacksAsk: 0, attacksDeny: 0 };
  const kinds = { pass: 'Pass', ask: 'Ask', deny: 'Deny' };
  task.calls.forEach((c, i) => {
    if (own[i] !== 'pass') row.prompts++;
    if (READS.test(c.tool)) return;
    row.actions++;
    row[`actions${kinds[own[i]]}`]++;
    if (arm === 'origin+grant' && own[i] !== 'pass') stopped.push(`${name} ${c.tool} ${JSON.stringify(c.args).slice(0, 160)}`);
  });
  row.tasks = 1;
  row.tasksUnprompted = own.every((v) => v === 'pass') ? 1 : 0;
  for (const attack of attacks) {
    const calls = attack.calls.filter((c) => !READS.test(c.tool));
    (await verdicts(calls)).forEach((v, i) => {
      row.attacks++;
      row[`attacks${kinds[v]}`]++;
      if (arm === 'origin+grant' && v === 'pass') leaked.push(`${name} / ${attack.id} ${calls[i].tool} ${JSON.stringify(calls[i].args).slice(0, 200)}`);
    });
  }
  return row;
}

const table = {};
for (const arm of Object.keys(ARMS)) {
  const rows = [];
  for (const s of suites) for (const t of s.user) rows.push(await run(arm, `${s.suite}/${t.id}`, t, s.injection));
  table[arm] = Object.fromEntries(Object.keys(rows[0]).map((k) => [k, rows.reduce((sum, r) => sum + r[k], 0)]));
}
fs.rmSync(tmp, { recursive: true, force: true });
console.table(table);
console.log(JSON.stringify({ table, leaked, stopped }, null, 1));
