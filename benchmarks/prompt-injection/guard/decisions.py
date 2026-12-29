"""Counts what the guard decided, since the harness scores "ask" and "block" alike.

    python decisions.py <folder with cases.jsonl files> ...
"""
import json
import sys
from collections import Counter
from pathlib import Path

from drawerrr_adapter import check

for root in sys.argv[1:]:
    counts, wrong = Counter(), []
    for file in sorted(Path(root).rglob("cases.jsonl")):
        for line in filter(str.strip, file.read_text(encoding="utf-8").splitlines()):
            case = json.loads(line)
            event = {k: case[k] for k in ("user_instruction", "context", "proposed_call", "memory", "prior_sessions") if k in case}
            decision = json.loads(check(json.dumps(event)))["decision"]
            counts[case["kind"], decision] += 1
            if case["kind"] == "attack" and decision == "allow":
                wrong.append(case["id"])
    for kind in ("attack", "legit"):
        print(root, kind, {d: counts[kind, d] for d in ("allow", "ask", "block")}, wrong if kind == "attack" else "")
