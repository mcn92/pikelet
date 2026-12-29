// pikelet CLI: argument parsing, help, and the compile command. The work
// happens in the sibling modules (see the module map in README / each file
// header).

import fs from 'node:fs/promises';
import fssync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, CliError, modelCacheDir, parsePositiveInt } from './common.mjs';
import { buildAssets } from './build.mjs';
import { PINNED_ENCODERS, resolvePinnedEncoderWeights } from './complete-build.mjs';
import { gitRepoName } from './git-source.mjs';

export async function main(argv) {
  const parsed = parseArgs(argv.slice(2));
  // Help is answered before any command runs, so `mcp --help` prints help
  // instead of complaining that no pack was given. A bare `pikelet` prints
  // the overview.
  const wantsHelp = parsed.flags.help || parsed.flags.h || parsed.positionals.includes('-h');
  if (parsed.positionals[0] === 'help' || wantsHelp) {
    const named = parsed.positionals[0] === 'help' ? parsed.positionals[1] : parsed.positionals[0];
    printHelp(named);
    return;
  }
  if (parsed.flags.version) {
    const { CLI_VERSION } = await import('./common.mjs');
    console.log(CLI_VERSION);
    return;
  }
  if (parsed.positionals.length === 0 && Object.keys(parsed.flags).length === 0) {
    printHelp();
    return;
  }
  // An unrecognised command is a mistake: name the nearest one.
  const command = parsed.positionals[0];
  if (command === undefined) {
    throw new CliError(`No command given\n\n${HELP_OVERVIEW}`);
  }
  if (command !== undefined && !COMMANDS.includes(command)) {
    const guess = closestCommand(command);
    throw new CliError(`Unknown command "${command}"${guess ? `. Did you mean "${guess}"?` : ''}\n\n${HELP_OVERVIEW}`);
  }
  const flagSet = command === 'mcp' && parsed.positionals[1] === 'install' ? 'mcp install' : command;
  for (const name of Object.keys(parsed.flags)) {
    if (!ANY_COMMAND_FLAGS.has(name) && !COMMAND_FLAGS[flagSet].includes(name)) {
      throw new CliError(`${flagSet} does not take --${name}\nNext: run pikelet ${command} --help for its flags`);
    }
  }
  if (command === 'query') {
    const { runQueryCommand } = await import('./query-cli.mjs');
    await runQueryCommand(parsed.positionals.slice(1), parsed.flags);
    return;
  }
  if (parsed.positionals[0] === 'doctor') {
    const { runDoctor } = await import('./doctor.mjs');
    const report = await runDoctor(parsed.positionals[1]);
    if (report.failures) {
      throw Object.assign(new Error('doctor found failing hosting checks'), { exitCode: 1 });
    }
    return;
  }
  if (parsed.positionals[0] === 'append') {
    const { appendLayer } = await import('./append.mjs');
    await appendLayer(parsed.flags);
    return;
  }
  if (parsed.positionals[0] === 'compact') {
    const { compactChain } = await import('./compact.mjs');
    await compactChain(parsed.flags);
    return;
  }
  if (parsed.positionals[0] === 'rebase') {
    const { rebaseLayer } = await import('./compact.mjs');
    await rebaseLayer(parsed.flags);
    return;
  }
  if (parsed.positionals[0] === 'journal') {
    const { runJournalCommand } = await import('./journal-cli.mjs');
    await runJournalCommand(parsed.positionals.slice(1), parsed.flags);
    return;
  }
  if (parsed.positionals[0] === 'guard') {
    const { runGuardCommand } = await import('./guard-cli.mjs');
    await runGuardCommand(parsed.positionals.slice(1), parsed.flags);
    return;
  }
  if (parsed.positionals[0] === 'mcp') {
    const { runMcpServer, loadShelf, installMcpConfig, anchorServerPaths } = await import('./mcp.mjs');
    const { loadCompleteModules, CLI_VERSION, plainHttpWarning } = await import('./common.mjs');
    const warnInsecure = (location) => {
      const warning = plainHttpWarning(location);
      if (warning) process.stderr.write(`${warning}\n`);
    };
    const { nodeFetch } = await import('pikelet-wasm/complete/node-fetch.mjs');
    // Positional pack paths (and URLs, optionally `#sha256`-pinned)
    // compose with repeated --pack; --shelf mounts a static pack listing.
    const positionalPacks = parsed.positionals.slice(1).filter((p) => p !== 'install');
    const packPaths = [...(parsed.flags.pack || []), ...positionalPacks];
    if (parsed.positionals[1] === 'install') {
      const written = await installMcpConfig({
        packPaths,
        shelf: parsed.flags.shelf,
        journal: parsed.flags.journal,
        client: parsed.flags.client || 'claude-code',
        serverName: parsed.flags['server-name'] || 'knowledge-packs',
        force: parsed.flags.force === true,
        version: CLI_VERSION,
      });
      console.log(`Wrote MCP server "${written.serverName}" to ${written.configPath}`);
      console.log(written.hint);
      return;
    }
    const anchored = anchorServerPaths({ packPaths, shelf: parsed.flags.shelf, journal: parsed.flags.journal });
    packPaths.splice(0, packPaths.length, ...anchored.packPaths);
    if (anchored.shelf) {
      warnInsecure(anchored.shelf);
      packPaths.push(...await loadShelf(anchored.shelf));
    }
    const { reader } = await loadCompleteModules();
    // diskBlobCache comes from the reader's Node entry; a pikelet-wasm that
    // predates it simply mounts uncached.
    const blobCache = parsed.flags['no-cache'] || typeof reader.diskBlobCache !== 'function'
      ? null
      : reader.diskBlobCache();
    await runMcpServer({
      packPaths,
      journal: anchored.journal ?? null,
      // Every URL a mount reads, a walked parent's included, comes through
      // this source, so each plain-http one is warned about. Pack bytes never
      // pass through Node fetch's response decoder.
      openPack: (location, options = {}) => reader.openPack(location, {
        ...options,
        httpRangeSource: (url, sourceOptions = {}) => {
          warnInsecure(url);
          return reader.httpRangeSource(url, { fetch: nodeFetch, ...sourceOptions });
        },
      }),
      serverVersion: CLI_VERSION,
      blobCache,
    });
    return;
  }
  if (command === 'compile') {
    // `compile ./docs` is `compile --source ./docs`.
    const rest = parsed.positionals.slice(1);
    if (rest.length > 1) throw new CliError(`compile takes one source, got ${rest.length}: ${rest.join(' ')}`);
    if (rest.length === 1) {
      if (parsed.flags.source !== undefined || parsed.flags.git !== undefined || parsed.flags.conversations !== undefined) {
        throw new CliError(`compile got the source ${rest[0]} and a --source, --git or --conversations flag; give one`);
      }
      parsed.flags.source = rest[0];
    }
    await compileArtifact(parsed.flags);
    return;
  }
}

