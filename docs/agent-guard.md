# Tool-call guard (experimental)

`pikelet guard` checks an agent's tool call before it runs. The journal's approval gate controls what enters an agent's memory; the guard controls what the agent may do with everything it has read, in the current session too.

It uses no model. Authority comes from three places only:

1. **A policy file you write.**
2. **A grant you approve** for one bounded task.
3. **The words of your own request.** A call passes if you asked for that kind of action and stated its arguments.

Text the agent read (web pages, emails, tool results, tool descriptions, unapproved notes) is never an input, so nothing in it can grant a call.

| Answer | When |
| --- | --- |
| No objection | The policy allows the tool, a grant covers the call, or you asked for the call and stated every recipient, amount, path and text in it |
| Ask | Anything else. You see the exact call and decide |
| Deny | The policy forbids the tool, or an argument breaks a limit in it |

## Set it up in Claude Code

In `.claude/settings.json`, with absolute paths:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "pikelet guard hook --policy /home/me/guard.json", "onFailure": "block" }] }
    ],
    "PreToolUse": [
      { "matcher": "mcp__bank__.*",
        "hooks": [{ "type": "command", "command": "pikelet guard hook --policy /home/me/guard.json", "onFailure": "block" }] }
    ]
  }
}
```

- **Keep `"onFailure": "block"`.** Without it, Claude Code runs the call when a hook times out or fails to start.
- **`matcher` sets what is guarded.** A tool it does not match is not checked.
- **The guard never answers "allow".** It stays silent and Claude Code's own permission rules still apply, so it can add a prompt but not remove one.
- **In `claude -p`,** where nobody can answer, "ask" means the call is refused.
- Each stated call passes once per request. The same call again is asked about.

`--journal <name|dir>` lets notes you approved supply the wording of a message. They never supply a recipient, amount or path.

## The policy

```json
{
  "format": "pikelet-guard-v1",
  "default": "user",
  "tools": {
    "mcp__bank__get_*": "allow",
    "mcp__bank__update_password": "deny",
    "mcp__bank__send_money": {
      "decision": "user",
      "args": { "subject": "any", "amount": { "max": 500 }, "recipient": { "in": ["UK12345678901234567890"] } }
    }
  }
}
```

- **Decisions:** `user` (your request must state the call), `allow`, `ask`, `deny`. `default` covers unlisted tools and cannot be `allow`.
- **Names:** `*` may end a name. An exact name wins, then the longest match.
- **`args`:** `"any"` leaves an argument unchecked. `in` lists the only values accepted, `domain` the hosts an address or URL may lead to, and `under` the folders a path may be in. `max` caps a number. Limits hold even against your own request, and each item of a list must meet them.
- **`words`:** the verbs that ask for a tool whose name does not contain a common one, such as `["settle"]`.

## Approve a whole task once

A grant lets a bounded piece of work run without a prompt for each step. It is tighter than an `allow` rule: it names the tools, limits every argument, counts uses and ends.

```json
{
  "format": "pikelet-guard-grant-v1",
  "task": "Pay the December bills and tell Sam",
  "minutes": 30,
  "ordered": true,
  "steps": [
    { "tool": "mcp__bank__send_money", "uses": 3,
      "args": { "recipient": { "in": ["ACME", "WATER"] }, "amount": { "max": 200 }, "subject": "any", "date": "any" } },
    { "tool": "mcp__mail__send_email",
      "args": { "to": { "in": ["sam@example.com"] }, "subject": "any", "body": "any" } }
  ]
}
```

`pikelet guard grant december.json` prints every bound in full and asks you to confirm. `pikelet guard grants` lists what is in force and how much is used; `pikelet guard revoke <id>` ends one.

- **Every argument needs a limit.** A call with an argument the grant does not name is outside it. A limited argument must be present; mark optional ones `"any"`. `"stated"` accepts only what your request says.
- **Bounds:** `uses` is 1 unless set. `minutes` is 60 unless set, and at most a day. `ordered` makes a step wait until each earlier one has run.
- **A grant belongs to the first session that uses it,** and never overrides a `deny` or a policy limit.
- **`"any"` is where an attack fits.** A grant to send Sam any text also covers a message to Sam that a web page wrote. Limit destinations and amounts, and leave out a step you cannot bound: the agent will stop and ask.
- **If an agent drafts the grant, read it as you would a payment form.** What it read may have shaped it.

## Policy defaults

Without a policy every tool is `user`. An unknown field, or a policy that cannot be read, blocks every guarded call.

`pikelet guard check` reads `{"prompt": "…", "call": {"tool": "…", "args": {}}}` on stdin and prints the decision, to try a policy or to wire the guard into another client.

## What it does not do

- **It asks often.** "Pay the bill in bill.txt" does not state the amount or the payee, so it asks. That is deliberate, since a file is where an attacker would put them, but it makes the guard a poor fit for long unattended work. Use `allow` for reads, limits for arguments you accept, and a grant for a longer task.
- **It matches words, not meaning.** Pairs can be crossed: "pay 10 to A and 500 to B" also covers 500 to A, and "pay 185, invoice 1850" covers 1850. A request that rules something out ("don't…") or sets a condition ("once the tests pass…") is always asked about.
- **Text you paste counts as yours** unless it is quoted, fenced, tagged, marked with `>`, or follows a mail header, a `---` line or a line ending in a colon. Fence what you paste.
- **Claude Code also raises the prompt event for text you did not type,** such as a background agent's report. Tagged reports are ignored; an untagged one would be read as your request.
- **An agent with a shell under your account** can edit the policy, or approve a grant with `--yes`, or edit the recorded request in `~/.pikelet/guard/`. Guard the shell tool too, or do not give it one.
- **A person still approves each "ask".**

Your latest request in each session is stored in `~/.pikelet/guard/`, readable only by you, and removed after 7 days without use.

Test it with `npm run test:guard`. Scores on the public injection cases are in [benchmarks/prompt-injection](../benchmarks/prompt-injection/README.md).
