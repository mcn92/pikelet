#!/usr/bin/env python3.11
"""Score a raw run (query.mjs output) against official BEIR qrels.

Uses pytrec_eval — the same scoring library the official BEIR benchmark
scripts use — so numbers are directly comparable to published BEIR results.
No LLM judging: qrels are the ground truth. Like BEIR's
EvaluateRetrieval.evaluate (ignore_identical_ids=True, its default), a hit
whose document id equals the query id is dropped before scoring.

A run is scored only if it can be reproduced and is complete: it must record
its code revision, configuration, pack hash and input hashes (provenance.mjs),
and hold every query in the qrels test split. Otherwise nothing is written and
the exit status is 1.

Usage:
    python3.11 benchmarks/beir/score.py scifact A
    -> reads benchmarks/beir/work/scifact/run-A.json
    -> writes benchmarks/beir/results/scifact-A.json
"""
import sys
import os
import json
import pytrec_eval

HERE = os.path.dirname(__file__)


def load_qrels(dataset: str) -> dict:
    path = os.path.join(HERE, "cache", dataset, "qrels", "test.tsv")
    qrels = {}
    with open(path) as f:
        header = f.readline()  # "query-id\tcorpus-id\tscore"
        for line in f:
            parts = line.strip().split("\t")
            if len(parts) != 3:
                continue
            qid, docid, score = parts
            qrels.setdefault(qid, {})[docid] = int(score)
    return qrels


def load_run(dataset: str, configuration: str) -> dict:
    path = os.path.join(HERE, "work", dataset, f"run-{configuration}.json")
    with open(path) as f:
        raw = json.load(f)
    # raw["results"]: { queryId: [ {beirId, score}, ... ], ... }
    # A hit whose id is the query's own id is dropped, as BEIR's official
    # evaluation does by default (ignore_identical_ids=True). It matters on
    # ArguAna, whose queries are arguments that are also in the corpus:
    # retrieving the query itself is not a counter-argument, and keeping it
    # scored the first hit as a miss on 1298 of 1406 queries (nDCG@10 about
    # 0.13 low). No other dataset here has a query id among its own hits.
    run = {}
    for qid, hits in raw["results"].items():
        run[qid] = {h["beirId"]: float(h["score"]) for h in hits if h["beirId"] != qid}
    return run, raw


MEASURES = {"ndcg_cut.10", "recall.10", "recall.100"}

# What provenance.mjs records in every run. pack_hash is null for the
# configurations that search no artifact, but the key must be there.
PROVENANCE = ("pikelet_commit", "pikelet_dirty", "config_snapshot", "pack_hash", "input_sha256")


def check_run(raw: dict, qrel_ids: set, run_ids: set) -> None:
    absent = [key for key in PROVENANCE if key not in raw]
    if absent:
        sys.exit(f"ERROR: the run does not record {', '.join(absent)}; run its query script again")
    missing = sorted(qrel_ids - run_ids)
    if missing:
        sys.exit(f"ERROR: {len(missing)} of {len(qrel_ids)} qrels queries are missing from the run: "
                 f"{', '.join(missing[:10])}{', ...' if len(missing) > 10 else ''}")


def score(dataset: str, configuration: str) -> dict:
    qrels = load_qrels(dataset)
    run, raw = load_run(dataset, configuration)

    qrel_ids = set(qrels.keys())
    run_ids = set(run.keys())
    check_run(raw, qrel_ids, run_ids)
    extra_in_run = run_ids - qrel_ids
    if extra_in_run:
        print(f"WARNING: {len(extra_in_run)} run queries not in qrels test split (ignored)", file=sys.stderr)
    if raw["pikelet_dirty"]:
        print("WARNING: the run was made with uncommitted changes; pikelet_commit alone does not reproduce it", file=sys.stderr)

    evaluator = pytrec_eval.RelevanceEvaluator(qrels, MEASURES)
    per_query = evaluator.evaluate(run)

    n = len(per_query)
    agg = {"ndcg_at_10": 0.0, "recall_at_10": 0.0, "recall_at_100": 0.0}
    for qid, m in per_query.items():
        agg["ndcg_at_10"] += m["ndcg_cut_10"]
        agg["recall_at_10"] += m["recall_10"]
        agg["recall_at_100"] += m["recall_100"]
    for key in agg:
        agg[key] = agg[key] / n if n else 0.0

    result = {
        "benchmark": "BEIR",
        "dataset": dataset,
        "configuration": configuration,
        "num_queries_scored": n,
        "num_queries_missing": 0,
        "metrics": agg,
        "system": raw.get("system", {}),
        **{key: raw[key] for key in PROVENANCE},
    }
    return result


if __name__ == "__main__":
    if len(sys.argv) != 3:
        print(__doc__)
        sys.exit(1)
    dataset, configuration = sys.argv[1], sys.argv[2]
    result = score(dataset, configuration)

    out_dir = os.path.join(HERE, "results")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, f"{dataset}-{configuration}.json")
    with open(out_path, "w") as f:
        json.dump(result, f, indent=2)

    print(json.dumps(result["metrics"], indent=2))
    print(f"-> {out_path}")