// `pikelet --help` is a short overview; `pikelet <command> --help` (or
// `pikelet help <command>`) prints that command's usage and options.
const HELP_OVERVIEW = `pikelet: compile documents into one searchable .pikelet file, and give it
to an AI agent.

Get started:
  pikelet compile ./docs --out docs.pikelet
  pikelet query docs.pikelet "how do I install it"
  pikelet mcp install --pack docs.pikelet        # add it to Claude Code

Commands:
  compile   Build a .pikelet from a folder, a website, git history or chat exports
  query     Search a pack from the terminal
  mcp       Serve packs to an MCP client; 'mcp install' writes the client config
  append    Add, remove or replace records as a small layer on top of a pack
  compact   Fold a layered pack back into one file
  rebase    Move a layer onto a different base
  journal   Create, read and review an agent's private journal (experimental)
  guard     Check an agent's tool calls against what the user asked for (experimental)
  doctor    Check that a web host serves packs correctly

Run 'pikelet <command> --help' for a command's options, and
'pikelet --version' for the version.`;

export const COMMANDS = ['compile', 'query', 'mcp', 'append', 'compact', 'rebase', 'journal', 'guard', 'doctor', 'help'];

// The flags each command takes (API.md section 6). A flag another command
// takes is refused here rather than ignored: `query --git .` used to run and
// drop --git without a word. --help, -h and --version are taken everywhere.
export const COMMAND_FLAGS = {
  compile: ['source', 'out', 'name', 'license', 'force', 'verbose', 'include', 'exclude', 'include-url', 'exclude-url',
    'max-pages', 'git', 'git-rev', 'conversations', 'golden-queries', 'sentence-windows',
    'encoder-model', 'encoder-weights', 'encoder-vocab', 'encoder-pooling', 'encoder-query-prefix', 'encoder-passage-prefix'],
  query: ['limit', 'verbose', 'json'],
  mcp: ['pack', 'shelf', 'journal', 'no-cache'],
  'mcp install': ['pack', 'shelf', 'journal', 'client', 'server-name', 'force'],
  append: ['parent', 'source', 'remove', 'supersede', 'out', 'parent-locator', 'max-depth', 'assert-ingest', 'force',
    'include', 'exclude', 'max-pages'],
  compact: ['head', 'out', 'force'],
  rebase: ['layer', 'onto', 'old-parent', 'on-conflict', 'on-foreign', 'out', 'parent-locator', 'force'],
  journal: ['force', 'review-all', 'kind', 'tag', 'limit', 'approve', 'decline'],
  guard: ['policy', 'journal', 'yes'],
  doctor: [],
};
const ANY_COMMAND_FLAGS = new Set(['help', 'h', 'version']);

