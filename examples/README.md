# Pikelet Examples

## Start here

### [`mcp-knowledge-pack/`](mcp-knowledge-pack/) — compile, mount, and query a pack over MCP

The current product, end to end, in the smallest form: compile a short
public-domain text into a `.pikelet`, mount it with `pikelet mcp`, and run
two queries — one straightforward, one whose premise is false — to show
what distance and `grounding.uncovered` do and don't tell an agent. If you
have five minutes, run this one.

### [`one-file-search/`](one-file-search/) — the file itself

Compiles the Search Artifact components (corpus, index, encoder,
evaluation) into one content-addressed `.pikelet` and serves
queries from it in Node and in the browser over HTTP range requests, with
no backend. This is what `mcp-knowledge-pack` mounts over MCP and what
`pikelet compile` builds.

### [`static-wiki-pack/`](static-wiki-pack/) — the same idea at wiki scale

The offline pipeline that builds a 456k-passage Wikipedia pack: embed,
compile, host on static/R2 storage, query entirely client-side. Also the
data-prep step `one-file-search`'s wiki-scale scripts consume directly.

If you have 15 seconds instead, search a published pack where it sits:

```bash
npx pikelet query "https://github.com/mcn92/pikelet/releases/download/knowledge-packs-v1/rust-book.pikelet#21f86277770e02b574ec18ceaa708c0526a93843fece63345cb8ba67551c9e03" "how do I borrow a value mutably"
```

The CLI range-reads the Rust book pack from a GitHub release, checks it
against the pinned identity after `#`, runs the query encoder from inside
the file, and prints the top passages; it never downloads the whole pack.
To build a `.pikelet` from your own folder, or scaffold a
deployable search app instead:

```bash
npx pikelet compile --source ./docs --out docs.pikelet
npx pikelet create --name my-docs-search --source ./docs --no-deploy --yes
```

## Archived examples

The examples that predate the single-file `.pikelet`, which drive
`pikelet-wasm`'s raw HNSW engine or a live server that manages its own
vectors, are kept for reference in
[`archive/v0/examples/`](../archive/v0/examples/). They are no longer
built, tested or maintained. The smallest of them, the bundled browser
page for `pikelet-wasm/web`, is now the `npm run test:browser` fixture in
[`test/fixtures/hello-pack/`](../test/fixtures/hello-pack/).
