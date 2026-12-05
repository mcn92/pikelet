# Format-2 conformance set

Packs and expected results that any reader of the `.pikelet` format must
reproduce. Format 2 is frozen ([FORMAT.md](../FORMAT.md#format-2-is-frozen)):
every future Pikelet reader opens these files and returns what
[`expected.json`](expected.json) records. They are never rebuilt; a change
to any byte of them fails [`test/conformance.mjs`](../test/conformance.mjs).

| Pack | Files | What it covers |
| --- | --- | --- |
| `host-cosine` | `packs/host-cosine.pikelet` (23 KiB) | query-interpretation kind 2 (the host supplies the encoder), cosine, keyword index, evaluation segment |
| `host-l2` | `packs/host-l2.pikelet` (12 KiB) | kind 2, l2 metric, vector only |
| `conformance-docs` | `conformance-docs.pikelet` (25 MiB, release asset) | kind 3: the encoder inside the pack, as `pikelet compile` writes it |
| `conformance-docs-chain` | the base + `packs/conformance-docs.0001.pikelet` (8 KiB) | a layer (`pikelet-layer-v1`, kind 4): one record superseded, one removed, two added |

The self-contained base is too large to commit. It is published as
[`conformance-docs.pikelet`](https://github.com/mcn92/pikelet/releases/download/conformance-format2-v1/conformance-docs.pikelet)
on the `conformance-format2-v1` release, and `expected.json` pins its
sha256.

## What a conforming reader reproduces

For each pack, `expected.json` gives:

- **The files:** size and sha256 of each.
- **What the pack reports:** identity, profile, dimensions, metric and
  record count; for the chain also the live count, the base identity, the
  tombstoned ids and the successor of the superseded record.
- **Every record:** the sha256 of its title and text (`title + "\n" + text`,
  UTF-8); `null` for a tombstoned id.
- **Vector search:** for each query, the top 5 ids and their distances in
  vector-only retrieval, within `distanceTolerance`; for the chain, also
  the layer each result came from. For the kind-2 packs each query lists
  its vector, and [`host-encoder.mjs`](host-encoder.mjs) computes it from
  the text (FNV-1a seed, mulberry32 draws, normalized), so a reader can
  supply the host encoder either way. The packs carry test vectors for that
  encoder, which a reader checks on open.

Keyword scores, rank fusion, phrase pinning and grounding are reader
policy, not format, and may change between readers; they are not part of
conformance. Distances are: they follow from the stored rows and the query
vector.

A damaged file must be refused, not served: the test flips one byte of a
record in `host-cosine` and expects reading it to fail its digest.

## Running it

```bash
node test/conformance.mjs           # the committed packs (part of npm test)
npm run test:conformance            # also fetches the base and checks it by sha256
PIKELET_CONFORMANCE_BASE=./conformance-docs.pikelet node test/conformance.mjs
```

## How the set was made

[`build.mjs`](build.mjs) records it. The base was compiled by
`pikelet compile conformance/corpus --name conformance-docs --license
CC0-1.0` with `SOURCE_DATE_EPOCH=1767225600`, and the layer appended with
`pikelet append` from [`layer-source/`](layer-source/) (pikelet 0.18
development line, December 2026). The kind-2 packs were assembled with the
builder library from the base's records and the host encoder. The texts in
`corpus/` and `layer-source/` are written for this set and dedicated to
the public domain (CC0-1.0).