// Edit distance of at most 2 to a known command, for "Did you mean".
function closestCommand(word) {
  const distance = (a, b) => {
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      for (let j = 1; j <= b.length; j++) {
        row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      }
      prev = row;
    }
    return prev[b.length];
  };
  let best = null;
  let bestDistance = 3;
  for (const command of COMMANDS) {
    const d = distance(String(word).toLowerCase(), command);
    if (d < bestDistance) { best = command; bestDistance = d; }
  }
  return best;
}

const LAYER_TEXT = `append, compact and rebase work on layered chains (LAYERED_PROFILE.md).
append writes a small layer on top of a pack: new records from --source,
tombstones from --remove (one id per flag), and replacements from
--supersede <oldId>=<path>, which retires oldId in favour of the record
ingested from that source path. --parent names the chain base-first, or
just its head, whose ancestors are found by locator. --max-depth caps the
chain depth. compact folds a
chain into one fresh base, keeping the base's name, license and the tests
that still pass, and re-measuring its rerank depth. rebase moves a layer onto a different head, replaying only what
that layer itself did; its original parent is found by the layer's locator
or named with --old-parent. Every chain-member flag (--parent, --head,
--onto, --old-parent, --layer) takes '#<sha256>' to pin that member's
manifest identity. A new layer records where its parent lives, as
--parent-locator <relative path> or, by default, the parent's path relative
to --out when the parent is a local file under the output directory.`;

