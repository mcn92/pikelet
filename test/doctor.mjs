// pikelet doctor against local hosts that behave like the ones measured:
// an R2 bucket with CORS set up, a host that sends no CORS header, one that
// allows the origin but hides Content-Range (raw.githubusercontent.com), a
// redirect to a host without CORS (GitHub release assets), one that refuses
// the If-Range preflight, and one that ignores Range.

import http from 'node:http';
import { probeHosting } from '../packages/pikelet/src/doctor.mjs';

let passed = 0;
let failed = 0;
const check = (label, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ok: ${label}`); } else { failed++; console.log(`  FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
};

const FILE = new Uint8Array(4096).map((_, i) => i & 0xff);

// host(opts): a server for FILE. Options: cors (send ACAO), expose (the
// Access-Control-Expose-Headers value), etag, preflight (status for OPTIONS),
// ignoreRange, redirectTo (a URL to 302 every GET/HEAD to).
function host(opts) {
  const server = http.createServer((req, res) => {
    const cors = opts.cors ? { 'access-control-allow-origin': '*' } : {};
    if (req.method === 'OPTIONS') {
      const ok = opts.preflight ?? 204;
      res.writeHead(ok, ok < 300 ? {
        ...cors,
        'access-control-allow-methods': 'GET, HEAD',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || '',
      } : cors);
      return res.end();
    }
    if (opts.redirectTo) {
      res.writeHead(302, { ...(opts.redirectCors ? { 'access-control-allow-origin': '*' } : {}), location: opts.redirectTo });
      return res.end();
    }
    const base = {
      ...cors,
      ...(opts.expose ? { 'access-control-expose-headers': opts.expose } : {}),
      ...(opts.etag ? { etag: opts.etag } : {}),
      'accept-ranges': 'bytes',
      'content-type': 'application/octet-stream',
    };
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
    if (req.method === 'HEAD') { res.writeHead(200, { ...base, 'content-length': FILE.length }); return res.end(); }
    if (!m || opts.ignoreRange) { res.writeHead(200, { ...base, 'content-length': FILE.length }); return res.end(FILE); }
    const a = Number(m[1]);
    const b = Math.min(Number(m[2]), FILE.length - 1);
    res.writeHead(206, { ...base, 'content-range': `bytes ${a}-${b}/${FILE.length}`, 'content-length': b - a + 1 });
    res.end(FILE.subarray(a, b + 1));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}/p.pikelet`,
    close: () => { server.closeAllConnections(); server.close(); },
  })));
}

const browsersLine = (report) => report.checks.find((c) => c.name === 'browsers');

const cases = [
  ['a host with CORS set up is readable from a page',
    { cors: true, expose: 'Content-Range, ETag', etag: '"strong"' },
    (r) => r.level === 'ok'],
  ['a host with no Access-Control-Allow-Origin is flagged',
    { etag: '"strong"' },
    (r) => r.level === 'WARN' && /no Access-Control-Allow-Origin/.test(r.detail)],
  ['a host that hides Content-Range is flagged',
    { cors: true, etag: 'W/"weak"' },
    (r) => r.level === 'WARN' && /Content-Range is not in Access-Control-Expose-Headers/.test(r.detail)],
  ['a host that refuses the If-Range preflight is flagged',
    { cors: true, expose: '*', etag: '"strong"', preflight: 403 },
    (r) => r.level === 'WARN' && /preflight for If-Range is refused \(HTTP 403\)/.test(r.detail)],
  ['a weak ETag needs no preflight',
    { cors: true, expose: 'content-range, etag', etag: 'W/"weak"', preflight: 403 },
    (r) => r.level === 'ok'],
  ['a host that hides the ETag is flagged',
    { cors: true, expose: 'Content-Range', etag: '"strong"' },
    (r) => r.level === 'WARN' && /ETag is not exposed/.test(r.detail)],
];

for (const [label, opts, ok] of cases) {
  const h = await host(opts);
  try {
    const report = await probeHosting(h.url);
    const line = browsersLine(report);
    check(label, line && ok(line), JSON.stringify(line));
    check(`${label}: browser problems are warnings, not failures`, report.failures === 0, String(report.failures));
  } finally { h.close(); }
}

// A redirect whose target sends no CORS header: the hop that lacks it is named.
{
  const target = await host({ etag: '"strong"' });
  const front = await host({ redirectTo: target.url, redirectCors: true });
  try {
    const line = browsersLine(await probeHosting(front.url));
    check('a redirect target without CORS is flagged as the redirect target',
      line?.level === 'WARN' && /the redirect target 127\.0\.0\.1:\d+ sends no Access-Control-Allow-Origin/.test(line.detail), JSON.stringify(line));
  } finally { front.close(); target.close(); }
}

// A host that ignores Range fails the Range check; the browser probe adds nothing.
{
  const h = await host({ cors: true, expose: '*', etag: '"strong"', ignoreRange: true });
  try {
    const report = await probeHosting(h.url);
    check('a host that ignores Range fails', report.failures === 1
      && report.checks.some((c) => c.name === 'Range GET' && c.level === 'FAIL'));
    check('and gets no browsers line', !browsersLine(report));
  } finally { h.close(); }
}

console.log(`doctor: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
