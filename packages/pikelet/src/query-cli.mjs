// pikelet query <pack> <question>: search a pack from the terminal and print
// what an MCP agent would receive, as readable text or (--json) verbatim.

import { CliError, parsePositiveInt } from './common.mjs';
import { printLine } from './terminal-text.mjs';

const MAX_K = 20;

export async function runQueryCommand(positionals, flags) {
  const [pack, ...words] = positionals;
  const question = words.join(' ').trim();
  if (!pack || !question) {
    throw new CliError('Usage: pikelet query <pack> "<question>"\nNext: run pikelet query --help');
  }
  const k = flags.limit === undefined ? 5 : parsePositiveInt(flags.limit, '--limit');
  if (k > MAX_K) throw new CliError(`--limit must be ${MAX_K} or less`);

  const { queryOnce } = await import('./mcp.mjs');
  const { loadCompleteModules, plainHttpWarning } = await import('./common.mjs');
  const { nodeFetch } = await import('pikelet-wasm/complete/node-fetch.mjs');
  const { reader } = await loadCompleteModules();
  const warning = plainHttpWarning(pack.replace(/#[0-9a-f]{64}$/i, ''));
  if (warning) process.stderr.write(`${warning}\n`);
  let out;
  try {
    out = await queryOnce(pack, question, {
      k,
      openPack: (location, options = {}) => reader.openPack(location, {
        ...options,
        httpRangeSource: (url, sourceOptions = {}) => reader.httpRangeSource(url, { fetch: nodeFetch, ...sourceOptions }),
      }),
      blobCache: typeof reader.diskBlobCache === 'function' ? reader.diskBlobCache() : null,
      // One query, then exit: staging the WASM scan kernel (an engine load
      // of ~0.2 s, waited on at close) would cost more than it saves on a
      // single scan. The MCP server, which serves many, keeps it.
      readerOptions: { sketchScanner: false },
    });
  } catch (err) {
    throw new CliError(err?.message || String(err));
  }
  if (flags.json) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  printLine(formatSearch(out, { verbose: !!flags.verbose }));
}

// Results print in ranked order. Distance is vector similarity alone, and the
// hybrid ranking also weighs keyword matches, so the printed distances are
// not always ascending; they show only with --verbose.
export function formatSearch(out, { verbose = false } = {}) {
  const lines = [];
  for (const section of out.sections) {
    if (lines.length) lines.push('');
    lines.push(`${section.pack}: ${section.results.length} result${section.results.length === 1 ? '' : 's'}`);
    section.results.forEach((r, i) => {
      const heading = [r.title, ...(r.headingPath || []).filter((h) => h !== r.title)].filter(Boolean).join(' › ');
      const source = r.source ? `${r.source}${r.anchor && !String(r.source).includes('#') ? `#${r.anchor}` : ''}` : null;
      lines.push('');
      lines.push(`${i + 1}. ${heading || `record ${r.id}`}`);
      const distance = verbose && typeof r.distance === 'number' ? `distance ${r.distance.toFixed(3)}` : null;
      const where = [source, distance].filter(Boolean).join(' · ');
      if (where) lines.push(`   ${where}`);
      // A chunk's text opens with its own heading, already printed above.
      const last = [r.title, ...(r.headingPath || [])].filter(Boolean).pop();
      let text = String(r.text ?? '').replace(/\s+/g, ' ').trim();
      if (last && text.startsWith(`${last} `)) text = text.slice(last.length + 1);
      if (text) lines.push(`   ${text.length > 280 ? `${text.slice(0, 279)}…` : text}`);
    });
    const uncovered = section.grounding?.uncovered;
    if (Array.isArray(uncovered) && uncovered.length) {
      lines.push('');
      lines.push(`Question words the best passage lacks: ${uncovered.join(', ')}`);
    }
  }
  return lines.join('\n');
}