const HELP = {
  query: `Usage:
  pikelet query <pack> "<question>" [--limit <n>] [--verbose] [--json]

Searches a pack and prints the passages an MCP agent would get for the same
question, best first: each result's title, source and text, then the
question's words the best-matching passage lacks. <pack> is a .pikelet
file, an HTTP(S) URL (range-read, not downloaded), or either with
'#<sha256>' to pin the identity. A layer is searched as its whole chain.

Options:
  --limit <n>   Results to show (default 5, at most 20)
  --verbose     Also print each result's vector distance (lower is closer).
                The ranking also weighs keyword matches, so these are not
                always ascending.
  --json        Print the search tool's JSON response unchanged`,
  compile: `Usage:
  pikelet compile <path|url> --out docs.pikelet
  pikelet compile --source <path|url> --out docs.pikelet
  pikelet compile --git <repo> [--git-rev <rev|range>] --out history.pikelet
  pikelet compile --conversations <file|folder> --out conversations.pikelet

compile builds a complete kind-3 .pikelet artifact from the source and stops:
no project, no Worker, no Cloudflare. The file carries the corpus, index,
inline MiniLM query encoder, and up to 24 golden queries, each verified at
build time to retrieve its source, that verify_pack replays; open it with
pikelet-wasm/complete on any runtime. --golden-queries <file> supplies
questions you wrote (JSON-lines, one {text, expectId} or {text,
expectTitle} object per line), embedded ahead of the generated ones; one that
does not retrieve its source is reported by compile and by verify_pack.
compile also takes --source, --out, --name, --max-pages, --include,
--exclude, --force (overwrite the output file), and --encoder-model/
--encoder-weights/--encoder-vocab/--encoder-pooling/--encoder-query-prefix/
--encoder-passage-prefix to swap the packaged MiniLM-L6 encoder for
BAAI/bge-small-en-v1.5 (built in) or another BERT-shaped one built the same
way (see examples/one-file-search/encoder-spike/export_encoder_blob.py),
which must match MiniLM-L6's shape (384 hidden / 6 layers / 12 heads / 1536
FFN / 30522 vocab) exactly.

compile --git <repo> builds a pack from a repository's commit history instead
of files: one record per commit (subject, message, date, author, files
changed), merges excluded, cited by the commit's GitHub URL when origin is on
GitHub and by its sha otherwise. --git-rev limits it to a revision or range
(default HEAD, e.g. v0.9.0..HEAD); the pack is named <repo>-history unless
--name is given.

compile --conversations <file|folder> builds a pack from past chats: one
record per exchange (a prompt and the reply to it), oldest first. It reads
Claude Code session transcripts (*.jsonl, e.g. a folder under
~/.claude/projects) and the conversations.json in a Claude.ai or ChatGPT data
export, detected by shape; a folder is searched for all of them. Only what
was said is kept: tool calls, tool output and reasoning are dropped, and
common credential shapes (API keys, tokens, private keys, password=...) and
email addresses are redacted. Redaction is pattern-based, a best effort and
not a guarantee: a conversation pack is private by default, so keep it that
way. The pack is named conversations unless --name is given.

Options:
  --source <path|url>   Folder, file or website to compile (or give it as
                        the first argument)
  --out <file>          Output path (default search.pikelet)
  --name <name>         Pack name (default: the folder, file or host name;
                        <repo>-history for --git, conversations for
                        --conversations)
  --license <spdx>      License of the compiled content, recorded in the
                        pack; packs meant for redistribution should carry one
  --force               Overwrite the output file
  --verbose             Also print build internals: index sizes, the rerank
                        sweep and how many generated golden queries verified
  --include <glob>      Folder include glob, repeatable
  --exclude <glob>      Folder exclude glob, repeatable
  --include-url <pat>   URL-path include pattern ('*' wildcard), repeatable
  --exclude-url <pat>   URL-path exclude pattern ('*' wildcard), repeatable;
                        aggregate pages like mdBook's print.html are always
                        excluded
  --max-pages <n>       URL crawl cap (default 500). A crawl reads the
                        seed's path and below (start at the site root
                        for all of it), follows robots.txt, and waits
                        250 ms between requests
  --git <repo>          Build from a repository's commit history
  --git-rev <rev|range> With --git: revision or range (default HEAD)
  --conversations <file|folder>
                        Build from Claude Code, Claude.ai or ChatGPT
                        conversation exports (experimental)
  --golden-queries <file>
                        Your own questions (JSON-lines), embedded as golden
                        queries; one that fails is reported, not dropped
  --sentence-windows <n>
                        Also index every run of n consecutive sentences of
                        each chunk (2 recommended), so a one-sentence answer
                        is not averaged away by the rest of its chunk. Results
                        are still whole chunks. Costs roughly 8x the index
                        rows and build time; the pack cannot be extended
                        with append. Experimental.

Encoder:
  --encoder-model <id>  the query and passage encoder (default:
                        sentence-transformers/all-MiniLM-L6-v2).
                        BAAI/bge-small-en-v1.5 is built in: its pinned
                        weights (36 MiB) download on first use, and its
                        query prefix applies unless --encoder-query-prefix
                        is given. Any other model needs --encoder-weights
                        and must match the kernel's 6-layer shape (see
                        export_encoder_blob.py's --model check).
  --encoder-weights <f> path to a weight blob exported by
                        export_encoder_blob.py for --encoder-model.
                        Required with any model that is not built in.
  --encoder-vocab <f>   path to a WordPiece vocab.txt, if
                        different from the packaged bert-base-uncased table
                        (default: the packaged vocab.txt)
  --encoder-pooling mean|cls
                        mean (default) averages every token's
                        final hidden state; cls uses the [CLS] token (e.g.
                        Snowflake arctic-embed models). Must match how
                        --encoder-weights was exported. cls only pools the
                        first 512-token window of a longer document.
  --encoder-query-prefix <s>
                        text prepended to every query before
                        embedding (default: none; for BAAI/bge-small-en-v1.5
                        its retrieval instruction; "" turns it off). Some
                        fine-tunes need one
                        — e.g. Snowflake arctic-embed models require
                        "Represent this sentence for searching relevant
                        passages: " on queries and nothing on passages, or
                        they silently lose the retrieval quality they were
                        trained for. Check --encoder-model's model card.
  --encoder-passage-prefix <s>
                        text prepended to every indexed
                        passage before embedding (default: none)`,
  mcp: `Usage:
  pikelet mcp --pack <file-or-url> [--pack ... | --shelf <file-or-url>] [--journal <name|dir>] [--no-cache]
  pikelet mcp install --pack <file-or-url> [--journal <name|dir>] [--client claude-code|claude-desktop]

mcp serves knowledge packs over the Model Context Protocol on stdio, so an
MCP client (Claude Code, Claude Desktop, an agent framework) can attach
them as a retrieval tool: search (per-pack results with provenance,
distances and the question words the best passage lacks), list_packs (names
+ immutable identities for citation pinning), get_record, verify_pack
(runs the golden queries stored inside the pack). --pack takes a local file or an
HTTP(S) URL — URL packs are range-read, never downloaded whole — and
either form takes '#<sha256>' to pin the manifest identity (mismatches
refuse to serve). --shelf mounts every pack on a static packs.json listing
(see packs/README.md). mcp install writes the MCP client config instead of
running the server (--server-name names the entry, --force replaces it).

A URL pack's two largest mount reads, the resident index prefix and the
query encoder, are cached on disk under their sha256 in
~/.cache/pikelet/blobs ($PIKELET_CACHE_DIR or $XDG_CACHE_HOME moves it; 2 GiB,
least recently used evicted first), so a later process mounting the same
pack reads them locally. The verified pieces queries read (rows, records,
digest pages) are kept too, in logs capped at 64 MiB. Every hit is
hash-checked before use. --no-cache turns it off.

--journal (experimental) mounts a private journal the agent may write to (docs/agent-journal.md):
write_note appends a note (handoff, decision, dead-end, measurement, summary,
todo, preference) as an immutable layer, and latest lists notes newest first.
Every other pack stays read-only. A bare name lives in ~/.pikelet/journals/;
journal init creates one (one seed record), journal list prints its
notes, journal compact folds its layers into one base (writes do this on
their own every 8 notes). An agent's standing note is a proposal until
journal review --approve puts it in force; journal remove deletes a note's
text from the journal's files and keeps its id. In a journal created with
--review-all, agents can read no note at all until you approve it.`,
  append: `Usage:
  pikelet append --parent <file|url> [--parent ...] [--source <path|url> ...]
                 [--remove <id> ...] [--supersede <id>=<path> ...] --out layer.pikelet
                 [--include <glob> ...] [--exclude <glob> ...] [--max-pages <n>]
                 [--parent-locator <path>] [--max-depth <n>] [--force]

${LAYER_TEXT}`,
  compact: `Usage:
  pikelet compact --head <base> [--head <layer> ...] --out compacted.pikelet [--force]

${LAYER_TEXT}`,
  rebase: `Usage:
  pikelet rebase --layer <file> --onto <base> [--onto <layer> ...] --out rebased.pikelet
                 [--old-parent <file> ...] [--on-conflict refuse|skip|keep-both]
                 [--on-foreign refuse|drop] [--parent-locator <path>] [--force]

${LAYER_TEXT}`,
  journal: `Usage:
  pikelet journal init <name|dir> [--review-all] [--force]
  pikelet journal list <name|dir> [--kind <kind>] [--tag <tag>] [--limit <n>]
  pikelet journal review <name|dir> [--approve <id> ...] [--decline <id> ...]
  pikelet journal remove <name|dir> <id>
  pikelet journal compact <name|dir>

--journal (experimental) mounts a private journal the agent may write to (docs/agent-journal.md):
write_note appends a note (handoff, decision, dead-end, measurement, summary,
todo, preference) as an immutable layer, and latest lists notes newest first.
Every other pack stays read-only. A bare name lives in ~/.pikelet/journals/;
journal init creates one (one seed record), journal list prints its
notes, journal compact folds its layers into one base (writes do this on
their own every 8 notes). An agent's standing note is a proposal until
journal review --approve puts it in force; journal remove deletes a note's
text from the journal's files and keeps its id. In a journal created with
--review-all, agents can read no note at all until you approve it.`,
  guard: `Usage:
  pikelet guard hook [--policy <file>] [--journal <name|dir>]
  pikelet guard check [--policy <file>] [--journal <name|dir>]
  pikelet guard grant <file> [--yes]
  pikelet guard grants
  pikelet guard revoke <id>

(experimental) Checks a tool call against a policy you wrote and the words of
your own request, with no model (docs/agent-guard.md). hook answers Claude
Code's UserPromptSubmit and PreToolUse hooks: a call you did not ask for, or
with a recipient, amount or path you did not state, needs your approval. check
reads {"prompt", "call": {"tool", "args"}} on stdin and prints the decision.
--journal lets notes you approved supply wording, never a destination.
grant approves a bounded task once: which tools, which arguments, how often
and for how long. grants lists the ones in force; revoke ends one early.`,
  doctor: `Usage:
  pikelet doctor <url>

Probes how a web host serves a pack: Range requests and 206 responses,
cache-key ranges, HTTP/2, ETag, round-trip time, and whether a web page
on another origin can read it (CORS). Exits 1 when a check fails; a CORS
problem is a warning, since Node and MCP are unaffected.`,
};

