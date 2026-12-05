# Relevance regression suite

Labeled query sets with expected sections, run against compiled artifacts
with `scripts/bakeoff-retrieval.mjs`. This is the permanent record of what
"retrieval works" means: when ranking, chunking or the encoder changes, rerun the suite and compare against the baselines
committed beside each query set.

## Query sets

- `nodeapi-queries.json` — nodejs.org/api, crawled with
  `compile --source https://nodejs.org/api/ --max-pages 30`. A real,
  substantial docsite: ~2,000 sections, dense API identifiers, authored
  anchor ids. Mixes natural-language questions, API identifiers
  (`fs.readFileSync`), error codes, CLI flags, and HTTP-ish exact
  lookups.
- `nodeapi-baseline.json` — the metrics recorded when the set was
  authored, with the artifact identity they were measured against.

## Labeled question sets

Labeled question sets, written for the abstention harness that scored the
`matchQuality` verdict per question class. The verdict and the harness were
removed in 0.17 (the harness is in [`archive/v0/scripts/` at the v0.17.0
tag](https://github.com/mcn92/pikelet/tree/v0.17.0/archive/v0/scripts) and does not run from there); the sets remain for the retrieval-side tools below. Each row is
answerable unless its class is unsupported/offdomain/unanswerable/nearmiss
or its answer is null; answerable rows carry near-verbatim evidence quotes
the harness checks the returned text against.

- `pride-prejudice-queries.json` — 174 questions over the 61-chapter novel
  (corpus: `local-packs/pride-prejudice-src/`, not tracked); 157 direct,
  12 unanswerable, 5 near-miss. `pride-prejudice-questions.txt` is the bare
  source list the labeled set was built from.
- `internal-docs-queries.json` — 48 questions over a 4-file, 45-record docs
  corpus (`local-packs/internal-docs/corpus/`, not tracked): 24 paraphrase
  (reworded to avoid the section's own terms), 6 direct, 12 unsupported,
  6 near-miss.
- `veyra-baseline.json` — harness result for the Station Veyra synthetic
  registry. Its 90-question set is generated, not tracked: `node
  examples/one-file-search/web/veyra-corpus/gen.mjs` writes
  `questions.json` beside the corpus it generates (deterministic; the
  generator has no random source).

### Retrieval-side reports

The same sets measure retrieval. Question loading and
evidence matching live in `scripts/lib/relevance-sets.mjs` so every tool
agrees on what "the evidence is in this result" means: `{ quote }` evidence
is checked against result text, string evidence (Veyra's fact-file ids)
against the record's `sourcePath`/`url`/`anchor` stem.

```bash
# replay alternative vector/lexical fusion rules offline, judged on evidence rank
node scripts/fusion-sim.mjs <pack.pikelet> <queries.json> [--depth 50] [--report out.json]
```

The evidence-rank report (`--rank-depth`: per class and mode, how many
answerable questions have their evidence at @1, @3 and @depth, with hybrid
misses bucketed as `gap`, `range` or `demotion`) was a mode of the archived
harness and went with it in 0.17.

`fusion-sim.mjs` fetches the reader's vector, lexical and hybrid lists once
per question and scores each fusion rule as a pure function of the first
two; its `defaults` rule (the reader's `FUSION_DEFAULTS`) must reproduce
the shipped hybrid ranks (it reports
how many it matched — the residue is phrase pinning, which it omits). Add
a candidate rule there and read its @1/@3 against `shipped` and `oracle`
(the better of vector and lexical per question) before touching the
reader.

## Running

```bash
# recompile the corpus (network; page content drifts over time)
npx pikelet compile --source https://nodejs.org/api/ \
  --max-pages 30 --out nodeapi.pikelet

# measure all three retrieval modes
node scripts/bakeoff-retrieval.mjs nodeapi.pikelet \
  test/relevance/nodeapi-queries.json
```

Not part of `npm test`: it needs the network and ~20 minutes of local
embedding. Treat a drop against the committed baseline as a regression to
explain, not noise to re-record — the corpus can drift when the site
publishes new docs, so re-author expectations only when a target section
verifiably moved or was renamed upstream.
