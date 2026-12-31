// httpRangeSource in Chromium, Firefox and WebKit, reading a file on another
// origin, as a page reading a pack from a bucket does:
//
//   - reads cost no CORS preflight (If-Range, which the source leaves out by
//     default, costs one per read; the same reads with ifRange: true are the
//     control that the count below can see one)
//   - a file replaced mid-session is refused with ARTIFACT_CHANGED, whether
//     the new one is the same size or shorter
//
// Under CI every engine is required; locally an engine that cannot launch is
// skipped, as in test/browser_smoke.js.

import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium, firefox, webkit } = createRequire(import.meta.url)('playwright');
// Bundled, as a page would load it: the errors module it imports is CommonJS.
const [{ output: [{ code: bundle }] }] = await build({
  configFile: false,
  logLevel: 'error',
  build: { write: false, lib: { entry: path.join(ROOT, 'packages/pikelet-wasm/complete/sources.mjs'), formats: ['es'] } },
});
const READS = 12;
const SIZE = 64 * 1024;

const V1 = Buffer.alloc(SIZE, 1);
const V2 = Buffer.alloc(SIZE, 2);
let file;
let options;
let conditional;
const bucket = http.createServer((req, res) => {
  const cors = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'Accept-Ranges, Content-Length, Content-Range, ETag' };
  if (req.method === 'OPTIONS') {
    options++;
    res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET, HEAD', 'access-control-allow-headers': 'range, if-range', 'access-control-max-age': '3600' });
    return res.end();
  }
  const base = { ...cors, etag: file.etag, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=31536000, immutable', 'content-type': 'application/octet-stream' };
  if (req.method === 'HEAD') { res.writeHead(200, { ...base, 'content-length': file.bytes.length }); return res.end(); }
  if (req.headers['if-range']) conditional++;
  const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
  if (!m || (req.headers['if-range'] && req.headers['if-range'] !== file.etag)) {
    res.writeHead(200, { ...base, 'content-length': file.bytes.length });
    return res.end(file.bytes);
  }
  const from = Number(m[1]);
  if (from >= file.bytes.length) { res.writeHead(416, { ...base, 'content-range': `bytes */${file.bytes.length}` }); return res.end(); }
  const to = Math.min(Number(m[2]), file.bytes.length - 1);
  res.writeHead(206, { ...base, 'content-range': `bytes ${from}-${to}/${file.bytes.length}`, 'content-length': to - from + 1 });
  return res.end(file.bytes.subarray(from, to + 1));
});

const site = http.createServer((req, res) => {
  if (req.url === '/sources.mjs') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(bundle); }
  if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><title>range</title>'); }
  res.writeHead(404);
  return res.end();
});
const listen = async (server) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
};
const bucketOrigin = await listen(bucket);
const siteOrigin = await listen(site);

let failed = 0;
const skipped = [];
let files = 0;
for (const [name, engine] of Object.entries({ chromium, firefox, webkit })) {
  let browser;
  try {
    browser = await engine.launch({ headless: true });
  } catch (err) {
    const why = err.message.split('\n')[0];
    if (process.env.CI) { console.log(`  ${name}: FAIL cannot launch (${why})`); failed++; } else { console.log(`  ${name}: skipped (${why})`); skipped.push(name); }
    continue;
  }
  const problems = [];
  const expect = (label, ok, detail) => { if (!ok) problems.push(`${label} (${detail})`); };
  try {
    const page = await browser.newPage();
    await page.goto(siteOrigin);
    // Opens a source, reads READS ranges, then reads once more after swap().
    const session = async (sourceOptions, replacement) => {
      file = { bytes: V1, etag: '"v1"' };
      options = 0;
      conditional = 0;
      const url = `${bucketOrigin}/pack-${files++}.pikelet`;
      const first = await page.evaluate(async ({ url, sourceOptions, reads }) => {
        const { httpRangeSource } = await import('/sources.mjs');
        globalThis.source = httpRangeSource(url, sourceOptions);
        await globalThis.source.init();
        const parts = await Promise.all(Array.from({ length: reads }, (_, i) => globalThis.source.read(i * 64, 64)));
        return parts.every((b) => b.length === 64 && b.every((x) => x === 1));
      }, { url, sourceOptions, reads: READS });
      const seen = { ok: first, options, conditional };
      if (replacement) {
        file = replacement;
        seen.after = await page.evaluate((at) => globalThis.source.read(at, 64)
          .then((b) => `read ${b.length} bytes`, (e) => e.code || e.message), SIZE - 64);
      }
      return seen;
    };
    const plain = await session({}, { bytes: V2, etag: '"v2"' });
    expect('reads return the right bytes', plain.ok, 'default options');
    expect('reads cost no preflight', plain.options === 0 && plain.conditional === 0, `${plain.options} preflights, ${plain.conditional} If-Range`);
    expect('a replaced file is refused', plain.after === 'ARTIFACT_CHANGED', plain.after);
    const short = await session({}, { bytes: V2.subarray(0, 4096), etag: '"v2"' });
    expect('a shorter replacement is refused', short.after === 'ARTIFACT_CHANGED', short.after);
    const control = await session({ ifRange: true }, { bytes: V2, etag: '"v2"' });
    expect('control: ifRange costs one preflight per read', control.ok && control.options === READS && control.conditional === READS, `${control.options} preflights, ${control.conditional} If-Range`);
    expect('control: a replaced file is refused', control.after === 'ARTIFACT_CHANGED', control.after);
  } catch (err) {
    problems.push(err.message.split('\n')[0]);
  } finally {
    await browser.close();
  }
  if (problems.length) { console.log(`  ${name}: FAIL ${problems.join('; ')}`); failed++; } else {
    console.log(`  ${name}: passed (${READS} cross-origin reads, 0 preflights; ${READS} with ifRange; replaced files refused)`);
  }
}
bucket.closeAllConnections(); bucket.close();
site.closeAllConnections(); site.close();
if (failed) {
  console.log(`Browser range test failed (${failed} engine(s))`);
  process.exit(1);
}
console.log(skipped.length ? `Browser range test passed (skipped ${skipped.join(', ')})` : 'Browser range test passed (all 3 engines)');
