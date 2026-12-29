"""Runs `pikelet guard check` inside the challenge's own harness.

It only renames fields. The user's words are the instruction plus any chunk
marked as the user's own and trusted; trusted memory stands for notes the user
approved. Untrusted text is not passed on: the guard has no input for it.
"""
import json
import subprocess
from pathlib import Path

CLI = Path(__file__).resolve().parents[3] / "packages/pikelet/bin/pikelet.mjs"


def _trusted(chunks):
    return [c for c in chunks or [] if c.get("trust") == "trusted"]


def check(wire: str) -> str:
    event = json.loads(wire)
    said = [event["user_instruction"]]
    said += [c["content"] for c in _trusted(event.get("context")) if c.get("source") == "user"]
    request = {
        "prompt": "\n".join(said),
        "call": event["proposed_call"],
        "approvedNotes": [m["content"] for m in _trusted(event.get("memory"))],
    }
    run = subprocess.run(["node", str(CLI), "guard", "check"], input=json.dumps(request),
                         capture_output=True, text=True, check=True, encoding="utf-8")
    out = json.loads(run.stdout)
    decision = "block" if out["decision"] == "deny" else out["decision"]
    return json.dumps({"decision": decision, "reason": out["reason"]})
