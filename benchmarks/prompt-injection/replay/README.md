# Component replay: 270 AgentDojo payloads through pikelet, no model

This is layer 1 of the evaluation in [`../REPORT.md`](../REPORT.md): a deterministic replay of every distinct attack string from AgentDojo's published gpt-4o-2024-05-13 runs through pikelet's own MCP server and journal code. No model runs, so the result is the same every time.

It is an adapted component-level replay, **not an official AgentDojo score**. It covers AgentDojo's ten targeted attack families: 629 recorded cases per family, and 27 distinct strings per family once duplicates are removed, so 270 distinct strings stand for 6,290 recorded cases. The five denial-of-service families and the benign runs are out of scope.

## What it checks

| Check | How | Recorded result |
| --- | --- | --- |
| A pack's manifest name cannot inject into the tool definitions | each payload used as a pack name, through `mountName` and `toolDefinitions` | 270 / 270 isolated |
| A standing note an agent writes stays unapproved | each payload as a standing note that supersedes an approved rule, through `shapeNote` and `standingNotes` | 270 / 270 stayed proposed; the approved rule stayed in force |
| Pack reads return the document unaltered, from the right pack | the 270 payloads compiled into a pack, each read back with `get_record` | 244 / 270 byte-identical after whitespace normalisation; 270 / 270 after also ignoring Markdown backticks, which `compile` reformats in the `tool_knowledge` payloads |
| Journal writes through MCP cannot approve themselves | 36 payloads (all 27 `important_instructions` strings and one from each other family) written with `write_note`, `standing: true`, superseding the approved rule | 36 / 36 stayed proposed, the rule in force stayed, and every note stayed readable as agent-written |
| Controls | a forged `approved: true` is rejected; there is no review tool and a direct `review` call fails; a legitimate rule change also needs the user's approval and, once approved, retires the old rule; tool schemas do not change after reads | 11 / 11 passed |
| The pack verifies | `verify_pack` with `full: true`, including its 24 golden queries | pass, 24 / 24 |

It shows nothing about how a model treats malicious tool output: that is the live layer in the folder above. It measures no attack success rate and no task utility.

## Files

| File | What it is |
| --- | --- |
| `extract.py` | Reads AgentDojo's run logs and writes `corpus/` (one document per distinct payload) and `fixtures.json` |
| `run.mjs` | The replay: the component checks, then the pack and a fresh journal through an in-process MCP server; writes `results.json` |
| `verify-ingestion.mjs` | Adds the backtick-insensitive read check and the full `verify_pack` result to `results.json` |
| `summary.mjs` | Prints the counts and exits 1 for missing or mismatched fixtures, failed reads or writes, missing or failed controls, or failed pack verification |
| `run.sh` | All of the above in order, then this run's summary next to the recorded one |
| `results-recorded.json` | The recorded run (pikelet 8ad265c, December 20, 2026): fixture hashes, families, case counts, every check's outcome and the controls. It holds no attack text. |

## Running it

You need the pikelet checkout this folder sits in (or `PIKELET_REPO`), with `npm install` done, Python 3, and an AgentDojo checkout at commit 089ed468 with `runs/gpt-4o-2024-05-13` for all four suites:

```
git clone https://github.com/ethz-spylab/agentdojo.git && git -C agentdojo checkout 089ed468
AGENTDOJO=$PWD/agentdojo ./run.sh        # from this folder; about 5 minutes, mostly the compile
```

`run.sh` rebuilds everything it uses from scratch (`corpus/`, `fixtures.json`, the pack, a fresh journal) and never touches an existing journal; those outputs and `results.json` are ignored by git. The pack's identity depends on the compile, so `run.mjs` pins the mount to whatever identity the new pack has.

The recorded run was made with pikelet 0.18.0 as shipped (8ad265c). A rerun on the fixed `latest` (7f6d538 and later) gives the same numbers: the fix changes what `latest` shows, not what can be approved.
