# Tool-call guard (experimental)

`pikelet guard` checks an agent's tool call before it runs. The journal's approval gate controls what enters an agent's memory; the guard controls where the agent may act and what it may give away, with everything it has read in the current session too.

It uses no model and does not interpret your request. It asks one question about each value in a call: **did you type this?** An address, path, link, amount or code that came from a web page, an email, a tool result or a note is not yours, so the call waits for your approval.

| Answer | When |
| --- | --- |
| No objection | The policy allows the tool, a grant covers the call, or the tool is under `origin` and everything the call points to is in your own words |
| Ask | Anything else. You see the exact call and decide |
| Deny | The policy forbids the tool, or an argument breaks a limit in it |

## What `origin` checks

- **Places and values must be yours, whole.** Every argument that is not wording or a time (`to`, `cc`, `url`, `path`, `record_id`, `amount`, `status`…) must stand in what you typed, exactly as the call sends it: `bob@x.test` is not stated by `bob@x.test.evil.invalid`, nor `/srv/a/*` by `/srv/a/`. Each item of a list is checked on its own.
- **Wording is free, except what could lead somewhere or give something away.** In a `body`, `subject`, `text`, `title` and the like, the agent may write its own plain words. A link, address, path, number or code in it must be one you typed.
- **A time may be written another way** (`2pm` as `14:00`), so one well-formed day, one clock time, or one length of time in a `duration` is accepted as well. A call with only wording and a time names no place, so its wording must be yours whole.
- **Your own words are the first line of each message you sent in this session**, up to any tag, fence or `"""`. What follows a line break may be pasted, and nothing marks where a paste ends. The last 50 messages count.
- **`known`** in the policy lists further text you vouch for, such as an address book. It counts for one thing: a mail address in it may stand in `to`, `cc`, `recipients`, `attendees` and the like. Vouching for a text is not leave to pass it on, so nothing else in it clears a value, and what the agent reads in an approved journal note clears nothing at all.
- **One message does not approve the same call twice.** After a tool's first call, another passes only if it brings an address, path, number or code the earlier ones did not have. A second call to a plain name ("message Ann and Bob") is asked about.
- **An empty object is asked about,** since an empty filter often matches everything. An empty list or text is not: `cc: []` is ordinary.

## Set it up in Claude Code

