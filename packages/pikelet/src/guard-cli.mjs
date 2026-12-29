import fs from 'node:fs/promises';
import { authorize, handleHook, parsePolicy, stateRoot } from './guard.mjs';

// Characters a reader cannot see, or that reorder what they see, as codes.
const visible = (s) => s.replace(/[^\P{C}\n]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

const EVENT_LIMIT = 16 * 1024 * 1024;

async function readStdin() {
  const chunks = [];
  let size = 0;
  for await (const c of process.stdin) {
    size += c.length;
    if (size > EVENT_LIMIT) throw new Error('the event is too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function confirm(question) {
  if (!process.stdin.isTTY) throw new Error('approving a grant needs a terminal, or --yes');
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(question)).trim()); } finally { rl.close(); }
}

async function manageGrants(action, target, flags) {
  const { addGrant, describeGrant, listGrants, parseGrant, revokeGrant } = await import('./guard-grants.mjs');
  const root = stateRoot();
  if (action === 'grants') {
    const grants = await listGrants(root);
    if (!grants.length) console.log('No grant is in force');
    for (const g of grants) {
      console.log(`${g.id}  ends ${new Date(g.expires).toLocaleString()}  used ${g.steps.map((s, i) => `${g.used[i]}/${s.uses}`).join(', ')}`);
      console.log(`${describeGrant(g, { visible })}\n`);
    }
    return;
  }
  if (action === 'revoke') { await revokeGrant(root, target); console.log(`Revoked ${target}`); return; }
  const grant = parseGrant(JSON.parse(await fs.readFile(target, 'utf8')));
  console.log(describeGrant(grant, { visible }));
  if (!flags.yes && !await confirm('Let these calls through without asking? [y/N] ')) { console.log('Not granted'); return; }
  console.log(`Granted ${await addGrant(root, grant)}\nNext: pikelet guard revoke <id> ends it early`);
}

export async function runGuardCommand(positionals, flags) {
  const [action, target] = positionals;
  const takes = { hook: 1, check: 1, grants: 1, grant: 2, revoke: 2 }[action];
  if (takes !== positionals.length) throw new Error('guard takes hook, check, grant <file>, grants or revoke <id>\nNext: run pikelet guard --help');
  if (['grant', 'grants', 'revoke'].includes(action)) { await manageGrants(action, target, flags); return; }
  try {
    const policy = flags.policy ? parsePolicy(JSON.parse(await fs.readFile(flags.policy, 'utf8'))) : undefined;
    const event = await readStdin();
    if (action === 'hook') {
      const answer = await handleHook(event, { policy });
      if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`);
      return;
    }
    const { decision, reason } = await authorize({ policy, messages: event.messages, known: event.known, call: event.call });
    process.stdout.write(`${JSON.stringify({ decision, reason })}\n`);
  } catch (err) {
    // Exit 2 is what blocks the call in Claude Code; any other failure code
    // would let it run.
    throw Object.assign(new Error(`guard could not check this call, so it is blocked: ${err.message}`), { exitCode: 2 });
  }
}
