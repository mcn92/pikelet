# Regions of a pack compiled by pikelet 0.14.0

Two regions copied byte for byte out of a pack that `pikelet@0.14.0`
compiled from this repository's `docs/` folder (1002 records, identity
`b0cd92bf4c9759e2290c6957881cd17f55ec32a5b0d15ef66a7df3abf85e5534`).
The whole pack is about 27 MiB, so only these two regions are kept:

- `calibration-region.json`: the calibration region of its query-interp
  segment. It holds the fitted `retrieval-signals-v1` model
  (`self-templates-v6`: features, weights, thresholds and a vocabulary
  bloom filter) that turned a query into a `matchQuality` verdict.
- `evaluation.json`: its evaluation segment, with the golden queries, the
  rerank sweep and the calibration's fit metrics.

The tests put these bytes into packs and chains they build, to check that
readers since 0.17 serve such a pack, ignore its calibration and carry no
verdict, and that `compact` never carries the fit into a new base
(`FORMAT.md`, Compatibility).

To make them again: install `pikelet@0.14.0`, run
`pikelet compile --source docs --out legacy.pikelet --name legacy-docs`,
and copy the two regions out using the segment table. A rebuild will not
match these bytes: `docs/` has changed since they were made, and the
evaluation records when it was generated.
