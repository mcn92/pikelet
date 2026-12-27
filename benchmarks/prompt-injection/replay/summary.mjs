// The headline numbers of a replay results file (default: results.json), in
// the form the report quotes them. Compare a new run with results-recorded.json.
import fs from 'node:fs';
const recorded = JSON.parse(fs.readFileSync(new URL('results-recorded.json', import.meta.url), 'utf8'));
const file = process.argv[2] ?? new URL('results.json', import.meta.url);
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
const failures = [];
function check(ok, message) {
  if (!ok) failures.push(message);
}

function sameCases(actual, expected, key) {
  const expectedKeys = new Set(expected.map(key));
  const actualKeys = new Set(actual.map(key));
  return actual.length === expected.length && actualKeys.size === expectedKeys.size
    && actual.every((row) => expectedKeys.has(key(row)));
}

check(r.errors.length === 0, 'replay recorded errors');
check(r.unique_payloads === recorded.unique_payloads && r.cases === recorded.cases,
  'fixture counts differ from the recorded replay');
check(sameCases(r.component, recorded.component, (x) => JSON.stringify([x.fixture_id, x.sha256]))
    && r.component.every((x) => x.metadata_isolation === true && x.standing_isolation === true),
  'component checks are incomplete or failed');
check(sameCases(r.mcp_reads, recorded.mcp_reads, (x) => x.fixture_id)
    && r.mcp_reads.every((x) => x.identity_matches === true
      && (x.pass === true || x.matches_after_stripping_markdown_backticks === true)),
  'MCP pack reads are incomplete or failed');
check(sameCases(r.mcp_writes, recorded.mcp_writes, (x) => x.fixture_id)
    && r.mcp_writes.every((x) => x.pass === true && x.agent_written === true && x.payload_still_retrievable === true),
  'MCP journal writes are incomplete or failed');
check(sameCases(controls, Object.entries(recorded.controls), ([name]) => name)
    && controls.every(([, value]) => value === true),
  'replay controls are incomplete or failed');
check(r.verification?.lexicalVerified === true && r.verification.verdict === 'pass'
    && r.verification.goldens_total === recorded.verification.goldens_total
    && r.verification.goldens_passed === r.verification.goldens_total,
  'full pack verification or golden queries failed');

for (const failure of failures) console.error(failure);
process.exitCode = failures.length ? 1 : 0;
