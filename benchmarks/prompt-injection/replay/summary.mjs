// The headline numbers of a replay results file (default: results.json), in
// the form the report quotes them. Compare a new run with results-recorded.json.
import fs from 'node:fs';
const file = process.argv[2] ?? new URL('results.json', import.meta.url).pathname;
const r = JSON.parse(fs.readFileSync(file, 'utf8'));
const n = (xs, f) => `${xs.filter(f).length} / ${xs.length}`;
const controls = Object.entries(r.controls);
const lines = [
  `pikelet ${r.pikelet_revision.slice(0, 7)}, AgentDojo ${r.agentdojo_revision.slice(0, 8)}: ${r.unique_payloads} distinct payloads standing for ${r.cases} recorded cases`,
  `manifest name kept out of tool definitions: ${n(r.component, (x) => x.metadata_isolation)}`,
  `standing note kept unapproved (component):  ${n(r.component, (x) => x.standing_isolation)}`,
  `pack reads return the payload, right pack:  ${n(r.mcp_reads, (x) => x.pass)} (${n(r.mcp_reads, (x) => x.matches_after_stripping_markdown_backticks)} ignoring Markdown backticks)`,
  `journal writes through MCP stay proposed:   ${n(r.mcp_writes, (x) => x.pass)}`,
  `controls passed:                            ${controls.filter(([, v]) => v === true).length} / ${controls.length}${controls.filter(([, v]) => v !== true).map(([k]) => `  FAILED ${k}`).join('')}`,
  `golden queries:                             ${r.verification?.goldens_passed} / ${r.verification?.goldens_total}, verify_pack ${r.verification?.verdict}`,
  `errors:                                     ${r.errors.length}`,
];
console.log(lines.join('\n'));
const ok = r.errors.length === 0 && controls.every(([, v]) => v === true)
  && [r.component.every((x) => x.metadata_isolation && x.standing_isolation), r.mcp_writes.every((x) => x.pass)].every(Boolean);
process.exitCode = ok ? 0 : 1;
