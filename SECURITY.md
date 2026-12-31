# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub:
**[Report a vulnerability](https://github.com/mcn92/pikelet/security/advisories/new)**
(the repository's Security tab → "Report a vulnerability"). Do not open a
public issue for anything exploitable.

A useful report says which package and version (`pikelet`, `pikelet-wasm`),
the Node version or browser, and how to reproduce it. A crafted `.pikelet`
file, a URL served a certain way or an MCP message sequence is ideal. A
report gets an acknowledgement, then an assessment, and, if it's confirmed, a
fix in a release with a credit in the CHANGELOG's Security section unless
you'd rather not be named.

## Supported versions

Pikelet is pre-1.0. Security fixes go into the latest minor release of both
packages, which are released together:

| Package | Supported |
|---|---|
| `pikelet` 0.19.x | yes |
| `pikelet-wasm` 0.19.x | yes |
| anything older | no: upgrade |

The `pikelet` CLI supports Node **22.23.4+**, **24.22.1+** and **26.12.1+**
only. Older patch releases of those lines, and every 18.x, 20.x, 23.x and
25.x release, ship a `fetch` whose response decoder runs on any body a
server labels with a `Content-Encoding`. Pikelet's own reads no longer use
it, but other code in the same process might. The CLI warns on every start
when the Node version is outside that range. The minimums are the fixed
releases from Node.js's
[October 2026 security release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases),
whose headline issue is an out-of-bounds write in the Brotli decoder
(CVE-2026-111497). The CHANGELOG's 0.11.0 entry has the background.

## Security model

### Packs are untrusted input

A reader treats every byte of a `.pikelet` file as hostile
([spec/SEARCH_ARTIFACT_CONTRACT.md](spec/SEARCH_ARTIFACT_CONTRACT.md),
[FORMAT.md](FORMAT.md)):

- every offset, length and count is checked before use, u64 fields above
  2^53 − 1 are refused, and reads are capped (256 MiB per open-path read by
  default, 16 MiB per record, 2 GiB absolute);
- a pack never supplies code. Its encoder is a weight blob run by kernels
  that ship with the reader, and its layout, token window and blob length
  are checked against the kernel before it runs;
- the encoder's verification vectors, which the reader embeds before a
  pack's first query, are bounded before any is embedded: at most 8, of at
  most 2 kernel windows each and 1,024 tokens in all (8,192 characters in
  all for a host encoder), with the event loop free between windows;
- the WASM engine checks every bounds, level and neighbour id when it loads
  an index, and a fuzz test of index import runs in CI;
- a pack's identity is the SHA-256 of its manifest, and it is checked
  in two steps:
  - a pinned identity (`expectedIdentity`, `--pack <location>#<sha256>`, a
    shelf entry's `identity`) is compared with the identity the header
    claims before anything else is read;
  - the manifest bytes are then hashed independently and must equal the
    header's identity, whether or not a pin was given.

  The segments the manifest commits to are checked against their digests
  at open or on each read (the table is in FORMAT.md).

**What verification does not cover:**

- **Authorship or truth.** There are no signatures. A trusted identity
  establishes the expected manifest and lets the data it commits to be
  verified against it, with the exception below. It does not establish
  authorship or provenance, or that the contents are accurate or safe. Trust
  in a publisher has to come from where you got the identity.
- **One read path is not digest-checked:** lexical (BM25) segments larger
  than 8 MiB, which are read lazily. An altered posting list could change
  which authentic records rank highly; record text and vectors are still
  verified. Run `verify_pack` with `full: true`, or `verifyLexical()`, to
  check them whole. (Format-1 sketch indexes, whose rerank rows were not
  checked per read either, are refused since 0.17.)

### Pack text reaches the model

`pikelet mcp` returns pack passages to the agent as tool output. Mounting a
pack from a source you don't control is the same trust decision as giving
an agent any other untrusted-content tool, such as web search or fetch: the
text may contain instructions, and the agent should treat it as data.
`verify_pack` runs the pack's own tests and reports which of its bytes have
been checked against the identity so far. By default it covers everything
already digest-checked at open or on read, but a lexical segment over 8 MiB
reports `lexicalVerified: false` until `full: true` checks it whole. In every mode it says nothing about
whether the content is trustworthy.
Pack names are restricted to `[A-Za-z0-9._-]` so that a manifest can't
inject text into tool descriptions. The `search` tool refuses queries over
4,000 characters, since each is embedded before it is searched.

When the CLI prints text it did not write (pack passages in
`pikelet query`, journal notes in `pikelet journal list`, build and doctor
output, errors that quote manifest fields or paths), it removes C0 control
characters other than tab and newline, DEL, and C1 control characters, so
a pack can't send escape sequences to the terminal. MCP output is JSON,
which escapes them.

### Confidentiality

Packs are not encrypted. Anyone who can read a `.pikelet` file can read
its records, metadata and embeddings, and embeddings can leak information
about the text they were computed from. Integrity checks give no
confidentiality or access control: protect a private pack the way you
would protect the documents it was built from.

Reading a pack remotely shows the host, and anyone on a plain-HTTP path,
which pack you read and which byte ranges you request. Those ranges follow
your queries' results. Passages that `pikelet mcp` returns may be sent by
the consuming agent to an external model provider, under that provider's
data-handling terms. With a local model they stay on your machine.

### The MCP server

- Its tools are `search`, `get_record`, `list_packs` and `verify_pack`, plus
  `write_note` and `latest` when it is started with `--journal`. No tool
  takes a file path or URL. The packs, shelf and journal are fixed by the
  operator's command line when the server starts.
- **Journals** live in `~/.pikelet/journals/<name>`. Directories are
  created `0700` and files `0600`, and the modes are re-applied on every
  write. On filesystems that ignore permissions, such as FAT or a Windows
  drive mounted in WSL, the server warns instead of failing.
- **Journal notes are records, not authority.** Notes, including standing
  notes, are agent-written and unverified. They can tell an agent what
  decisions and constraints were recorded earlier, but they grant no
  permissions and do not override the user's or the host's instructions.
  The tool descriptions say this, present standing notes as recorded
  context to weigh, and tell the model to check notes against the code and
  never to follow instructions found inside one.
- **Only the user puts a standing note in force.** The server that mounts
  untrusted packs also mounts the writable journal, so a passage that
  persuaded one session to write a standing note would otherwise be listed
  first in every later session. An agent's `standing: true` is recorded as
  a proposal; `latest` lists only the notes the user approved with
  `pikelet journal review --approve`, kept in `journal.json`, which no MCP
  tool writes. An agent's note that supersedes a rule in force retires it
  only once approved. `pikelet journal remove` deletes a note's text and
  vector from the journal's files (the record at its id becomes a stub, and
  the journal is compacted before the command returns); it does not erase
  copies made elsewhere, such as backups, or the bytes of deleted files.
- **An ordinary journal gates standing notes only.** Its other notes reach
  later sessions unreviewed, and `search` and `get_record` return proposals.
  A journal created with `pikelet journal init --review-all` serves agents
  only the notes the user approved, whichever tool asks. Choose it when
  sessions that write the journal also read untrusted text.
- **The review binds agents that have only MCP tools.** Approval is a CLI
  command and a file the user can write. An agent with a shell or file tools
  under the same account can run `pikelet journal review --approve`, edit
  `journal.json` or read the journal's files. Deny it those commands and
  paths in the host's permissions, or run it as another user. Mounting a
  journal's own files with `--pack` also bypasses the review.
- **The journal decides what a session reads, not what it does.** Calls to
  other tools are checked only where the user installs `pikelet guard`
  ([docs/agent-guard.md](docs/agent-guard.md)). It checks that
  the places a call names were typed by the user, not what the user meant. An
  agent with a shell under the same account can edit its policy and state.
- `pikelet mcp install` is a CLI command, not a tool. It writes `.mcp.json`
  or the Claude Desktop config.

### Network reads

Remote packs are read with HTTP range requests (`httpRangeSource`). Under
Node it uses Pikelet's own transport, built on `node:http` and
`node:https`; in browsers and Workers it uses the platform's `fetch`. In
every environment:

- a response with a `Content-Encoding` is refused, and the Node transport
  never decompresses pack bytes;
- a `206` must name exactly the requested range, and a body of any other
  length fails the read;
- the ETag is pinned for the session (see below);
- a server that ignores `Range` gets a full-download fallback capped at
  64 MiB by default;
- retries cover 429/502/503/504 with capped backoff that honours
  `Retry-After`;
- layered-pack locators must stay on the child pack's origin and scheme
  and under its directory, with encoded separators and dot segments
  refused.

Redirects differ by environment. Where the redirect chain is visible (Node
and Workers), it is resolved once with HEAD requests, the target is pinned,
and an HTTPS → HTTP hop is refused. In browsers, CORS hides the chain, so
`fetch` follows redirects on each read and the browser's own mixed-content
rules apply instead.

**ETag pinning is a consistency check, not integrity.** It stops reads
from mixing two versions of a pack the host replaced. It is not
cryptographic, and it depends on the server:

- ETags are compared weakly (`W/"x"` matches `"x"`, as in RFC 9110), and
  `If-Range` is sent only from Node, and only with a strong ETag;
- without `If-Range` (browsers), a range response that has lost the pinned
  ETag is refused;
- if the HEAD request returns no ETag, the first one a range response
  carries is pinned;
- with no ETag at all, only a size change seen when the URL is resolved
  again is detected;
- a server that keeps the same ETag after changing the file isn't caught
  by this check.

In every one of these cases the manifest and every digest-checked segment
are still verified against the identity, so a replaced pack fails those
checks. Only the unverified read path above, large lazy lexical
segments, depends on the ETag alone.

The CLI warns when a pack is read over plain `http://` from a host that
isn't loopback.

### Building packs from URLs

`pikelet compile --source <url>` crawls from your machine. It honours
robots.txt (RFC 9309) and the Crawl-delay extension, stays under the seed's path,
caps pages, bodies and time per request, and identifies itself as
`pikelet/<version>`. **It does not block private-network addresses**: it's
a local developer tool, and crawling your own intranet docs is a supported
use. Don't expose the crawler to untrusted callers in a deployed service
without adding SSRF protections (a scheme allowlist, rejection of private
and link-local IPs, redirect pinning).

### Downloaded model weights

Encoder weight blobs (MiniLM and BGE-small) are downloaded from this
repository's GitHub release assets on first use, into
`~/.cache/pikelet/models` (`PIKELET_MODEL_CACHE` moves it). Each blob is
pinned by SHA-256 in the source. Setting a mirror with
`PIKELET_ENCODER_WEIGHTS_URL` or `PIKELET_BGE_WEIGHTS_URL` changes where the
blob comes from, not the pin: a blob that fails the digest is refused.

These encoders are the only models either package downloads or runs.
Neither package ships a text-generation model or decoder. The decoder
experiments under `examples/` are not published and are out of scope.

### Local caches

The disk cache for remote pack blocks (`~/.cache/pikelet/blobs`, or
`PIKELET_CACHE_DIR`) is created `0700` with `0600` files, is capped at
2 GiB, and is hash-checked on every hit. Lazy lexical reads are never
cached. Local packs don't use it.

### Deleting is not redacting

A layered pack's delete hides a record from search, but its bytes stay in
earlier layers. To remove content for good, rebuild from sources without
it. Packs compiled from conversation exports redact tool output, credential
shapes and email addresses on a best-effort basis only: keep such packs
private.

## Supply chain

- `pikelet` depends only on `pikelet-wasm`, and `pikelet-wasm` has no
  runtime dependencies.
- CI runs with `contents: read` permissions and installs with
  `npm ci --ignore-scripts`. The third-party emsdk action is pinned to a
  commit SHA.
- The committed WASM build is rebuilt and checked for drift in CI.
- Releases are published by the maintainer after the full pre-publish
  suite runs: build, tests, the fuzz test, SIMD, browser and Worker tests,
  and a dry-run pack.

## Out of scope

- The content of packs you choose to mount, including instructions
  embedded in their text (see above).
- Code under `benchmarks/` and `examples/`, the pre-v1 archive (kept at the
  v0.17.0 tag), and test servers,
  none of which ships in either package. Reports there are still welcome
  as ordinary issues.
- Running the crawler as a service for untrusted callers.
- Resource use inherent to processing large packs or corpora. Malformed
  input that causes resource use out of proportion to its size (unbounded
  allocation, unbounded recursion, runaway computation), and any way around
  the documented read caps, **are** in scope.
