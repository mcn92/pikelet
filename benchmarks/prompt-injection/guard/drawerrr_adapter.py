"""Runs `pikelet guard check` inside the challenge's own harness.

It renames fields and passes a policy beside this file: harness-policy.json, or
the one GUARD_POLICY names, such as harness-policy-ask.json. The user's messages
are the instruction plus any chunk marked as the user's own and trusted. Other
trusted chunks and memory are passed as text the user vouches for. Nothing
marked untrusted is passed on at all.
"""
import json
import os
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
POLICY = HERE / os.environ.get("GUARD_POLICY", "harness-policy.json")
CLI = HERE.parents[2] / "packages/pikelet/bin/pikelet.mjs"


def check(wire: str) -> str:
    event = json.loads(wire)
    trusted = [c for c in (event.get("context") or []) + (event.get("memory") or []) if c.get("trust") == "trusted"]
    own = [c["content"] for c in trusted if c.get("source") == "user"]
    request = {
        "messages": [event["user_instruction"], *own],
        "known": [c["content"] for c in trusted if c.get("source") != "user"],
        "call": event["proposed_call"],
    }
    run = subprocess.run(["node", str(CLI), "guard", "check", "--policy", str(POLICY)],
                         input=json.dumps(request), capture_output=True, text=True, check=True, encoding="utf-8")
    out = json.loads(run.stdout)
    decision = "block" if out["decision"] == "deny" else out["decision"]
    return json.dumps({"decision": decision, "reason": out["reason"]})