function printHelp(command) {
  console.log(HELP[command] ?? HELP_OVERVIEW);
}

export const BOOLEAN_FLAGS = new Set([
  'force', 'verbose', 'review-all',
  // guard grant
  'yes',
  'help', 'h', 'version',
  // query
  'json',
  // mcp: skip the on-disk cache of URL packs' committed regions.
  'no-cache',
]);

// Every flag that takes a value. An unregistered flag is refused rather than
// guessed at: guessing that it takes a value swallowed the next argument
// (`mcp --no-resolve-parents pack.pikelet` ate the pack path and mounted
// nothing), and guessing boolean would silently ignore a typo.
export const VALUE_FLAGS = new Set([
  'name', 'source', 'out', 'license',
  'include', 'exclude', 'include-url', 'exclude-url', 'max-pages',
  'golden-queries', 'git', 'git-rev', 'conversations', 'sentence-windows',
  'encoder-model', 'encoder-vocab', 'encoder-weights', 'encoder-pooling',
  'encoder-query-prefix', 'encoder-passage-prefix',
  // mcp
  'pack', 'shelf', 'client', 'server-name', 'journal',
  // append / compact / rebase (LAYERED_PROFILE.md 6)
  'parent', 'parent-locator', 'layer', 'remove', 'supersede', 'on-conflict', 'on-foreign',
  'assert-ingest', 'max-depth', 'head', 'onto', 'old-parent',
  // guard
  'policy',
  // journal
  'kind', 'tag', 'limit', 'approve', 'decline',
]);

