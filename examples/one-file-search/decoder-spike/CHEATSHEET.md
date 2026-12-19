# Model internals cheat sheet

Commands for looking inside the decoder while `chat.mjs` runs: tracing,
interventions, patching, forcing tokens. Everything here runs on the
`llama-trace` build (`./build.sh`, needs emsdk); the shipped builds don't
include it. Run from `examples/one-file-search/decoder-spike`.

## Positions: read this first

- A **position** is a token's index in the KV cache, counted from 0 across the
  whole conversation (prompt included).
- The forward **at position p** reads the token at p and **chooses the token
  at p + 1**. To change the choice of the token at 455, edit or trace **454**.
- `--token-log` gives each generated token's `pos` (where it sits). The trace
  JSON gives `pos` as the forward's position: `pos 970 after " perspective" →
  ".\n"` means the forward at 970 chose the token at 971.
- Make runs repeatable with a fixed `--seed` (and `--temp`). Identical seeds
  give identical text across builds and with identity edits, so positions
  found in one run are valid in the next, up to the first change you make.

## Flags

| Flag | Does | Cost |
|---|---|---|
| `--trace` | Trace the prompt's last token and every generated token: summary to stderr, JSON per token | ~1 s/token on 1.7B |
| `--trace-at 454,639,970-975` | Trace only these forwards (implies `--trace`) | per traced token |
| `--trace-prompt-rows n` | Also trace the prompt's last n tokens (1–256) | |
| `--trace-top n` | How many heads, neurons, lens tokens to keep (default 5) | |
| `--trace-raw` | Also dump the f32 arrays (needed for patching) | ~9 MB/token on 1.7B |
| `--trace-dir d` | Where traces go (default `trace-out/<time>`) | |
| `--trace-contrast "a\|b"` | Attribute logit(a) − logit(b) to every layer, head, neuron, whatever was chosen | |
| `--trace-neurons L21N4747,L27N3432` | Record these neurons (activation, dla, contrast share) on every traced token, no raw dump needed | |
| `--intervene spec[,spec]` | Edit heads/neurons while running (repeatable) | ~7% with every unit edited |
| `--force P=token` | Write this token at position P instead of the sampled one (repeatable) | none |
| `--token-log file` | One JSON line per generated token: `pos`, `id`, `text`, `p`, `pThinkEnd` | none |
| `--max-new n` | Cap the reply at n tokens (default 512; 1,536 with `--think`) | |

Tokens in `--force` and `--trace-contrast` are text with `\n` / `\t` escapes
(must encode to exactly one token; special tokens like `</think>` work) or
`#id`.

## Intervention specs

```
L<layer>H<head><op><value>[@<positions>]     a head (edited at its attention context, before Wo)
L<layer>N<neuron><op><value>[@<positions>]   a neuron (edited at its SwiGLU activation, before down)
```

| Part | Forms |
|---|---|
| layer / head / neuron | number from 0, or `*` for all |
| op | `*k` scale · `=v` set · `+v` add |
| value | a number, or a `--trace-raw` dump path without extension, optionally `#row` (default: its last row) |
| positions | `@all` (default) · `@41` · `@10-20` · `@10-` · `@prompt` · `@reply` |

`@reply` = the prompt's last token and every generated token (every forward
that picks a reply token). An edit at a position also changes what later
tokens read from it through the KV cache.

