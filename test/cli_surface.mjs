// The CLI's flags and the MCP tools' parameters match API.md sections 6 and
// 7: a flag or parameter added, removed or moved without updating the
// written contract fails here. Result fields are checked against a real
// pack in complete_profile.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, COMMAND_FLAGS, VALUE_FLAGS, BOOLEAN_FLAGS, parseArgs } from '../packages/pikelet/src/cli.mjs';
import { toolDefinitions } from '../packages/pikelet/src/mcp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const api = fs.readFileSync(path.join(ROOT, 'API.md'), 'utf8');
const section = (n) => {
  const start = api.indexOf(`\n## ${n}. `);
  const next = api.indexOf('\n## ', start + 1);
  return api.slice(start, next === -1 ? undefined : next);
};
const cliDoc = section(6);
const mcpDoc = section(7);

let passed = 0;
let failed = 0;
const check = (label, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok: ${label}`); } else { failed++; console.log(`  FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
};
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const flagsIn = (text) => new Set([...text.matchAll(/(?:^|[\s`(])--([a-z][a-z-]*)/g)].map((m) => m[1]));
// A table row's cells; `\|` inside a cell is an escaped pipe, not a border.
const cells = (line) => (line || '').split(/(?<!\\)\|/);

// Rows of a markdown table whose first cell starts with `<key>.
const row = (text, key) => text.split('\n').find((l) => l.startsWith(`| \`${key}`));

console.log('cli surface: flags');
const everyFlag = new Set([...VALUE_FLAGS, ...BOOLEAN_FLAGS].filter((f) => !['help', 'h', 'version'].includes(f)));
const taken = new Set(Object.values(COMMAND_FLAGS).flat());
check('every flag the parser knows is taken by some command', same(everyFlag, taken),
  `parser-only: ${[...everyFlag].filter((f) => !taken.has(f))}; command-only: ${[...taken].filter((f) => !everyFlag.has(f))}`);
check('every command but help has a flag list', same(COMMANDS.filter((c) => c !== 'help'), Object.keys(COMMAND_FLAGS).filter((c) => c !== 'mcp install')));

// The stable table lists each command's flags less its experimental ones;
// the experimental table names those.
const EXPERIMENTAL = {
  compile: ['conversations', 'sentence-windows'],
  append: ['assert-ingest'],
  mcp: ['journal'],
  'mcp install': ['journal'],
};
const experimentalDoc = cliDoc.slice(cliDoc.indexOf('**Experimental:**'), cliDoc.indexOf('**`query --json`**'));
for (const [command, flags] of Object.entries(COMMAND_FLAGS)) {
  if (command === 'journal' || command === 'guard') {
    check(`${command} is documented as experimental, with its flags`,
      row(experimentalDoc, `${command} `) && flags.every((f) => flagsIn(row(experimentalDoc, `${command} `)).has(f)));
    continue;
  }
  const line = row(cliDoc, command === 'mcp' ? 'mcp [' : command);
  const stable = flags.filter((f) => !(EXPERIMENTAL[command] || []).includes(f));
  check(`API.md lists exactly ${command}'s stable flags`, line && same(flagsIn(cells(line)[2] || ''), stable),
    `${line}\nexpected: ${stable.join(', ')}`);
  for (const f of EXPERIMENTAL[command] || []) {
    check(`--${f} (${command}) is listed as experimental`, flagsIn(experimentalDoc).has(f));
  }
}
check('no flag in API.md section 6 is unknown to the CLI', [...flagsIn(cliDoc)].every((f) => everyFlag.has(f) || f === 'help' || f === 'version'),
  [...flagsIn(cliDoc)].filter((f) => !everyFlag.has(f) && f !== 'help' && f !== 'version').join(', '));

// The per-command check: another command's flag is refused, not ignored.
for (const [argv, label] of [
  [['query', 'p.pikelet', 'q', '--git', '.'], 'query refuses --git'],
  [['mcp', 'install', '--no-cache'], 'mcp install refuses --no-cache'],
  [['doctor', 'https://x', '--out', 'y'], 'doctor refuses --out'],
]) {
  const parsed = parseArgs(argv);
  const command = argv[0] === 'mcp' && argv[1] === 'install' ? 'mcp install' : argv[0];
  check(`${label} (the flag parses, so the command check is what refuses it)`,
    Object.keys(parsed.flags).some((f) => !COMMAND_FLAGS[command].includes(f)));
}
const { main } = await import('../packages/pikelet/src/cli.mjs');
let refused = '';
try { await main(['node', 'pikelet', 'query', 'p.pikelet', 'q', '--git', '.']); } catch (err) { refused = err.message; }
check('main refuses a flag the command does not take', /query does not take --git/.test(refused), refused);

console.log('cli surface: MCP tools');
const tools = toolDefinitions(new Map([['docs', {}], ['journal', { journal: true }]]));
const toolRow = (name) => row(mcpDoc, name);
for (const tool of tools) {
  const params = Object.keys(tool.inputSchema.properties || {});
  if (['write_note', 'latest'].includes(tool.name)) {
    check(`${tool.name} is named as experimental`, new RegExp(`experimental tools[^.]*\`${tool.name}\``).test(mcpDoc));
    continue;
  }
  const line = toolRow(tool.name);
  const documented = line ? new Set([...cells(line)[2].matchAll(/`([a-z]+)`/g)].map((m) => m[1])) : new Set();
  check(`API.md lists exactly ${tool.name}'s parameters`, line && same(documented, params), `${line}\nexpected: ${params}`);
  const required = tool.inputSchema.required || [];
  for (const r of required) check(`${tool.name}: ${r} is documented as required`, new RegExp(`\`${r}\` \\([^)]*required`).test(line || ''));
}
check('API.md names no tool the server lacks',
  [...mcpDoc.matchAll(/^\| `([a-z_]+)` \|/gm)].every((m) => tools.some((t) => t.name === m[1])));

console.log(`cli surface: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
