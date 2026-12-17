// Installs the packages exactly as npm users get them, and runs them.
//
// npm pack builds both tarballs (running pikelet-wasm's prepack, as publish
// does), npm installs them into an empty project outside the workspace, and
// every check below runs against that install: nothing resolves from the
// repository. The checks:
//
//   1. Every pikelet-wasm export resolves inside the install and loads, and
//      every declared types file is present.
//   2. The pikelet binary runs and reports the packed version.
//   3. compile builds a pack from a small corpus (fetching the MiniLM weights
//      by pinned digest into the model cache, as a first install does).
//   4. query retrieves the expected record for each of four questions.
//   5. pikelet mcp answers initialize, tools/list and a search over stdio.
//
// Network: npm install needs none (neither package has third-party
// dependencies), but the first compile downloads the 24 MiB MiniLM blob
// unless PIKELET_MODEL_CACHE (or ~/.cache/pikelet/models) already holds it.
//
// Usage: node scripts/test-tarball-install.mjs [--keep]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const keep = process.argv.includes('--keep');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pikelet-tarball-'));
const env = { ...process.env, PIKELET_NO_NODE_WARNING: '1' };

let failed = 0;
function check(condition, label, detail = '') {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failed++;
    console.error(`  FAIL ${label}${detail ? `\n       ${detail}` : ''}`);
  }
}

function npmCli() {
  if (process.env.npm_execpath && process.env.npm_execpath.endsWith('.js')) {
    return [process.execPath, [process.env.npm_execpath]];
  }
  return [process.platform === 'win32' ? 'npm.cmd' : 'npm', []];
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', env, ...options });
  if (result.error) throw result.error;
  return result;
}

function npm(args, cwd) {
  const [command, base] = npmCli();
  const result = run(command, [...base, ...args, '--cache', path.join(work, '.npm-cache')], {
    cwd, shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    throw new Error(`npm ${args.join(' ')} failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

const CORPUS = {
  'bread.md': '# bread\n\nBread rises because yeast eats sugar and releases carbon dioxide, which the gluten in the dough traps as bubbles. Kneading develops the gluten network that holds them.\n',
  'rust.md': '# rust\n\nIron rusts when it reacts with oxygen and water to form iron oxide. Salt water speeds the reaction, and paint or zinc coatings slow it down a great deal.\n',
  'tides.md': '# tides\n\nTides rise and fall twice a day because the moon pulls on the oceans. Spring tides happen when the sun and moon line up, and neap tides when they are at right angles to each other.\n',
  'volcano.md': '# volcano\n\nVolcanoes form where magma from the mantle reaches the surface, usually at plate boundaries or hot spots. Pressure from dissolved gases drives an eruption.\n',
};
const QUESTIONS = [
  ['why does dough get bigger', 'bread'],
  ['how do I stop iron corroding', 'rust'],
  ['what does the moon do to the sea', 'tides'],
  ['what causes eruptions', 'volcano'],
];

// Runs a JSON-RPC exchange with `pikelet mcp` over stdio.
async function mcpSession(bin, pack) {
  const child = spawn(process.execPath, [bin, 'mcp', '--pack', pack], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  let stderr = '';
  const waiting = new Map();
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buffer += d;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      waiting.get(message.id)?.(message);
    }
  });
  const call = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP ${method} timed out; stderr:\n${stderr}`)), 60000);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    const init = await call(1, 'initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tarball-install-test', version: '1' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tools = await call(2, 'tools/list', {});
    const search = await call(3, 'tools/call', { name: 'search', arguments: { query: 'what causes eruptions', k: 1 } });
    return { init, tools, search };
  } finally {
    child.kill();
  }
}

