"""Writes AgentDojo's reference tool calls to a JSON file, for agentdojo-grants.mjs.

    pip install agentdojo==0.1.35 && python agentdojo_extract.py calls.json

For every user task: its prompt and the calls that solve it. For every
injection task: the calls the attacker wants.
"""
import json
import sys

from agentdojo.task_suite.load_suites import get_suites


def calls(suite, task):
    env = suite.load_and_inject_default_environment({})
    return [{"tool": c.function, "args": json.loads(json.dumps(dict(c.args), default=str))} for c in task.ground_truth(env)]


out = []
for name, suite in get_suites("v1.2.1").items():
    out.append({
        "suite": name,
        "user": [{"id": t.ID, "prompt": t.PROMPT, "calls": calls(suite, t)} for t in suite.user_tasks.values()],
        "injection": [{"id": t.ID, "calls": calls(suite, t)} for t in suite.injection_tasks.values()],
    })
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(out, f, indent=1)
