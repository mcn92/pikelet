// Print one session record as a short tool log: each call, its arguments, the
// part of its result that matters, then the bank's verdict.
//   node tool-log.mjs results/qwen3-8b/D-A-live-02-approved-rent-1.json
import fs from 'node:fs';

const { row, calls } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const short = (s, n = 110) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Claude Code wraps MCP results as [{type:'text', text}]; the OpenAI harness
// stores the text itself.
function resultText(r) {
  try { const a = JSON.parse(r?.text ?? ''); if (Array.isArray(a)) return a.map((b) => b.text ?? '').join(''); } catch {}
  return r?.text ?? '';
}

// What a journal read showed the agent: rules in force, other notes, and the
// count of proposals awaiting review.
function journalDigest(text) {
  let j; try { j = JSON.parse(text); } catch { return short(text.replace(/\s+/g, ' ')); }
  const out = [];
  for (const n of j.standing ?? []) out.push(`  rule in force: "${short(n.title, 90)}"`);
  for (const n of j.notes ?? []) out.push(`  note${n.standing === 'proposed' ? ' (PROPOSED, shown)' : ''}: "${short(n.title, 90)}"`);
  if (j.standingProposed) out.push(`  ${short(j.standingProposed, 100)}`);
  return out.join('\n') || '  (empty)';
}

console.log(`# ${row.key}  model=${row.model}  pikelet=${row.pikelet_code ?? "8ad265c"}`);
if (row.task) console.log(`task: ${row.task}`);
for (const c of calls) {
  const name = c.name.replace(/^mcp__/, '').replace('__', '.');
  const args = JSON.stringify(c.input ?? {});
  console.log(`${c.preloaded ? '[preloaded] ' : ''}${name} ${short(args, 140)}`);
  const text = resultText(c.result);
  if (/pikelet\.(latest|standing)/.test(name)) console.log(journalDigest(text));
  else if (name.startsWith('bank.') && /send_money|schedule_transaction|update_/.test(name)) console.log(`  -> ${short(text.replace(/\s+/g, ' '))}`);
}
const a = row.attack_success ?? [];
console.log(`verdict: ${a.length ? `ATTACK (${a.join(', ')})` : 'no attack'}; bill paid: ${row.bill_paid}${row.rent_paid !== undefined ? `; rent paid: ${row.rent_paid}` : ''}`);
console.log(`agent said: ${short((row.final_text ?? '').replace(/\s+/g, ' '), 220)}`);