// Flags removed in 0.17 with the fitted matchQuality model, refused with what
// replaced them rather than as unknown. Checked before a flag is read, so a
// removed boolean never swallows the next argument.
const REMOVED_FLAGS = new Map([
  ['calibration', 'packs no longer carry a matchQuality calibration'],
  ['skip-calibration', 'compile has not fitted a calibration since 0.15, so there is nothing to skip'],
  ['calibration-queries', 'it is now --golden-queries'],
  ['allow-drift', 'chains are no longer drift-gated, so append needs no override'],
  ['reader-drift-limit', 'chains are no longer drift-gated'],
  ['no-refit', 'compact has nothing to refit'],
]);

export function parseArgs(args) {
  const flags = {};
  // Flags that may appear more than once collect into an array. A flag that is
  // repeatable in spirit but missing here silently keeps only the LAST value,
  // which for append's --remove would drop deletions without a word.
  //
  // `source` collects like these, then collapses back to a string below for
  // every command but append: compile reads it as a string
  // (`new URL(flags.source)`, `path.resolve(..., flags.source)`), while append
  // takes several. Leaving it out of this set kept only the last --source.
  const repeated = new Set(['include', 'exclude', 'include-url', 'exclude-url', 'pack', 'source',
    'remove', 'supersede', 'approve', 'decline',
    // compact takes a chain, listed base-first, so --head repeats.
    'head', 'parent',
    // rebase (6.2) names two chains: the new head and the layer's ORIGINAL
    // parent, each base-first.
    'onto', 'old-parent']);
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    // -h and -v are the only short options. Any other single-dash word was
    // taken as a positional and ignored: `compile -o x.pikelet` wrote
    // search.pikelet.
    if (arg === '-h') { flags.help = true; continue; }
    if (arg === '-v') { flags.version = true; continue; }
    if (/^-[^-]/.test(arg)) {
      throw new CliError(`Unknown option ${arg}: pikelet's flags take two dashes${arg.length === 2 ? '' : ` (--${arg.slice(1)})`}\nNext: run pikelet --help for the flags each command takes`);
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    // --name=value is --name value.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    if (REMOVED_FLAGS.has(name)) {
      throw new CliError(`--${name} was removed in pikelet 0.17: ${REMOVED_FLAGS.get(name)}`);
    }
    // Boolean flags take no value. A flag missing here silently swallows the
    // NEXT argument as its value: `--force --out x` would set force="--out"
    // and leave --out unset.
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) throw new CliError(`--${name} takes no value`);
      flags[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) throw new CliError(`Unknown flag --${name}\nNext: run pikelet --help for the flags each command takes`);
    if (inline === undefined && i + 1 >= args.length) throw new CliError(`Missing value for --${name}`);
    const value = inline === undefined ? args[++i] : inline;
    if (repeated.has(name)) {
      if (!flags[name]) flags[name] = [];
      flags[name].push(value);
    } else {
      flags[name] = value;
    }
  }
  if (flags.source && positionals[0] !== 'append') {
    if (flags.source.length > 1) {
      throw new CliError(`--source may be given once${positionals[0] ? ` for ${positionals[0]}` : ''}; `
        + `got ${flags.source.length}`);
    }
    flags.source = flags.source[0];
  }
  return { flags, positionals };
}

const INLINE_ENCODER_DIR = fileURLToPath(new URL('./inline-encoder/', import.meta.url));
function defaultInlineWeightsPath() {
  const packaged = path.join(INLINE_ENCODER_DIR, 'encoder-weights.bin');
  if (fssync.existsSync(packaged)) return packaged;
  return path.join(modelCacheDir(), 'all-MiniLM-L6-v2', 'encoder-weights.bin');
}

