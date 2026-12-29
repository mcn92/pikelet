# pikelet

The Pikelet CLI: compile a corpus into one `.pikelet` knowledge pack, search
it, serve packs to LLMs over MCP, update packs in place, and certify hosting.
(Formerly `pancake`; see docs/history.md. Packs that still carry a
`pancake-complete` profile string do not open since 0.17; recompile them.)

The 15-second version — compile a folder or a live site into one file:

```bash
npx pikelet compile --source ./docs --out search.pikelet
# or point it at a site:
npx pikelet compile --source https://docs.helix-editor.com --out search.pikelet
```

Search it from the terminal, give it to an agent, or open it from code:

```bash
npx pikelet query search.pikelet "how do I remap keys"
npx pikelet mcp install --pack search.pikelet --client claude-code
```

```js
import { openPack } from 'pikelet-wasm';
const search = await openPack('search.pikelet');
const out = await search.query('how do I remap keys', { k: 5 });
// out.results (each with its distance), out.grounding.uncovered
```

The file carries the corpus records, a sketch vector index, a BM25 keyword
index, the inline query encoder, and the golden queries it was verified
against — no service, no model host, no vector database. A query returns
the nearest passages and lists the question's words the best of them lacks
(`grounding.uncovered`), so an off-domain question shows up as one whose
words the passages don't contain.

## Installing

`npx pikelet` needs no install. To install it, use `npm install -g pikelet`:
the CLI and `pikelet-wasm` are its only two packages, with no native code and
no transitive dependencies. The CLI requires Node 22.23.4+, 24.22.1+ or 26.12.1+: earlier releases ship a
fetch that decompresses any response a server labels with a
`Content-Encoding`, and 18.x, 20.x, 23.x and 25.x are end-of-life with no
fix. The CLI warns on start under any other version. `npx pikelet` lists the commands,
`npx pikelet <command> --help` gives one command's options, and
`npx pikelet --version` prints the version. Flags take two dashes and
either `--out x` or `--out=x`; an unknown command, a flag the command does
not take (even one another command takes) or a single-dash option other
than `-h` and `-v` is refused with an error rather than ignored.

[API.md](https://github.com/mcn92/pikelet/blob/main/API.md) (sections 6
and 7) lists the commands, flags, environment variables and MCP tool fields
that are supported and which are experimental: the journal,
`--conversations`, `--sentence-windows` and `--assert-ingest`.

| command | what it does |
| --- | --- |
| `compile` | build a `.pikelet` from a folder, a file, a website, git history or chat exports |
| `query` | search a pack from the terminal |
| `mcp` | serve packs to an MCP client; `mcp install` writes the client's config |
| `append`, `compact`, `rebase` | update a pack with a small layer, fold layers back into one file, move a layer |
| `journal` | create and read an agent's private, writable journal (experimental) |
| `doctor` | check that a web host serves packs correctly |

## Compiling a pack

```bash
npx pikelet compile ./docs --out search.pikelet
```

`compile` accepts `--source` (folder, single file or URL, or the first
argument), `--git <repo>` (commit history, with `--git-rev`) or
`--conversations <file|folder>` (Claude Code, Claude.ai or ChatGPT exports),
plus `--out`, `--name` (corpus name recorded in the artifact), `--license`
and `--force` to overwrite the output file. Folder sources take
`--include`/`--exclude` filesystem globs; URL sources take `--max-pages` and
`--include-url`/`--exclude-url` (URL-path patterns with `*` as the
wildcard — mixing the two families is an error, not a silent no-op), and
aggregate pages like mdBook's `print.html` are excluded by default so a
book's content is not crawled twice.

Ingestion is section-aware: Markdown/MDX parses into its heading
structure (code fences respected, `{#custom-id}` heading ids honored,
Docusaurus `NN-` route prefixes mapped) and HTML crawls section on
`h1`–`h6` with the page's own `id` anchors, so a section stays one chunk
when it fits and every result carries `headingPath` and `anchor` — deep
links to the exact section, not the page.

