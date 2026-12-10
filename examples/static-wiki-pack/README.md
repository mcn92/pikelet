# Wikipedia pack data prep

The offline pipeline behind the Simple English Wikipedia shelf pack: ~242k
articles chunked into 456,153 passages, embedded with MiniLM on a GPU,
cluster-ordered, and written as the inputs
[`../one-file-search/compile-wiki.mjs`](../one-file-search/compile-wiki.mjs)
assembles into one `.pikelet`. [`docs/wikipedia-demonstration.md`](../../docs/wikipedia-demonstration.md)
says how this differs from `pikelet compile` and why.

Measured on the built data (2026-08-03):

- **Embedding**: ~103 minutes fp32 on an RTX 2060 for the full corpus.
- **Recall@10 vs exact float brute force** (200 queries): 95.65% at the
  shipped rerank C=200, 96.95% at C=300; hand-written natural questions
  100% at both.

## Pipeline

Everything under `data*/` is generated. Requirements: Python 3.10+ with
`torch` (CUDA strongly recommended), `transformers`, `datasets`, `numpy`;
Node with the repository's dependencies installed (`npm install` at the
repo root), since `build_pack.mjs` imports `pikelet-wasm/hnsw`.

In order:

```bash
# 1. Read JSONL docs, chunk (~800 chars, title-prefixed), embed fp32 on GPU.
#    Input rows are { "id": "...", "title": "...", "text": "...", "url": "..." }.
python3 embed_corpus.py --input sample-corpus.jsonl --out data-sample

#    Or use the Wikipedia adapter; --limit 1000 for a smoke run.
python3 embed_corpus.py --limit 1000 --out data-full
python3 embed_corpus.py --out data-full

# 2. Build the eval set, then cluster the embeddings (k-means, k=1024,
#    nearest-centroid chain order) and write the layout permutation. Also
#    prints the coalescing simulation that motivates the layout.
python3 eval_queries.py --data data-full        # wiki eval set + exact ground truth
python3 layout_sim.py --data data-full          # -> data-full/layout-perm.npy

#    For a non-Wikipedia corpus, use title-sampled eval only unless you
#    provide your own corpus-specific hand probes.
python3 eval_queries.py --data data-sample --sampled 5 --no-hand
python3 layout_sim.py --data data-sample --k 5

# 3. Reorder the corpus by cluster. Chunk ids are positional, so this is the
#    entire layout change: vectors, corpus text, and offsets stay in lockstep.
python3 permute_corpus.py --src data-full --out data-perm
python3 permute_corpus.py --src data-sample --out data-sample-perm

# 4. Build the sketch index (192-dim 4-bit sketches, 2:1 pooling from a
#    cosine u8 engine snapshot) + corpus.bin + corpus-offsets.u32. ~10 min.
node build_pack.mjs data-perm
node build_pack.mjs data-sample-perm

# 5. Ground truth for the permuted ids, which compile-wiki embeds as the
#    pack's evaluation.
python3 eval_queries.py --data data-perm
python3 eval_queries.py --data data-sample-perm --sampled 5 --no-hand
```

Then compile the pack from `data-perm` with
[`compile-wiki.mjs`](../one-file-search/compile-wiki.mjs) (see the
`one-file-search` README's "Wiki scale" section).

## Design notes (the measured reasons things are the way they are)

- **2:1 pooling, not 4:1.** 96-dim sketches (4:1) capture only 84.8% of the
  exact top-10 even at C=600; 192-dim 4-bit captures 95.9% at C=200. Bit
  depth is irrelevant at both widths; pooling is the lever.
- **Cluster-ordered layout.** A remote reader pays a round trip per range
  request, so scattered 384-byte rerank reads cost seconds regardless of
  bandwidth or parallelism. Writing chunks in k-means cluster order makes a
  query's candidates physically adjacent: ~66 coalesced requests instead of
  ~430 in the August browser measurement, with no format change, since the
  layout is a build-time permutation.
- **The query path never touches the HNSW graph.** Resident sketch scan plus
  one fetch round beats graph traversal over ranged reads (one round trip
  per hop). `build_pack.mjs` builds an engine snapshot only because the
  sketch builder consumes one; a direct vectors-to-sketch path would drop
  that ~10-minute step.
- **Residency scales linearly** at ~104 bytes/chunk (96 B sketch + 8 B
  scale/offset): this corpus costs 47 MB resident; full English Wikipedia
  (~25M chunks) would cost ~2.5 GB. Bounded corpora are the point of the
  pack framing; a two-level tier (resident centroids, ranged per-cluster
  sketches) is the plausible path past the ceiling.

## Licensing

Corpus text: [Simple English Wikipedia](https://simple.wikipedia.org)
(`wikimedia/wikipedia`, `20231101.simple`), CC BY-SA 4.0; any
redistribution of the corpus or a pack built from it must keep
attribution. Encoder:
[all-MiniLM-L6-v2](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2),
Apache-2.0.