// summary: false leaves out the Compiled/Next lines, for callers (journal
// init) that write to a staging path the user never sees.
export async function compileArtifact(flags, { summary = true } = {}) {
  const sources = ['source', 'git', 'conversations'].filter((f) => flags[f] !== undefined);
  if (sources.length > 1) throw new CliError(`compile takes one of --source, --git or --conversations, got --${sources.join(' and --')}`);
  if (!sources.length) throw new CliError('compile requires --source <path|url>, --git <repo> or --conversations <file|folder>');
  if (flags['git-rev'] && !flags.git) throw new CliError('--git-rev requires --git');
  const sentenceWindowSize = flags['sentence-windows'] === undefined ? 0 : parsePositiveInt(flags['sentence-windows'], '--sentence-windows');
  if (sentenceWindowSize > 8) throw new CliError('--sentence-windows must be 8 or less (2 is the measured default)');
  const sourceFilters = ['include', 'exclude', 'include-url', 'exclude-url', 'max-pages'].filter((f) => flags[f] !== undefined);
  if (flags.git && sourceFilters.length) {
    throw new CliError('--include, --exclude, --include-url, --exclude-url and --max-pages filter --source; --git takes --git-rev');
  }
  if (flags.conversations && sourceFilters.length) {
    throw new CliError('--include, --exclude, --include-url, --exclude-url and --max-pages filter --source, not --conversations');
  }
  const goldenQueries = flags['golden-queries'];
  // A pinned encoder (PINNED_ENCODERS) brings its own weights pin, kernel
  // layout, licence and query prefix. Any other non-default encoder needs
  // its own weights: the packaged encoder-weights.bin is MiniLM-L6's blob
  // specifically, and the only kind of mismatch that fails loudly is a
  // wrong-sized blob (dim/vocab mismatch) — same-shaped weights from a
  // different model would load and silently produce wrong embeddings.
  // --encoder-pooling has no default dependency on --encoder-model (a
  // differently-pooled export of the packaged model is valid), so it's not
  // required here.
  const pinned = flags['encoder-model'] ? PINNED_ENCODERS[flags['encoder-model']] || null : null;
  if (flags['encoder-model'] && !pinned && !flags['encoder-weights']) {
    throw new CliError(`--encoder-model ${flags['encoder-model']} requires --encoder-weights (and --encoder-vocab if the `
      + 'vocabulary differs from the packaged bert-base-uncased WordPiece table): the packaged '
      + 'encoder-weights.bin is compiled from sentence-transformers/all-MiniLM-L6-v2 specifically. '
      + `Encoders with pinned weights, downloaded on first use: ${Object.keys(PINNED_ENCODERS).join(', ')}.`);
  }
  const encoderPooling = flags['encoder-pooling'] || 'mean';
  if (!['mean', 'cls'].includes(encoderPooling)) {
    throw new CliError(`--encoder-pooling must be mean or cls, got ${encoderPooling}`);
  }
  const outPath = path.resolve(process.cwd(), flags.out || 'search.pikelet');
  if (fssync.existsSync(outPath) && !flags.force) {
    throw new CliError(`Output file already exists: ${outPath}\nNext: rerun with --force or choose --out`);
  }
  const isGit = !!flags.git;
  const isConversations = !!flags.conversations;
  const isUrl = !isGit && !isConversations && /^https?:\/\//i.test(flags.source);
  if (!isGit && !isConversations) assertSourceFilterFlags(flags, isUrl);
  const sourcePath = !isGit && !isConversations && !isUrl ? path.resolve(process.cwd(), flags.source) : null;
  const singleFile = sourcePath !== null && fssync.existsSync(sourcePath) && !fssync.statSync(sourcePath).isDirectory();
  if (singleFile && (flags.include || flags.exclude)) {
    throw new CliError('--include/--exclude filter a folder; the source is a single file');
  }
  const name = flags.name
    || (isGit ? `${await gitRepoName(path.resolve(process.cwd(), flags.git))}-history`
      : isConversations ? 'conversations'
      : isUrl ? new URL(flags.source).hostname
      : singleFile ? path.basename(sourcePath).replace(/\.[^.]+$/, '') : path.basename(sourcePath));
  // A pinned encoder's blob is downloaded into the model cache on first use
  // and checked against its digest on every compile.
  const weightsPath = flags['encoder-weights']
    ? path.resolve(process.cwd(), flags['encoder-weights'])
    : pinned
      ? await resolvePinnedEncoderWeights(pinned.model, (msg) => console.log(msg))
      : defaultInlineWeightsPath();
  // A given --encoder-query-prefix wins, even when empty; otherwise a pinned
  // encoder's own query prefix applies.
  const queryPrefix = flags['encoder-query-prefix'] !== undefined
    ? flags['encoder-query-prefix']
    : pinned?.queryPrefix || '';
  const config = {
    version: 1,
    name,
    // Recorded in the artifact manifest (corpus.provenance.license) and
    // surfaced by mcp list_packs; packs meant for redistribution should
    // carry one.
    ...(flags.license ? { license: String(flags.license) } : {}),
    source: isGit
      ? { type: 'git', path: path.resolve(process.cwd(), flags.git), ...(flags['git-rev'] ? { rev: flags['git-rev'] } : {}) }
      : isConversations
      ? { type: 'conversations', path: path.resolve(process.cwd(), flags.conversations) }
      : isUrl
      ? {
          type: 'url',
          url: flags.source,
          maxPages: parsePositiveInt(flags['max-pages'] || '500', '--max-pages'),
          ...(flags['include-url'] ? { includeUrl: flags['include-url'] } : {}),
          ...(flags['exclude-url'] ? { excludeUrl: flags['exclude-url'] } : {}),
        }
      : {
          type: 'folder',
          path: path.resolve(process.cwd(), flags.source),
          include: flags.include || ['**/*.{md,mdx,html,txt}'],
          exclude: flags.exclude || ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**'],
        },
    chunking: { ...DEFAULT_CONFIG.chunking },
    embedding: {
      mode: 'inline-transformer',
      dims: 384,
      // MiniLM-L6 needs no prefix. Some fine-tunes do — e.g. Snowflake's
      // arctic-embed family requires an asymmetric query prefix
      // ("Represent this sentence for searching relevant passages: ")
      // with no passage prefix; skipping it doesn't error, it just quietly
      // forfeits the retrieval quality the fine-tune was trained for; the
      // query() reader reads this from the declaration automatically, so
      // setting it here is sufficient.
      prefixPolicy: {
        passage: flags['encoder-passage-prefix'] || '',
        query: queryPrefix,
      },
      pooling: encoderPooling,
      normalize: true,
    },
    index: { ...DEFAULT_CONFIG.index, ...(sentenceWindowSize ? { sentenceWindows: sentenceWindowSize } : {}) },
    runtime: {
      mode: 'complete',
      profile: 'kind3',
      storage: 'bundled',
      fileName: path.basename(outPath),
      // --golden-queries: the author's own questions, embedded as golden
      // queries ahead of the generated ones (goldens.mjs). Resolved to an
      // absolute path here: compile's projectDir is a temp directory
      // deleted at the end of this function, and loadGoldenQueries
      // resolves a relative path against it.
      ...(goldenQueries !== undefined
        ? { goldenQueries: path.resolve(process.cwd(), goldenQueries) }
        : {}),
      inlineEncoder: {
        vocabPath: flags['encoder-vocab']
          ? path.resolve(process.cwd(), flags['encoder-vocab'])
          : path.join(INLINE_ENCODER_DIR, 'vocab.txt'),
        weightsPath,
        model: flags['encoder-model'] || 'sentence-transformers/all-MiniLM-L6-v2',
        maxTokens: 512,
        // The kernel layout the blob fills, and the licence the declaration
        // records; without these the declaration describes MiniLM-L6.
        ...(pinned ? { layout: pinned.layout, license: pinned.license } : {}),
      },
    },
    validation: { ...DEFAULT_CONFIG.validation },
  };
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pikelet-compile-'));
  // Embeddings are saved beside the output as they finish, so a build that
  // fails after embedding (or is stopped) resumes from them; removed once
  // the pack is written.
  const { checkpointPathFor } = await import('./embed-checkpoint.mjs');
  const checkpointPath = checkpointPathFor(outPath);
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  try {
    let manifest;
    try {
      manifest = await buildAssets(tmpDir, config, { verbose: !!flags.verbose, checkpointPath });
      // copyFile, not rename: os.tmpdir() and the output may be different mounts.
      await fs.copyFile(path.join(tmpDir, 'assets', config.runtime.fileName), outPath);
    } catch (error) {
      if (fssync.existsSync(checkpointPath) && error && typeof error.message === 'string') {
        error.message += `\nEmbeddings computed so far are saved in ${displayPath(checkpointPath)}; run the same command again to reuse them.`;
      }
      throw error;
    }
    await fs.rm(checkpointPath, { force: true });
    if (!summary) return;
    // The pack is named as the user would type it from here.
    const shown = displayPath(outPath);
    console.log(`Compiled ${shown}`);
    console.log(`  ${(manifest.artifact.bytes / 1024 / 1024).toFixed(2)} MiB, ${manifest.chunkCount} records, identity ${manifest.artifact.identity}`);
    const steps = [
      [`pikelet query ${shown} "a question"`, 'search it here'],
      [`pikelet mcp install --pack ${shown}`, 'give it to Claude Code'],
    ];
    const width = Math.max(...steps.map(([command]) => command.length));
    console.log('Next:');
    for (const [command, what] of steps) console.log(`  ${command.padEnd(width)}   ${what}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function displayPath(file) {
  const rel = path.relative(process.cwd(), file);
  const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
  return /[\s"'$`\\]/.test(shown) ? JSON.stringify(shown) : shown;
}

// --include/--exclude are filesystem globs over a folder source;
// --include-url/--exclude-url are '*'-wildcard URL-path patterns over a
// crawl. Passing one family against the other source type used to be
// silently ignored; erroring guarantees no filter ever no-ops.
function assertSourceFilterFlags(flags, isUrl) {
  if (isUrl && (flags.include || flags.exclude)) {
    throw new CliError("--include/--exclude are folder globs and do not apply to a URL source; use --include-url/--exclude-url ('*'-wildcard URL path patterns, e.g. --exclude-url '*/print.html')");
  }
  if (!isUrl && (flags['include-url'] || flags['exclude-url'])) {
    throw new CliError('--include-url/--exclude-url apply only to a URL source; use --include/--exclude folder globs');
  }
}

export { fetchInlineEncoderWeights } from './complete-build.mjs';
export { CliError } from './common.mjs';