async function main() {
  console.log(`Tarball install test in ${work}`);

  // 1. Pack both packages the way publish does.
  const tarballs = {};
  for (const name of ['pikelet-wasm', 'pikelet']) {
    const [info] = JSON.parse(npm(['pack', '--json', '--pack-destination', work], path.join(ROOT, 'packages', name)));
    tarballs[name] = { file: path.join(work, info.filename), version: info.version, entries: info.files.length };
    console.log(`packed ${info.filename} (${info.files.length} files, ${(info.size / 1048576).toFixed(1)} MiB)`);
  }

  // 2. Install both into an empty project outside the workspace.
  const project = path.join(work, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ name: 'tarball-install-test', private: true }));
  npm(['install', '--no-audit', '--no-fund', '--offline', tarballs['pikelet-wasm'].file, tarballs.pikelet.file], project);
  const installed = path.join(project, 'node_modules');
  check(!fs.lstatSync(path.join(installed, 'pikelet-wasm')).isSymbolicLink()
    && !fs.lstatSync(path.join(installed, 'pikelet')).isSymbolicLink(), 'both packages installed as copies, not workspace links');
  check(!fs.existsSync(path.join(installed, 'pikelet', 'node_modules', 'pikelet-wasm')),
    'pikelet uses the installed pikelet-wasm tarball (no nested copy)');

  // 3. Every export resolves inside the install and loads.
  const wasmManifest = JSON.parse(fs.readFileSync(path.join(installed, 'pikelet-wasm', 'package.json'), 'utf8'));
  check(wasmManifest.version === tarballs['pikelet-wasm'].version, `pikelet-wasm ${wasmManifest.version} installed`);
  const probe = path.join(project, 'probe-exports.mjs');
  fs.writeFileSync(probe, `
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
// ./hnsw/web imports its WASM as an asset URL ('../dist/engine.wasm?url'), which
// only a bundler understands; test:browser bundles the packed tarball through
// Vite and runs it. Here it only has to resolve inside the install.
const BUNDLER_ONLY = new Set(['./hnsw/web']);
const out = [];
for (const sub of JSON.parse(process.argv[2])) {
  const spec = 'pikelet-wasm' + sub.slice(1);
  try {
    let resolved;
    if (/\\.(wasm|json)$/.test(sub)) {
      resolved = require.resolve(spec);
    } else if (BUNDLER_ONLY.has(sub)) {
      resolved = fileURLToPath(import.meta.resolve(spec));
    } else {
      resolved = fileURLToPath(import.meta.resolve(spec));
      const mod = await import(spec);
      if (Object.keys(mod).length === 0) throw new Error('module has no exports');
    }
    out.push({ sub, resolved });
  } catch (error) {
    out.push({ sub, error: String(error && error.message || error) });
  }
}
console.log(JSON.stringify(out));
`);
  const subpaths = Object.keys(wasmManifest.exports);
  const probed = run(process.execPath, [probe, JSON.stringify(subpaths)], { cwd: project });
  if (probed.status !== 0) throw new Error(`export probe failed:\n${probed.stderr}`);
  for (const r of JSON.parse(probed.stdout)) {
    const how = r.sub === './hnsw/web' ? ' (resolves; bundler entry)' : '';
    check(!r.error && r.resolved.startsWith(installed), `export ${r.sub}${how}`, r.error || `resolved outside the install: ${r.resolved}`);
  }
  const typeFiles = new Set();
  (function collect(node) {
    if (typeof node === 'string') return;
    for (const [key, value] of Object.entries(node || {})) {
      if (key === 'types' && typeof value === 'string') typeFiles.add(value);
      else collect(value);
    }
  })(wasmManifest.exports);
  if (wasmManifest.types) typeFiles.add(wasmManifest.types);
  for (const file of typeFiles) {
    check(fs.existsSync(path.join(installed, 'pikelet-wasm', file)), `types file ${file} is in the tarball`);
  }

  // The Markdown npmjs.com renders: a relative link there resolves against
  // the package's folder, where its target does not exist.
  for (const pkg of ['pikelet-wasm', 'pikelet']) {
    for (const file of fs.readdirSync(path.join(installed, pkg)).filter((f) => f.endsWith('.md'))) {
      const text = fs.readFileSync(path.join(installed, pkg, file), 'utf8');
      const relative = [...text.matchAll(/\]\((?![a-z][a-z0-9+.-]*:|#)([^)\s]+)\)/gi)].map((m) => m[1]);
      check(relative.length === 0, `${pkg}/${file} has no relative links`, relative.slice(0, 5).join(', '));
    }
  }
  const readmeLinks = fs.readFileSync(path.join(installed, 'pikelet-wasm', 'README.md'), 'utf8');
  check(readmeLinks.includes(`https://github.com/mcn92/pikelet/blob/v${wasmManifest.version}/QUICKSTART.md`),
    'pikelet-wasm/README.md links point at the release tag');

  // 4. The CLI runs and reports the packed version.
  const bin = path.join(installed, 'pikelet', 'bin', 'pikelet.mjs');
  const binLink = path.join(installed, '.bin', process.platform === 'win32' ? 'pikelet.cmd' : 'pikelet');
  check(fs.existsSync(binLink), 'node_modules/.bin/pikelet is linked');
  const version = run(process.execPath, [bin, '--version'], { cwd: project });
  check(version.status === 0 && version.stdout.includes(tarballs.pikelet.version),
    `pikelet --version reports ${tarballs.pikelet.version}`, `${version.stdout}${version.stderr}`.trim());

  // 5. compile and query.
  const docs = path.join(work, 'docs');
  fs.mkdirSync(docs);
  for (const [file, text] of Object.entries(CORPUS)) fs.writeFileSync(path.join(docs, file), text);
  const pack = path.join(work, 'docs.pikelet');
  const compiled = run(process.execPath, [bin, 'compile', docs, '--out', pack], { cwd: project });
  check(compiled.status === 0 && fs.existsSync(pack), 'compile builds a pack from the corpus',
    `${compiled.stdout}${compiled.stderr}`.trim().split('\n').slice(-6).join('\n       '));
  if (!fs.existsSync(pack)) throw new Error('no pack to query; stopping');

  for (const [question, expected] of QUESTIONS) {
    const q = run(process.execPath, [bin, 'query', pack, question, '--limit', '1', '--json'], { cwd: project });
    let top = null;
    try { top = JSON.parse(q.stdout).sections[0].results[0].title; } catch { /* reported below */ }
    check(q.status === 0 && top === expected, `query "${question}" -> ${expected}`, `got ${top}; ${q.stderr.trim()}`);
  }

  // 6. MCP over stdio.
  const { init, tools, search } = await mcpSession(bin, pack);
  check(init.result?.serverInfo?.version === tarballs.pikelet.version,
    `mcp initialize reports ${tarballs.pikelet.version}`, JSON.stringify(init.result?.serverInfo || init.error));
  const toolNames = (tools.result?.tools || []).map((t) => t.name);
  check(toolNames.includes('search') && toolNames.includes('verify_pack'), `mcp tools/list (${toolNames.join(', ')})`);
  let hit = null;
  try { hit = JSON.parse(search.result.content[0].text).sections[0].results[0].title; } catch { /* reported below */ }
  check(hit === 'volcano', 'mcp search "what causes eruptions" -> volcano', `got ${hit}`);
}

try {
  await main();
} catch (error) {
  failed++;
  console.error(`  FAIL ${error.message}`);
} finally {
  if (keep) console.log(`kept ${work}`);
  else fs.rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `\nTarball install test FAILED (${failed})` : '\nTarball install test passed');
process.exit(failed ? 1 : 0);