Passage embedding runs locally through the same inline encoder the artifact
carries (the ~24 MiB MiniLM weight blob is fetched once, digest-pinned, when
the package copy is absent — registry installs ship without it), on a worker
pool sized to your cores: about one chunk a second per core (828 chunks
took 110 seconds on 8 cores). Each worker holds its own kernel and weight copy, so the pool
trades a few hundred MB of build-time memory for the near-linear speedup;
`PIKELET_EMBED_WORKERS` overrides the pool size (0 forces sequential).
Embeddings are saved as they finish to `<out>.embeddings-checkpoint`
beside the output, so a compile that stops or fails after embedding can be
rerun with the same command: it reuses every embedding whose chunk text is
unchanged, writes the same pack, and removes the file when it succeeds.

Every pack also carries a BM25 keyword index (a few hundred KiB at docs
scale), and queries run hybrid: keyword matches join the vector rerank as
candidates — so exact identifiers, config options and title lookups land
even when embedding similarity alone would miss them — and the final order
fuses the two rankings by reciprocal rank. `query()` also takes
`retrieval: 'vector' | 'lexical'` for measurement.

`--sentence-windows 2` also indexes every pair of consecutive sentences in
each chunk, as extra vectors that point back to that chunk. A chunk's single
vector averages everything it says, so a question answered by one sentence
can lose to a chunk that is merely about the same thing; a window keeps that
sentence close to the question. Results, citations and the corpus are still
whole chunks — only the index has more rows (spec `COMPLETE_PROFILE.md`
3.9). Measured on a 3,742-chunk docs corpus (a public project's docs, 51 judged
questions): vector-only nDCG@10 rose from 0.551 to 0.595 and hybrid from
0.592 to 0.600, at about 9.4 index rows per chunk — the file grew from 31.9
to 47.2 MiB, an HTTP mount from 1.3 to 4.5 MiB, and a query from about
1.1 to 1.4 MiB, 49 to 111 ms (32 to 80 ms on a local file). Build time
grows with the row count. A windowed pack cannot be extended with
`append` yet.