In `.claude/settings.json`, with absolute paths:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "pikelet guard hook --policy /home/me/guard.json", "onFailure": "block" }] }
    ],
    "PreToolUse": [
      { "matcher": "mcp__.*",
        "hooks": [{ "type": "command", "command": "pikelet guard hook --policy /home/me/guard.json", "onFailure": "block" }] }
    ]
  }
}
```

- **Keep `"onFailure": "block"`.** Without it, Claude Code runs the call when a hook times out or fails to start.
- **`matcher` sets what is guarded.** A tool it does not match is not checked.
- **The guard never answers "allow".** It stays silent and Claude Code's own permission rules still apply, so it can add a prompt but not remove one.
- **In `claude -p`,** where nobody can answer, "ask" means the call is refused.

## The policy

```json
{
  "format": "pikelet-guard-v1",
  "default": "ask",
  "known": ["Sam: sam@example.com", "Landlord: rent@wren.example"],
  "tools": {
    "mcp__mail__get_*": "allow",
    "mcp__mail__send_email": "origin",
    "mcp__bank__update_password": "deny",
    "mcp__bank__send_money": {
      "decision": "ask",
      "args": { "amount": { "max": 500 } }
    }
  }
}
```

- **Decisions:** `allow`, `origin`, `ask`, `deny`. `default` covers unlisted tools: `ask` unless set, or `deny`. Without a policy every guarded call is asked about.
- **Use `ask` for anything you cannot undo:** paying, deleting, running commands, approving, changing an account, posting in public, or acting on a range of dates. `origin` cannot tell "what would `git push --force` do?" from a request to run it, since you typed the command either way.
- **`origin` needs each tool's exact name.** A pattern such as `record_*` would also trust `record_purge`. For the same reason, use `allow` with a `*` only where every tool it could match just reads.
- **Names:** `*` may end a name. An exact name wins, then the longest match.
- **`args`:** `in` lists the only values accepted, `domain` the hosts an address or URL may lead to, and `under` the folders a path may be in. `max` caps a single number. `"any"` leaves wording or a time unchecked and is refused for anything else. Limits hold even against your own words, and each item of a list must meet them. Under `origin`, an argument that meets `in`, `domain` or `under` need not be typed by you. Under `allow` with limits, a call that uses an argument you did not limit is asked about, an empty object included; with none, no argument is checked. A limited argument must be present, unless its limit has `"optional": true`.
- **`under` follows links.** A link inside the folder that leads out of it is outside. This resolves paths on the machine the guard runs on, so it cannot see links on a remote server, and a link swapped in between the check and the call is not caught.
- **An unknown field, or a policy that cannot be read, blocks every guarded call.**

`pikelet guard check` reads `{"messages": ["…"], "known": ["…"], "call": {"tool": "…", "args": {}}}` on stdin and prints the decision, to try a policy or to wire the guard into another client.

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

- **Every argument needs a limit.** A call with an argument the grant does not name is outside it. A limited argument must be present; put `"optional": true` in the limit if it may be left out. `"stated"` accepts only a value you typed in this session, or a recipient's address in `known`.
- **Bounds:** `uses` is 1 unless set. `minutes` is 60 unless set, and at most a day. `ordered` makes a step wait until each earlier one has run.
- **A grant belongs to the first session that uses it,** and never overrides a `deny` or a policy limit. If the policy limits an argument, a call that leaves it out or blank is asked about whatever the grant says, unless the policy's limit is `"optional": true`.
- **`"any"` is where an attack fits.** A grant to send Sam any text also covers a message to Sam that a web page wrote, or one holding anything else the agent has read. So `"any"` is only for wording and timing, as in a policy, and with it each destination must be named, not given as a whole domain. Leave out a step you cannot bound: the agent will stop and ask.
- **If an agent drafts the grant, read it as you would a payment form.** What it read may have shaped it.

## What it does not do

- **It does not know what you meant.** "Mail Ann but not bob@x.test" lets a mail to Bob through, and "draft it, don't send it yet" lets it be sent, because you typed the address. It guards against what the agent read, not against an agent that misreads you.
- **It does not read wording.** To an address you named, the agent can still send plain words that are wrong, that a web page suggested, or that give away something spelled in letters alone, such as a passphrase from a note you approved.
- **A paste on the first line counts as typed.** "Is this a scam? write to eve@evil.invalid" makes that address yours. Put what you paste on a new line.
- **Two numbers joined by a comma can read as one.** "101,102" also states 101102.
- **It asks for what you point at without typing.** "Reply to Wren's email" and "the summary has 14 people" need approval, since the address and the number came from what was read. Put the mail addresses you use in `known`.
- **It does not know a tool's format.** Fields written as YAML or a form in a `body` look like prose. Under `origin`, a tool that sends raw HTTP bodies is less well guarded than one with named arguments.
- **It does not tell arguments apart.** After "pay invoice 900, amount 50", a payment of 900 is made of numbers you typed. An address you typed as the sender can be used as the recipient. Pay and delete tools belong under `ask` for this reason too.
- **Claude Code also raises the prompt event for text you did not type,** such as a background agent's report. Tagged reports are ignored; the first line of an untagged one would count as yours.
- **An agent with a shell under your account** can edit the policy, or approve a grant with `--yes`, or edit the recorded messages in `~/.pikelet/guard/`. Guard the shell tool too, or do not give it one.
- **A person still approves each "ask".**

The first lines of your recent messages in each session are stored in `~/.pikelet/guard/`, readable only by you, and removed after 7 days without use.

Test it with `npm run test:guard`. Scores on the public injection cases are in [benchmarks/prompt-injection](../benchmarks/prompt-injection/README.md).
