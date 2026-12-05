# One-file search

A search engine as a single static file: corpus, index, query encoder and
evaluation compiled into one content-addressed `.pikelet`
(`spec/COMPLETE_PROFILE.md`), served from a plain static host over HTTP
range requests, with no backend and no separate search service.

```js
import { openPikeletFile } from 'pikelet-wasm';
const search = await openPikeletFile('wikipedia.pikelet');   // or an HTTP range source
const out = await search.query('how do volcanoes form');
// { results: [{ title, text, url, distance, ... }],
//   grounding: { covered: [...], uncovered: [...], ... } }
```

`grounding.uncovered` lists the query's words that the best-matching passage
does not contain. Results always ship; an asked-for word in `uncovered` means
that passage does not establish it.

## Live browser demo

Open:

```text
https://pikelet-wiki-playground.pages.dev/
```

That page is static HTML/JS hosted on Cloudflare Pages. It mounts the
Simple English Wikipedia pack from R2:

```text
https://pub-6da2384a3bca4a44b2b2fa29a94cc811.r2.dev/wikipedia.pikelet
```

The pack is a 648.5 MiB `.pikelet` file with 456,153 records, an embedded
MiniLM query encoder, semantic and lexical retrieval, and integrity metadata.
There is no `/search`, `/embed`, `/query`, or `/api` backend; the browser
reads byte ranges from that one URL and the playground shows the range
requests as they happen.

To rebuild the playground from this checkout:

```bash
cd examples/one-file-search/web/playground-src
npx vite build
```

The output is `examples/one-file-search/web/playground-dist/`. If you
serve it yourself and keep the default pack URL, the browser still mounts
the public R2-hosted wiki pack.

If you paste a different pack URL into the playground, that host must support
`HEAD`, byte-range `GET`, and browser CORS for the `Range` and `If-Range`
request headers while exposing `Accept-Ranges`, `Content-Length`,
`Content-Range`, and `ETag`.

## Querying a pack on a static host from Node

```bash
node remote-demo.mjs "who was the first person on the moon"
```

mounts the wiki pack straight from a GitHub release asset and prints, per
query, the range reads and bytes it cost. The first query pays for the
lexical posting lists its words need; later queries reuse them.

## Wiki scale

`compile-wiki.mjs` compiles the Simple English Wikipedia pack
(`examples/static-wiki-pack`, 456,153 chunks) into one `.pikelet`:

```bash
node compile-wiki.mjs --inline-encoder   # data-perm -> wiki-inline.pikelet (MiniLM inside the file)
node compile-wiki.mjs                    # data-perm -> wiki.pikelet (MiniLM declared, host-run)
node test-wiki.mjs                       # 200 eval queries vs exact ground truth (wiki.pikelet)
```

compile-wiki builds from `data-perm` — the pack's canonical layout
(k-means cluster-ordered rows, 192-dim 2:1-pooled sketch) — and warns
loudly if only the unpermuted `data-full` source is present: building
from it forfeits the layout and, historically, embedded a rejected
96-dim sketch geometry that cost ~12 points of recall. At this scale the
reader auto-stages the engine's SIMD scan kernel in the background
(`info().residentScan` flips to `'engine'`), cutting mean query time from
~540 ms on the pure-JS scan to ~110 ms; results are identical either way,
and the JS scan keeps serving if staging fails.

Without `--inline-encoder` the MiniLM encoder is *declared* with
verification vectors (contract section 4.4 mode 2) rather than embedded,
and the host supplies query embeddings; `test-wiki.mjs` supplies the eval
queries' precomputed ones, so it runs without loading a model.

## Inline wiki acceptance

```bash
node test-inline.mjs                 # the shelf's simple-wikipedia pack
node test-inline.mjs some.pikelet    # a local build
```

With no argument, the test takes the pack URL and identity from the
`simple-wikipedia` entry in `packs/packs.json`, downloads the pack into this
ignored directory if it is missing, and checks the identity. It then opens
the pack with zero options, verifies the inline encoder against its test
vectors, and checks hydration and grounding. If the local `data-perm` eval
query files are present (permuted id space, matching the pack), it also runs
the full 200-query augmented-recall sweep (gate: >= 94%).

## The Veyra ablation

Three packs built from one small synthetic corpus, differing in a single
record: the full pack says the Tovash project is housed in Chamber 17, the
ablated pack has that record removed, and the chamber43 pack says Chamber 43.

```bash
npm run demo:veyra                                        # fetch and SHA-256-verify the packs
node examples/one-file-search/web/public/reproduce-ablation.mjs
```

prints each pack's top passage and `grounding.uncovered` for the same
question. See [docs/veyra-ablation.md](../../docs/veyra-ablation.md) and
`web/veyra-corpus/README.md` for the source and rebuild recipe.

## Files

- `pikelet-file-reader.mjs`, `sources.mjs` — shims over the published reader
  (`pikelet-wasm/complete`) and its HTTP range source, imported the way a
  consumer would.
- `remote-demo.mjs` — the static-host query demo above.
- `compile-wiki.mjs`, `test-wiki.mjs`, `test-inline.mjs` — the wiki-scale
  compiler and its acceptance tests.
- `web/playground-src/`, `web/playground-dist/` — the live playground's
  source and built static output.
- `web/public/` — `reproduce-ablation.mjs` and `veyra.mcp.json` (mount the
  Veyra packs in an MCP client).
- `web/veyra-corpus/` — the Veyra corpus generator and pack fetcher.
- `encoder-spike/` — builds the inline MiniLM encoder's WASM kernels
  (`npm run build:encoder`).
- `decoder-spike/` — a text-generation spike on the same integer kernel; a
  showcase, not part of either package.

The original docs-corpus spike (a student-encoder pack, its six-asset
reader, and the first browser page) was retired in 0.17 and is in
[`archive/v0/examples/one-file-search/` at the v0.17.0 tag](https://github.com/mcn92/pikelet/tree/v0.17.0/archive/v0/examples/one-file-search).