A build is deterministic: the same inputs, encoder and CLI version give
the same bytes and the same identity. A pack records no build time
unless you set `SOURCE_DATE_EPOCH` (whole seconds since 1970, the
[reproducible-builds](https://reproducible-builds.org/docs/source-date-epoch/)
convention); then it records that time as the evaluation's
`generatedAt`, and the build is still reproducible.

Every pack carries up to 24 golden queries that `verify_pack` replays
against the shipped bytes. `compile` generates them from the corpus (title
templates such as "what is <title>", and runs of a chunk's content words)
and keeps each only when the finished pack returns its source in the top
10. `--golden-queries <file.jsonl>` adds your own, one
`{"text": ..., "expectTitle": ...}` (or `"expectId"`) per line; they come
first and are always carried: one that does not retrieve its page is
logged, and `verify_pack` then reports `fail`. (Only an `expectId` outside
the corpus, or a question past the 24th, is logged and left out.) `compact`
carries the base's golden queries the same way, dropping only those whose
record was removed.

`compile` does not judge whether a pack covers a question. Through 0.14.0
it fitted a relevance verdict (`matchQuality`) at build time; measured on
a broad corpus and against agents it did not help, and 0.17 removed it
everywhere ([docs/calibration.md](https://github.com/mcn92/pikelet/blob/main/docs/calibration.md)). A query
returns `grounding` instead. `--calibration`, `--calibration-queries` and
`--skip-calibration` are refused with a note on what replaced them
(`--golden-queries` replaces `--calibration-queries`).

### Encoders

The default encoder is `sentence-transformers/all-MiniLM-L6-v2` (384
dimensions, Apache-2.0). One other is built in:

```bash
npx pikelet compile ./docs --encoder-model BAAI/bge-small-en-v1.5 --out search.pikelet
```

Its pinned u8 weights (36 MiB, MIT) download into the model cache on first
use and are checked against their digest on every compile
(`~/.cache/pikelet/models`; `PIKELET_MODEL_CACHE` moves it,
`PIKELET_BGE_WEIGHTS_URL` names a mirror). Queries get BGE's retrieval
prefix ("Represent this sentence for searching relevant passages: ")
unless `--encoder-query-prefix` is given; `""` turns it off. BGE-small packs
are about 11.5 MiB larger (36 MiB of weights against 24) and embed queries
about three times slower, and
retrieve better on larger corpora: hybrid nDCG@10 0.744 against MiniLM's
0.546 on BEIR TREC-COVID, 0.400 against 0.374 on FiQA. The reader fuses a
BGE pack's keyword and vector rankings with lexical weight 0.25 (0.5 for
MiniLM), measured on the same sets.

Any other model needs `--encoder-weights` (a blob from
`examples/one-file-search/encoder-spike/export_encoder_blob.py`) and must
match MiniLM-L6's shape (384 hidden / 6 layers / 12 heads / 1536 FFN /
30522 vocab); `--encoder-vocab`, `--encoder-pooling mean|cls` and
`--encoder-passage-prefix` describe how it was exported. Same-shaped weights
from a different model load without error and embed wrongly, so the model
card's pooling and prefixes matter.

## Searching from the terminal: `query`

```bash
npx pikelet query search.pikelet "how do I configure auth"
```

prints each result's title, source and text, best first, from what the MCP
`search` tool returns for the same question (`--json` prints that response
unchanged, `--limit <n>` sets the result count, `--verbose` adds each
distance). It takes the same pack locations as `mcp --pack`: a file, a URL,
a `#<sha256>`-pinned location, or the newest layer of a chain.

## Attaching packs to an LLM (MCP)

A compiled `.pikelet` is a portable knowledge pack: everything needed to
query the knowledge it represents — corpus, semantic and lexical indexes,
query encoder, golden queries, integrity commitments — in one
immutable file. `mcp` serves packs over the Model Context Protocol on
stdio, so any MCP client (Claude Code, Claude Desktop, agent frameworks)
can attach them as a retrieval tool with no vector database, embedding
service, or retrieval backend:

```bash
npx pikelet compile --source https://docs.astro.build --out astro.pikelet
npx pikelet mcp --pack astro.pikelet --pack team-handbook.pikelet
```

`--pack` also takes a URL — packs are range-read off dumb HTTP, never
downloaded whole. One line attaches 456k passages of Simple English
Wikipedia; mounting transfers a ~52 MiB resident slice and each question
costs ~127 range requests against the 648 MiB file:

```bash
npx pikelet mcp --pack https://github.com/mcn92/pikelet/releases/download/shelf-packs-v2/simple-wikipedia.pikelet
```

Most of a URL mount is two regions the pack commits to by sha256: the
resident index prefix and the query encoder (about 71 of 77 MiB on that
Wikipedia pack). `mcp` caches them on disk under their digests, in
`~/.cache/pikelet/blobs` (`$PIKELET_CACHE_DIR` or `$XDG_CACHE_HOME` moves
it; 2 GiB, least recently used evicted first), so the next process to
mount the same pack reads them locally: measured against the R2-hosted
copy, a fresh `mcp` process went from 80.1 MiB and 11.5 s to its first
answer down to 9.1 MiB and 6.9 s. Queries add to it: the rerank rows,
records, and digest pages a question reads are stored the same way (in
append-only logs capped at 64 MiB, oldest dropped first), so asking a
question an earlier process already asked transferred 178 KiB instead of
1.3 MiB and answered in 0.65 s instead of 1.45 s. The keyword index's lazy
reads are never cached: nothing verifies them per read. Every hit is hashed
against its digest before use, so a corrupt entry is just a refetch.
Because the keys are content digests, an entry never goes stale.
Entries include record text, so the store is owner-only (directories
0700, files 0600) whatever the umask, and its root is tightened to 0700 if
an earlier version left it open.
`--no-cache` turns it off; local files never use it. Library callers pass `diskBlobCache()` (from
`pikelet-wasm` under Node) as `openPikeletFile`'s `blobCache`.

Either form takes `#<sha256>` to pin the pack's manifest identity — a
mount that finds different bytes at that location refuses to serve. And
`--shelf <file-or-url>` mounts every pack on a static `packs.json`
listing (see `packs/README.md` in the main repo): a registry that is also
just a file. Redirecting hosts are handled the cheap way: the reader
resolves the redirect once and pins the signed target, so GitHub's
rate-limited front door is charged per mount rather than per range read
(and expired signed URLs re-resolve automatically — but if the file behind
them was replaced in the meantime, reads fail with `ARTIFACT_CHANGED`
rather than mixing bytes from two artifacts); transient CDN pressure
(429/502/503/504) is retried with backoff. A presigned URL (S3, R2, GCS)
mounts as given, since range reads from Node send the URL unchanged, and
every network read honours `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`.

Each pack mounts on its own. One that cannot mount — an unreachable host, a
refused pin, an unsupported pack — does not take the others down: they
serve, `list_packs` reports the missing one under `unavailable` with the
reason, and the server exits non-zero when it stops. A slow one does not
hold them up either: a tool call waits up to 2 s for every pack, then
serves the packs that have mounted. A search across all packs lists the
rest under `mounting`, and `list_packs` does the same until they are
ready. A call that names a pack still mounting, and `get_record` or
`verify_pack` without `pack` while one is, waits for the mounts to finish.

Instead of running the server by hand, write your MCP client's config:

```bash
npx pikelet mcp install --pack astro.pikelet --client claude-code
```

(`claude-code` writes `./.mcp.json`, `claude-desktop` the platform's
Claude Desktop config; `--server-name` names the entry, `--force`
replaces an existing one. A local pack or shelf that does not exist is
refused. For Claude Code, a file inside the project is written relative
to it, so the config can be committed; the server resolves relative
`--pack`, `--shelf` and `--journal` paths against `CLAUDE_PROJECT_DIR`,
which Claude Code sets to the project root, and against its working
directory only when that is unset. Other local paths, and all of Claude
Desktop's, are absolute. Other MCP clients run `pikelet mcp --pack ...` from their
own config.) The equivalent JSON, if you'd rather write it
yourself:

```json
{
  "mcpServers": {
    "knowledge-packs": {
      "command": "npx",
      "args": ["-y", "pikelet", "mcp", "--pack", "astro.pikelet", "--pack", "team-handbook.pikelet"]
    }
  }
}
```

The model gets four tools (six with a journal, below). `search` queries
one pack or all of them; results stay grouped per pack (distances are
only comparable within one pack's encoder and corpus) and every result carries its provenance —
pack name, the pack's immutable manifest identity (sha256), title,
heading path, anchor, and source — so an answer can cite the exact
knowledge state it was derived from, and a pinned identity means the
citation survives pack rebuilds detectably. Each result carries its
vector distance (results are in hybrid order, which also weighs keyword
matches, so distances are not always ascending), and each pack's section carries `grounding`: which of the
question's words the best of the top passages contains, and which it
lacks. An asked-for value in `grounding.uncovered` is one that passage does
not state; another passage may, so the model is told to cite only a
passage whose text states the answer. There is no relevance verdict: whether a passage answers is left
to the model reading it, and with Sonnet and Haiku a distance-based
verdict changed nothing the model did (`docs/calibration.md`). `list_packs` reports names, identities, record counts, licenses,
and each pack's sample queries; `get_record` hydrates one full chunk
(integrity-verified from the pack) by the id a search result reported.
`verify_pack` runs the tests the pack carries inside itself — golden
queries, each naming the source it must retrieve — so an agent can audit
a newly attached knowledge source with tests stored in the file it is
auditing.

Because packs are just files, they share like files: copy one to a
laptop, publish it on GitHub Releases or object storage, version it,
pin it by identity. The recipient attaches the finished object — not
30,000 documents and instructions for rebuilding your retrieval stack.
Packs `compile` builds are fully self-contained; a kind-2 pack (built by
an earlier release with a host-side encoder) is refused at mount with an
explanation. Set `compile --license <SPDX-id>` on anything
meant for redistribution — it is recorded in the pack manifest, surfaced
by `list_packs`, and result provenance carries attribution through to
answers.

### A journal the agent can write (experimental)

Every pack above is read-only to the model. A **journal** is the one
exception: a private pack an agent appends notes to while it works —
handoffs, decisions, dead ends, measurements — so that a different agent,
from any vendor, can later mount it and pick up where the work stands.

```bash
npx pikelet journal init myproject          # ~/.pikelet/journals/myproject/
npx pikelet mcp install --client claude-code --pack ./docs.pikelet --journal myproject
npx pikelet journal list myproject          # read what the agents wrote
npx pikelet journal review myproject        # approve or decline proposed standing notes
npx pikelet journal init strict --review-all  # agents can read only the notes you approve
```

With `--journal`, the server adds two tools. `write_note(kind, title,
text, tags?, repo?, sources?, standing?, supersedes?)` appends one note and
returns its citation; the server, not the model, records the time, the
client and the session. A note written with `standing: true` proposes a
ground rule (a constraint, a convention); it is in force only after you
approve it with `pikelet journal review --approve <id>`, and stays in force
until you decline it, remove it, or approve a later note that lists it in
`supersedes`. `latest(kind?, tag?, standing?, limit?)` lists notes newest
first, for orienting at the start of a session; an unfiltered call leads
with every standing note in force, so a project's ground rules do not
scroll away. `pikelet journal remove <journal> <id>` deletes a note's text
from the journal's files and leaves a stub at its id. Journal notes also come back from `search` and `get_record`,
always marked `agentWritten` and unverified.

Ordinary notes reach later sessions without review. If the sessions that
write the journal also read untrusted text, create it with `--review-all`:
then every note, handoffs included, is withheld from `latest`, `search` and
`get_record` until you approve it. The review binds agents that have only MCP
tools; an agent with a shell under your account could run the approval itself,
so deny it `pikelet journal` and the journal's directory.

`pikelet guard` (experimental) is the other half: a Claude Code hook that asks
you before a tool call uses an address, path, link or amount you did not type.
Setup, policy and limits are in
[docs/agent-guard.md](https://github.com/mcn92/pikelet/blob/main/docs/agent-guard.md).

Several sessions can share one journal. Writes queue on a lock file (a
writer waits up to 30 s for another to finish), and a running server picks
up notes and compactions from other sessions on its next tool call, without
a restart. Cite a note as `(pack, id)`: ids survive compaction. Who wrote a
note is the MCP client's own name from the protocol, never something the
model claims.

A journal lives outside your project by default and is never published
unless you move it. Its directory is kept 0700 and its files 0600 whatever
the umask, and every write tightens them again; on a filesystem without Unix
permissions (FAT, a mounted Windows drive) `pikelet` warns instead. Each note is
an immutable layer, and it folds itself back into one file every 8 notes.
See [`docs/agent-journal.md`](https://github.com/mcn92/pikelet/blob/main/docs/agent-journal.md) for the design and
what is still to come.

## Updating a pack: `append`, `compact`, `rebase`

A pack does not have to be recompiled when a few documents change.
`append` writes a small layer on top of it, and the base plus its layers
(a chain) is searched as one pack:

```bash
npx pikelet append --parent docs.pikelet --source ./changed-docs --out docs.0001.pikelet
npx pikelet append --parent docs.0001.pikelet --remove 412 --out docs.0002.pikelet
npx pikelet append --parent docs.0002.pikelet --source ./auth-v2 --supersede 87=./auth-v2/auth.md --out docs.0003.pikelet
npx pikelet mcp --pack docs.0003.pikelet
```

A layer adds records (`--source`, ingested and chunked exactly as the base
was), deletes them (`--remove <id>`, one id per flag), or replaces one
(`--supersede <oldId>=<path>` retires `oldId` in favour of the record
ingested from that file, which must come from a `--source` of the same
command and produce exactly one record). Ids are the ones search results and
`get_record` report. `--parent` names the newest member; a layer records
its parent's identity and, when the parent is a local file in the same
directory or below, its relative path (`--parent-locator` sets it
explicitly), so opening or mounting the newest layer walks down to the base,
locally or over HTTP, verifying each link. `#<sha256>` on any member flag
pins it, and pinning the newest layer pins the whole chain.

**Deleting is not redacting.** `--remove` and `--supersede` take a record
out of search, but every earlier file stays byte-for-byte as it was, so the
record's bytes are still in the chain. `get_record` serves it by id, marked
`tombstoned: true`, so that citations made before the deletion still
resolve. To actually drop the bytes, `compact` the chain into a new base and
stop publishing the old members; anyone who already has a copy of them
keeps the record.

The base's encoder carries over. `compact --head <layer> --out new.pikelet`
folds a chain into one fresh base with live records copied byte for byte.
(`--allow-drift`, `--reader-drift-limit` and `--no-refit` were removed in
0.17 with the drift gate.) `rebase --layer <file> --onto <chain> ...`
moves a layer onto a different parent, replaying only what that layer did.

`append` needs to know how the base's records were made, so new records
match them. Packs from this version of `compile` record it; for a pack
compiled earlier, `append` stops and prints the declaration to pass with
`--assert-ingest`. Shelves can list a chain's members as a `lineage` so a
mount does not have to walk locators. The format is specified in
`LAYERED_PROFILE.md` in the main repo.

## Checking a host: `doctor`

Range-read packs depend on transport properties that hosts get wrong
silently, and the symptom is "the demo is slow", not an error. Before (or
after) publishing a `.pikelet`, probe the URL it is served from:

```bash
npx pikelet doctor https://example.com/search/search.pikelet
```

It prints a pass/warn/fail line per check — `HEAD` (size, `Accept-Ranges`,
`ETag`), a real 64-byte `Range` GET (206 vs full-body 200), the same range
with a `?r=start-end` cache-key query (the form every browser read uses, to
defeat Chromium's same-URL cache-entry lock), the negotiated protocol
(HTTP/1.1 serializes parallel rerank reads at ~6 connections; h2/h3
multiplex), median RTT over three small reads, the artifact's magic and
identity from its first 64 bytes, and whether a web page on another origin
can read the pack (CORS on every hop, `Content-Range` and `ETag` exposed,
the `If-Range` preflight allowed) — and exits 1 if any check fails. The
browser check only warns: Node and `pikelet mcp` read such hosts.

## URL ingestion trust boundary

`--source <url>` crawls a website from your machine at build time. The
crawler runs locally under your account and follows the URL *you* typed —
including through the seed's own redirects (HTTP and meta-refresh, bounded
at 5 hops), since sites routinely send their root to a canonical host or a
localized landing page. Each hop must be HTTP(S) and is checked against its
own origin's robots.txt before it is requested. Every other fetch skips
redirects (contentless
meta-refresh pages are followed through the normal frontier filters instead
of wasting page budget). The crawl stays under the seed's path:
`https://example.com/docs/` (or `/docs`) reads `/docs/` and below, a seed
naming a page reads that page's directory, and a seed at the site root
reads the whole origin. When the seed redirects out of that path, the
scope is taken from where it landed. It enforces timeouts and
per-page/body caps, and never runs at query time: reading a pack makes no
fetches but the pack's own range reads. It deliberately does not block
private-network addresses: it is a local developer tool, and pointing it at
your own intranet docs is a supported use. Do not lift the crawl code into a
deployed service without adding SSRF protections (scheme allowlist,
private/link-local IP rejection, redirect pinning).

Toward the site, the crawler makes one request at a time, 250 ms apart, and
identifies itself as `pikelet/<version> (+https://github.com/mcn92/pikelet)`.
It reads `/robots.txt` first and follows it (RFC 9309): the group for
`pikelet`, or else `*`; the longest matching rule wins; `Crawl-delay`
lengthens the pause. A seed robots.txt disallows is refused, a missing
robots.txt (any 4xx) allows everything, and a robots.txt that answers with
a server error or cannot be reached stops the crawl. There is no override:
to compile pages robots.txt keeps out, compile a local copy of them.

## Package layout

`bin/pikelet.mjs` calls `main()` in `src/cli.mjs`, which owns
argument parsing and help, dispatches every command, and runs `compile`.
The work lives beside it:

| module | responsibility |
| --- | --- |
| `src/common.mjs` | package paths and version, build defaults, `CliError`, loaders that resolve `pikelet-wasm` (`/complete`, `/complete/builder`) from npm or the monorepo |
| `src/ingest.mjs` | folder walk and URL crawl, HTML/Markdown/MDX extraction, chunking, dedupe, Docusaurus route mapping, the public chunk shape |
| `src/git-source.mjs`, `src/conversation-source.mjs` | `--git` history and `--conversations` export ingestion |
| `src/build.mjs` | `buildAssets`: ingest → chunk → embed → quantize → `.pikelet` |
| `src/embed.mjs` | build-time embeddings: the inline-transformer kernel on a worker pool, the deterministic stub, self-recall on the built index |
| `src/embed-checkpoint.mjs` | embeddings saved as they finish, so a stopped compile resumes |
| `src/embed-worker.mjs` | the worker thread `embed.mjs` fans passage embedding out to |
| `src/complete-build.mjs` | pack assembly, the inline-encoder declaration, the pinned MiniLM download and `PINNED_ENCODERS` (BGE-small) |
| `src/goldens.mjs` | golden queries: generated questions, kept only when the assembled pack retrieves their source, and author-written ones, always kept |
| `src/query-cli.mjs` | `query` |
| `src/mcp.mjs` | the MCP server (`search`, `list_packs`, `get_record`, `verify_pack`, journal tools), pack and chain mounting, shelves, `mcp install` |
| `src/append.mjs` | `append`: a layer of new, deleted or superseded records over a chain |
| `src/compact.mjs` | `compact` and `rebase` |
| `src/journal.mjs`, `src/journal-cli.mjs` | the journal: notes, standing notes and their review, removal, locking, `journal init/list/review/remove/compact` |
| `src/doctor.mjs` | the `doctor <url>` hosting probe |
| `src/node-support.mjs` | the supported Node releases, checked on every start |
| `src/text-scan.mjs` | linear-time text scanners the ingesters use in place of backtracking regular expressions |

## Limitations

Text handling is English-first. Content in other languages builds and
serves, but three parts of the pipeline treat it worse:

- **Keyword search and the coverage checks are ASCII-only.** The BM25 index,
  and the word coverage behind `grounding.uncovered`, keep
  only runs of `a`-`z`, `0`-`9` and `'`, at least two characters long. Any
  other letter splits a word, and fragments shorter than two are dropped:
  `café` becomes `caf`, `crème` becomes `cr` and `me`, `één` disappears, and
  Greek, Cyrillic or CJK text yields nothing. An accented word still matches
  the same spelling, but not its unaccented form (`cafe`), and its fragments
  can match unrelated words. A word that disappears gets no keyword match,
  and `grounding.uncovered` cannot list it, so it gives no warning that a
  passage lacks it. On a pack compiled from a Dutch grammar, a keyword-only
  search for `één` returns nothing, while `twee` finds its record.
- **The built-in encoders were trained on English.** Their WordPiece
  tokenizer strips accents and accepts any script, so the vectors do see
  these words, but expect weaker retrieval outside English.
- **Chunking counts whitespace-separated words** and drops documents under
  25 of them. Unsegmented scripts (CJK and similar) have too few, so a build
  from them fails with an explicit 0-chunks error.

## What changed in 0.16

0.16 narrows the CLI to the `.pikelet` toolchain above. The Cloudflare Worker scaffold
(`pikelet create`, `pikelet rebuild`, `--mode student`, Workers AI builds)
and the Docusaurus plugin (`pikelet/docusaurus`) are removed; projects
scaffolded by earlier releases keep building with the 0.15 release they
pin, and packs built by any earlier release still open. The CHANGELOG lists every change.

## What changed in 0.17

0.17 removes what the format freeze should not carry. Readers refuse
format-1 files, format-1 sketches, student-encoder (kind 1) packs and
packs whose profile string is still `pancake-complete-v1`/`-v2`, each with
a message to recompile. The `matchQuality` verdict is gone from the
library, `query`, `mcp` and layered chains, along with the drift gate and
its flags; `grounding` is the relevance signal every query returns. The
CHANGELOG lists every change.