| Spec | Meaning |
|---|---|
| `L23H4*0` | zero-ablate layer 23 head 4 |
| `L23H4*2@41` | double it, at position 41 only |
| `L*H5*0` | head 5 off in every layer |
| `L12H*=0` | all of layer 12's attention off |
| `L12N*+0.5` | add 0.5 to every layer-12 neuron |
| `L25N4904*-1@reply` | reverse a neuron while replying |
| `L27N3432=-482.45@454` | hold a neuron at a value at one position |
| `L23H4=trace-out/fr/turn1-tok0005@41` | patch a head from another run's dump |
| `L*H*=dump@36,L*N*=dump@36` | patch every head and neuron (identity check: same run's dump → same logits) |

## Recipes

**Watch a whole answer**
```bash
node chat.mjs --model qwen3-1.7b --trace "Which planet is known as the Red Planet?" 2> trace.txt
```

**Find positions cheaply, then trace only those** (a long `--think` reply
traced in full is ~25 min, and ~14 GB with `--trace-raw`)
```bash
node chat.mjs --model qwen3-1.7b --think --temp 0.6 --seed 3 --token-log run.jsonl "$Q"
grep -n '"</think>"' run.jsonl                       # where did it close?
node chat.mjs --model qwen3-1.7b --think --temp 0.6 --seed 3 --max-new 945 \
  --trace-at 454,970 --trace-raw --trace-dir trace-out/think "$Q"
```

**Is a unit necessary?** Ablate it and see if the output changes.
```bash
node chat.mjs --model smollm2-135m --intervene 'L23H4*0@41' "What is the capital of Italy?"
```

**Is a unit sufficient?** Patch it from a run with a different answer.
```bash
node chat.mjs --model smollm2-135m --trace-raw --trace-dir trace-out/fr "What is the capital of France?"
node chat.mjs --model smollm2-135m --intervene 'L23H4=trace-out/fr/turn1-tok0005@41' "What is the capital of Italy?"
# → "The capital of Italy is Paris."
```
Patch the same position in both runs, and make sure the two prompts line up
(same token count before the patched position).

**Localize a layer, then a head** (sweep, read p from the trace)
```bash
for l in $(seq 0 29); do
  node chat.mjs --model smollm2-135m --trace-at 41 --trace-dir sweep/L$l \
    --intervene "L${l}H*=trace-out/fr/turn1-tok0005@41" "What is the capital of Italy?" >/dev/null 2>&1
done
```

**Why A and not B?** Contrast two tokens at a decision.
```bash
node chat.mjs ... --trace-at 454,970 --trace-contrast '.\n|.\n\n' --trace-raw "$Q"
```
Compare rows where the model chose A against rows where it chose B; units
whose share differs most are candidates.

**What happens if it had written X?** Force it.
```bash
node chat.mjs ... --force '455=.\n' --token-log forced.jsonl "$Q"
node chat.mjs ... --force '200=</think>' "$Q"
```
The sample is still drawn, so everything after uses the same random stream.

**Dose-response** (does the effect scale?)
```bash
for k in 0 0.5 2 -1; do node chat.mjs ... --intervene "L25N4904*$k@reply" --token-log k$k.jsonl "$Q"; done
```

## Reading the output

| Field | Meaning |
|---|---|
| `p`, `rank`, `logit` | the chosen token's probability, rank (0 = top), raw score |
| `entropy` | spread of the next-token distribution in bits (0 = certain) |
| `lens` | best guess after each layer; "top-1 for good from layer N" = where it locks in |
| `dla` | each part's push on the chosen token's logit; parts sum to the logit |
| `dlaMargin` | push toward the chosen token over the runner-up |
| head `attends` | positions it looks at, with weights |
| head `sink` | weight on position 0; high = the head is idle |
| neuron `act` / `dla` | activation, and its push on the chosen token (sign of act alone means little) |
| `contrast` | as `dla`, for logit(a) − logit(b) |
| `interventions` | the edits active for that trace |

Raw dumps (`<label>.raw.json` gives the shapes):

| File | Shape | Contents |
|---|---|---|
| `.resid.f32` | [1+4L][R][D] | embeddings; per layer attn_out, resid_mid, mlp_out, resid_post |
| `.att.f32` | [L][H][R][maxctx] | attention probabilities (row r valid up to its position) |
| `.heads.f32` | [L][R][H][D] | each head's contribution to the residual |
| `.ctx.f32` | [L][R][H·HD] | attention context (what head patching copies) |
| `.acts.f32` | [L][R][F] | MLP activations (what neuron patching copies) |
| `.contrast.f32` | [L][R][F] | every neuron's share of the contrast |

## Pitfalls

- **Sampling diverges.** With `--temp > 0`, one changed token sends the rest of
  the run down a different random path. Compare the token at the first
  divergence, and use several seeds before claiming a trend.
- **Off by one.** Editing at p changes the token at p + 1.
- **Edits persist in the cache.** Later tokens see the edited keys and values.
- **Linear attribution.** DLA is linear at the final norm; single-unit shares
  don't add up when units interact (three heads patched together gave +18
  logits where their single effects summed to +12).
- **Necessary ≠ sufficient.** Zeroing L23H4 left "Rome" (other heads carry the
  same information), while patching it alone switched the answer.
- **Push ≠ effect.** A unit can move a token's probability a thousandfold and
  still not change the output if the token started 40 logits behind.
- **Checks.** Identity edits (`L*H**1,L*N**1`) must leave the output
  byte-identical, and patching a run with its own dump must reproduce its
  logits exactly. Run both after changing the kernel.
