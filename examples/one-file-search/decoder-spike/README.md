# Decoder spike (text generation on the inline-encoder kernel)

Can the integer GEMM that embeds queries inside a `.pikelet` file also run a
generative model? This spike says yes, for small models. It is
a spike, not a feature: nothing here is part of either package.

- **Two dependency-free WASM kernels.** `decoder.cpp` runs GPT-Neo
  (TinyStories-33M and TinyStories-Instruct-33M). `llama_kernel.cpp` runs
  Llama-architecture models (SmolLM2-135M, 360M and 1.7B Instruct,
  SmolLM3-3B, Qwen3-1.7B), single-threaded or on WebAssembly threads. Both
  reuse `encoder-spike/encoder.cpp`'s weight format and integer GEMM. The
  single-threaded modules are 57 KB and 45 KB.
- **Faithful to torch.** Greedy text matches torch running the same
  quantized weights token for token, and the kernel's perplexity matches
  torch's to four decimal places.
- **Bit-identical across engines.** Every logit the GPT-Neo kernel writes
  is the same bit for bit in Node, Chromium, WebKit and Firefox, so a given
  prompt and model produce the same text everywhere.
- **Pack-grounded answers.** SmolLM2-360M answering from the Wikipedia
  pack's top passages gets 54 of 70 answerable questions right, against 2 of
  70 with no passages. A simple check on the question's names catches all 15
  questions about things that don't exist.

All numbers: Ryzen 9 4900HS (8 cores), WASM SIMD128, single thread unless
a thread count is given, 2026-10-26 to 2026-11-20.

## The GPT-Neo kernel

`decoder.cpp` runs TinyStories-33M (GPT-Neo: 4 layers, width 768, 16 heads,
vocabulary 50,257). It uses the encoder's block-affine weights (u8 in blocks
of 64, or u4 in blocks of 32; plus a u5 format, below) and its integer GEMM
(activations quantized to int16 per token, `i32x4.dot_i16x8_s` per weight
block). What's new for decoding:

- **KV cache:** each call appends K/V at positions `pos0…`. One sequence at a
  time, capped at 1,024 positions.
- **Attention:** causal, unscaled scores (GPT-Neo), SIMD. Layers 1 and 3
  are local: they see only the last 256 positions.
- **Block layout:** pre-LayerNorm blocks and tanh GELU (SIMD).
- **Output:** a final LayerNorm, then a tied LM head (the token-embedding
  table used as a 50,257 × 768 GEMM), optionally through a vocabulary
  shortlist (below).

A GPT-2 byte-level BPE tokenizer (`bpe.mjs`) and a sampling loop
(`tell.mjs`) run in JavaScript.

```bash
pip install torch transformers datasets   # exporters + references only
python3 export_decoder.py                 # tinystories-u8.bin, tokenizer/, refs.json
python3 export_decoder.py 4               # tinystories-u4.bin
python3 export_decoder.py 5               # tinystories-u5.bin (quant_u5.py)
bash build.sh                             # all four modules (checked in; needs emsdk)
node tell.mjs check                       # tokenizer, logits, greedy vs torch-u8
node tell.mjs "Once upon a time," 200 0.8 # prompt, max tokens, temperature (0 = greedy)

mkdir -p data && curl -L -o data/TinyStories-valid.txt \
  https://huggingface.co/datasets/roneneldan/TinyStories/resolve/main/TinyStories-valid.txt
python3 eval_ref.py 300                   # torch fp32/u8/u4/u5 references
node eval.mjs 8 && node eval.mjs 4 && node eval.mjs 5   # long-context + perplexity, kernel vs torch
node expand_check.mjs                     # u5 expanded at load == u5 in-kernel, and speed
node speed.mjs                            # prompt reading and generation speed per format
```

Weight blobs, tokenizers, data and reference outputs are generated and
git-ignored. `build.sh` is deterministic: rebuilding gives byte-identical
modules.

### Correctness

Kernel against torch running the same dequantized weights:

| Check | u8 | u4 | u5 |
| --- | --- | --- | --- |
| Tokenizer ids, 3 prompts | identical | — | — |
| Greedy, 3 prompts × 60 tokens | 60/60 identical, all 3 | — | — |
| 1,000 teacher-forced tokens: top token, positions 0–255 | 256/256 | 256/256 | 256/256 |
| … positions 256–999 (past the local window) | 744/744 | 744/744 | 744/744 |
| … max logit difference | 0.008 | 0.008 | 0.007 |
| … one token per call vs 200 per call | identical | identical | identical |

Perplexity on the first 300 TinyStories validation stories (63,495 tokens);
the kernel matches torch to four decimal places in every format:

| | Blob | Perplexity | vs fp32 |
| --- | ---: | ---: | ---: |
| fp32 (torch) | — | 3.2895 | — |
| u8 | 77.2 MB | 3.2913 | +0.06% |
| u5 | 51.5 MB | 3.3138 | +0.74% |
| u4 | 51.5 MB | 3.5208 | +7.0% |

### Speed

SIMD attention and GELU took a 1,000-token prompt from 4.18 s to 2.71 s, and
generation from 129 to 145 tokens/s at short context (91 to 123 at 968
tokens), with u8 still matching torch on 1,000 of 1,000 tokens. u4 is no
faster than u8: with one token per call each weight block is widened for a
single use, so generation is bound by compute, not memory bandwidth.

The LM head is the largest cost (54% of short-context generation: 38.6M
multiply-adds per token against 28.3M for all four layers).
`export_shortlist.py` fits a low-rank approximation of the embedding table
to the hidden states the model actually produces. The kernel scores every
token with it, keeps the top K, and rescores those exactly, so the logits it
keeps are bit-identical to the full head's (`shortlist_check.mjs`, 1,000
teacher-forced tokens):

| Shortlist | Speed | Top token kept | Top-40 kept |
| --- | ---: | ---: | ---: |
| rank 192, K 256 | 1.57× | 999/1000 | 98.3% |
| rank 256, K 256 | 1.40× | 1000/1000 | 99.1% |

Fitting to the hidden states matters: a plain SVD of the table keeps only
31–59% of the logit energy at these ranks, against 93–97%.

### u5: u8-like quality at u4's size

`quant_u5.py`: 5-bit codes in blocks of 32 with f16 scale and offset, fitted
by least squares (scale and offset refit given the codes, codes re-rounded,
then re-rounded against the stored f16 values). 24 bytes per block, 6.0 bits
per weight: byte-for-byte u4's size. In simulation (torch, the same 300
stories, plus greedy agreement with fp32 on 200 held-out prompts × 32
tokens):

| | Bits/weight | Perplexity gap | Top-1 = fp32 | Greedy tokens before divergence |
| --- | ---: | ---: | ---: | ---: |
| u4 min/max | 6.0 | +7.03% | 87.7% | 7.5 |
| u5 least-squares, f16 s/o | 6.0 | +0.74% | 94.7% | 14.5 |
| u6 least-squares | 8.0 | +0.52% | 96.8% | 20.3 |
| u8 min/max | 9.0 | +0.06% | 99.2% | 27.4 |

Most of the gain is the fifth bit (u5 min/max: +1.13%); least squares adds
the rest, and f16 scale/offset costs nothing measurable at any width. Near
fp32, perplexity flattens out while the agreement columns keep separating.

Decoding u5 inside the GEMM is slow: with one token per call each block
does about 20 SIMD ops of real work, and unpacking the fifth bit adds about
8 (x86 has no byte-wide SIMD shifts, so V8 synthesizes them).
`decoder_expand_u5` instead expands the file once at load into u8 codes
with f32 scale/offset, with bit-identical logits (measured before the SIMD
attention work):

| Decode, 300 tokens, one per call | File | Memory | Tokens/s |
| --- | ---: | ---: | ---: |
| u8 | 77.2 MB | 77.2 MB | 110 |
| u4 | 51.5 MB | 51.5 MB | 101 |
| u5, decoded in the GEMM | 51.5 MB | 51.5 MB | 57 |
| u5, expanded at load (0.3 s) | 51.5 MB | 85.7 MB | 98 |

## Bit-identical in every engine

`browser_check.mjs` runs `workload.mjs` unchanged in Node and in Chromium,
WebKit and Firefox (Playwright) and hashes every logits row the kernel
writes. All five configurations (u8, u4, u5, u5 expanded, u8 with the r192
K256 shortlist) are bit-identical to Node in every engine: 600 one-per-call
rows, 600 prefill rows and 300 greedy tokens each in Chromium 148 and WebKit
26.4, and 300 + 300 rows and 90 tokens in Firefox 150.

| Greedy tokens/s | Node | Chromium | WebKit |
| --- | ---: | ---: | ---: |
| u8 | 148 | 156 | 154 |
| u4 | 137 | 133 | 121 |
| u5, decoded in the GEMM | 74 | 76 | 72 |
| u5, expanded at load | 137 | 138 | 127 |
| u8 + shortlist | 234 | 239 | 244 |

Playwright's Firefox build runs this WASM 35–80× slower (1–4 tokens/s):
it appears to use only the baseline compiler. Whether stock Firefox does the
same is not yet checked.

## Is the output any good?

`score.mjs`: as a scorer, picking the true next sentence of a story from
four candidates (200 items), the u8 kernel makes the same choice as torch
fp32 on 200/200 items (summed log-likelihood; accuracy 0.805).

`instruct.mjs`: TinyStories-Instruct-33M on 50 "write a story using these
words" and 50 "summarize this story" items. Required words used: kernel u8
82.0%, torch fp32 80.7%. Summaries: ROUGE-1 F1 0.579 against 0.573, with
41 of 50 identical to torch's text. Prompt reading 460 tokens/s, generation
141.

`pragmatic.mjs`: 40 hand-written prompts in five categories, 8 each,
graded blind by an LLM judge (labels shuffled per item; PASS 1, PARTIAL ½).
Out of 8:

| | Grammar | Narrative | Instruction | Factual | Grounded |
| --- | ---: | ---: | ---: | ---: | ---: |
| TinyStories-33M | 7.0 | 6.5 | 2.0 | 5.5 | 2.0 |
| TinyStories-Instruct-33M | 7.5 | 6.0 | 6.0 | 3.5 | 3.0 |

Fluent, coherent stories, and the Instruct model follows its formats, but
a 33M model trained on children's stories can't answer questions from a
passage. A second blind pass over u8, u5 and u5 with the shortlist scored
them the same within judge noise (u5 22.0 and 26.5 of 40 against u8 21.5
and 26.0; regrading u8 agreed with the first pass on 35 and 36 of 40 items).

## The Llama kernel: SmolLM2

`llama_kernel.cpp` reads its shape from the blob header and adds RMSNorm,
rotate-half RoPE, grouped-query attention and SwiGLU; `bpe.mjs` gained
special tokens and digit splitting. u8 and u5 (expanded at load).

```bash
python3 export_llama.py 8                     # smollm2-135m-u8.bin + llama-tokenizer/
python3 export_llama.py 8 HuggingFaceTB/SmolLM2-360M-Instruct smollm2-360m
python3 llama_ref.py HuggingFaceTB/SmolLM2-135M-Instruct smollm2-135m 8
node llama_check.mjs smollm2-135m 8
THREADS=6 node llama_check.mjs smollm2-135m 8   # the same check on llama-mt.mjs
```

- Tokenizer: 10/10 test strings and 100/100 chat prompts identical to
  Hugging Face.
- Greedy chat replies identical to torch on every prompt checked.
- 1,000 teacher-forced tokens: the top token agrees on 997–999.
- Perplexity (360M): fp32 4.995, u8 5.007, u5 5.189. u5 costs +3.9% here
  against +0.74% on TinyStories. The largest logit difference is at
  position 0 (0.55 for 360M u8), where per-token int16 activations meet the
  model's outsized first-token activations.
- Speed, 360M, Node, one thread: prompt reading 41 tokens/s, generation 24.
  At about 30 GFLOP/s it is compute-bound like the GPT-Neo kernel, so
  threads are the lever. 135M generates 70–84 tokens/s.

### Threads

`llama-mt.mjs` and `llama-mt.web.mjs` are the same source built with
`-pthread`; `llama_set_threads(n)`, called before `llama_init`, picks up to
16 threads. The GEMM splits output rows across threads and attention splits
by (token, head); a futex-based pool spins briefly before sleeping, so a
one-token step doesn't pay a wake-up per matrix. Each thread computes whole
dot products in the same order as one thread would, so the output doesn't
depend on the thread count: `mt_check.mjs` hashes every logit of a
256-token prompt and 64 greedy tokens, and the hash is the same from
`llama.mjs` and from `llama-mt.mjs` at 1 to 8 threads, for 360M and 1.7B.

```bash
node mt_check.mjs llama-mt.mjs 6 smollm2-360m 8   # hash afe3fad5b2b7ee19…, speed
node mt_check.mjs llama.mjs 1 smollm2-360m 8      # the same hash, single-threaded
```

SmolLM2-1.7B-Instruct, u8, Node:

| Threads | Prompt reading (tokens/s) | Generation (tokens/s) |
| ---: | ---: | ---: |
| 1 | 9.8 | 6.4 |
| 2 | 18.0 | 10.8 |
| 4 | 31.2 | 14.6 |
| 6 | 38.7 | 16.5 |
| 8 | 40.9 | 15.2 |

360M goes from 52 to 205 tokens/s reading and from 27.7 to 66.6
generating. Prompt reading is compute-bound and scales about 4×.
Generation stops at about 2.6×: every token reads the whole 1.93 GB of
weights, and 16.5 tokens/s is about 32 GB/s, near this laptop's memory
bandwidth. 8 threads generate slower than 6, as the spinning workers
compete with Node's own threads; use the core count minus one or two.

### 1.7B

SmolLM2-1.7B has no grouped-query attention (32 KV heads), so its KV cache
is 393 KB per token in f32. The u8 blob is 1.93 GB, which is past 2 GB of
wasm32 addresses once the cache is added, so JavaScript reads pointers
unsigned (`>>> 0`, `>>> 2`). `export_llama.py` loads the checkpoint in its
own dtype and writes the blob straight to disk; `SKIP_DEQ=1` skips the
dequantized torch copy, and `llama_ref.py` then dequantizes from the blob.
`load_blob.mjs` reads a blob into the module's memory in 64 MB chunks, so
no second copy exists in JavaScript (process memory 2.6 GB rather than
4.4 GB).

```bash
SKIP_DEQ=1 python3 export_llama.py 8 HuggingFaceTB/SmolLM2-1.7B-Instruct smollm2-1.7b
python3 llama_ref.py HuggingFaceTB/SmolLM2-1.7B-Instruct smollm2-1.7b 8
THREADS=6 node llama_check.mjs smollm2-1.7b 8
```

- Greedy chat replies identical to torch on u8 weights (8/8, 19/19 and
  40/40 tokens).
- 1,000 teacher-forced tokens: the top token agrees on 997. The largest
  logit difference is again at position 0 (0.98), and falls to 0.09 by
  position 10 and 0.02 by 999.
- Perplexity: fp32 4.0089, u8 4.0018; u8 costs nothing measurable.

### u4, SmolLM3-3B and Qwen3-1.7B

Three additions take the kernel past SmolLM2:

- **u4 (format 4).** Blocks of 32 weights, two per byte (weight j in the
  low nibble of byte j, j+16 in the high), f32 scale and offset per block,
  read by the GEMM as stored. It halves u8's memory, for models whose u8
  weights would not fit in wasm32's 4 GB.
- **No-RoPE layers.** A 64-bit mask in the header (int32 fields 12-13)
  names layers that attend without rotary embeddings (SmolLM3's every
  fourth layer).
- **Per-head q/k RMSNorm.** Header field 14 holds flags; with bit 0 set,
  each layer carries q_norm and k_norm (HD weights each, after attn_norm)
  and every query and key head is RMS-normalized before RoPE (Qwen3).

Blobs written before these fields existed have zeros there and read as
before (360M u8 still hashes afe3fad5). `export_llama.py` now reads the
checkpoint's safetensors one tensor at a time (a 3B model exports in
7.3 GB), takes `head_dim` from the config (Qwen3's 128 is not D/H), and
writes the tokenizer's own split regex, `ignore_merges` and Unicode
normalizer (Qwen's NFC) for `bpe.mjs`.

```bash
python3 export_llama.py 4 HuggingFaceTB/SmolLM3-3B smollm3-3b
REF_DTYPE=bf16 python3 llama_ref.py HuggingFaceTB/SmolLM3-3B smollm3-3b 4
THREADS=6 node llama_check.mjs smollm3-3b 4

SKIP_DEQ=1 python3 export_llama.py 8 Qwen/Qwen3-1.7B qwen3-1.7b
python3 llama_ref.py Qwen/Qwen3-1.7B qwen3-1.7b 8
THREADS=6 node llama_check.mjs qwen3-1.7b 8
```

- **u4 on 360M:** the kernel matches torch on the same u4 weights (998 of
  1,000 teacher-forced tokens), but perplexity goes from 4.995 to 5.829.
  Naive min/max u4 is too lossy to be the answer for larger models either.
- **SmolLM3-3B, u4:** 2.31 GB blob, 2.8 GB process memory, 6 threads read
  10 tokens/s and generate 7. Without room for a dequantized f32 copy, the
  reference is the unquantized bf16 model, so this measures quantization:
  the top token agrees on 887 of 1,000, and greedy chat replies diverge
  within a few tokens. Not usable at this quantizer.
- **Qwen3-1.7B, u8:** 1.94 GB blob. A 4-layer random-weight Qwen3 (HD 128
  with D/H 64) matches torch on 1,000 of 1,000 tokens (largest logit
  difference 0.0003). The real model: 1,000 of 1,000 teacher-forced
  tokens, perplexity fp32 6.106 and u8 6.084; greedy chat replies match for
  8/8 and 40/40 tokens and part at token 13 of the third, a near tie.
  Tokenizer: 1,209 of 1,209 test cases identical to Hugging Face. 6
  threads read 34 tokens/s and generate 14. Qwen3-1.7B has no separate
  instruct release; the chat template's `enable_thinking=False`
  (`llama_ref.py`, `rag_ref.py`) opens each reply with an empty
  `<think></think>` block.

### Chat

```bash
node chat.mjs                                     # SmolLM2-1.7B, a conversation on stdin
node chat.mjs --model smollm2-360m "What is the capital of France?"
node chat.mjs --temp 0.7 --seed 3                 # sampled, repeatable
```

`chat.mjs` (run from this directory, after exporting the model) uses
SmolLM2's chat template and keeps the conversation in the KV cache, so each
turn reads only its new tokens (up to 2,048 in all). It defaults to greedy
decoding; with `--temp` it samples from the top-p 0.9 set with a seeded
generator. Replies are fluent, but 1.7B reasons poorly: it is a
demonstration of the kernel, not a useful assistant.

```bash
node chat.mjs --model smollm2-360m --pack path/to/pack.pikelet "Who painted the Mona Lisa?"
```

With `--pack`, each question is answered from the pack's top `--k`
passages (default 3, hybrid search) under `rag_ref.py`'s grounded prompt,
the setup measured in [Answering from a pack](#answering-from-a-pack). The
passage titles are printed to stderr. Each question stands alone: the cache
is cleared between them, because three passages can take a quarter of the
2,048 positions or, on a pack with long records, most of them. A prompt that
would pass 2,048 stops with an error, and a lower `--k` fixes it. Before
generating, the name check from `rag_score.mjs` runs. If a capitalized word
after the first, or a word with a digit, appears in none of the passages,
the reply is "Not in the pack." and the model is not run.

`--model qwen3-1.7b` uses Qwen3's template with thinking off; the name
check is off by default for it (`--names-check on|off`), since it declines
on its own. Two options are for open questions rather than facts:

```bash
node chat.mjs --model qwen3-1.7b --style discuss --pack path/to/pack.pikelet "What does Mill say about liberty?"
node chat.mjs --model qwen3-1.7b --style discuss --think --temp 0.6 --pack path/to/pack.pikelet \
  --queries "nature does not act for an end; final causes|every action aims at some good" \
  "Can something have meaning without having a purpose?"
```

- `--style discuss` asks for one short paragraph drawn only from the top 5
  passages, citing them as [1], [2], and saying what they leave open. It
  first searches the question plus three queries the model writes, merged
  by rank (`--expand off` skips them; `--queries "a|b|c"` supplies them).
- `--think` (Qwen3) lets the model reason before answering, with 4,096
  positions and up to 1,536 new tokens. Qwen recommends sampling
  (`--temp 0.6`) in this mode.

On a pack of 25 public-domain philosophy texts this is at the limit of a
1.7B model. Its own rewrites mostly paraphrase the question, so a question
in today's words ("meaning", "purpose") misses texts that say "final
causes" or "an end"; hand-written `--queries` in the authors' terms find
them. With the right passages and `--think` it gives a structured answer
but misattributes (one speaker's argument in a dialogue to another, a
passage to the wrong author).

### Tracing what the model does

`--trace` runs the same kernel built with `-DLLAMA_TRACE` (`llama-trace.mjs`,
from `build.sh`; the shipped builds compile without it and stay
byte-identical). For the prompt's last token and every generated token it
prints a summary to stderr and writes a JSON file per token under
`--trace-dir` (default `trace-out/<time>`):

```bash
node chat.mjs --model qwen3-1.7b --trace "Which planet is known as the Red Planet?"
node chat.mjs --model qwen3-1.7b --trace --trace-prompt-rows 8 --trace-top 10 --trace-raw --trace-dir trace-out/mars "..."
```

- **output**: the next-token distribution (top 10, entropy) and the token taken.
- **lens**: a logit lens after every layer's attention and MLP: top tokens,
  and the taken token's probability and rank, so you can see the layer where
  the answer appears.
- **dla**: direct logit attribution of the taken token, and of its margin
  over the runner-up, to the embedding, each layer's attention and MLP, every
  head and the top MLP neurons. It linearizes the final RMSNorm at the final
  residual, so the parts sum to the final logit.
- **heads**: for every head, what it attends to (positions and their tokens),
  attention entropy, the weight on position 0 (the attention sink), its output
  norm and its attribution.
- **norms**: residual, attention and MLP output norms per layer.

`--trace-prompt-rows n` traces the prompt's last n tokens, each against the
prompt token that follows it. `--trace-raw` also dumps the captured arrays
(residual stream at each of the 4 points per layer, attention probabilities,
per-head contributions, MLP activations; about 9 MB per token on a 1.7B
model), with a `.raw.json` giving their shapes. Tracing adds about a second
per token on Qwen3-1.7B, and the reply is identical to an untraced run. On
Qwen3-1.7B, the per-head contributions sum to each layer's attention output
within 0.08%. They are computed in f32, while the forward uses int16
activations. `--trace-raw` also writes each head's attention context
(`.ctx.f32`), which `--intervene` can patch from.

### Editing heads and neurons

[CHEATSHEET.md](CHEATSHEET.md) collects every tracing and intervention flag, with recipes.

`--intervene` (repeatable, or comma-separated) changes individual attention
heads and MLP neurons while the model runs, on the same trace build, with or
without `--trace`:

```bash
node chat.mjs --model smollm2-135m --intervene 'L23H4*0' "..."          # zero-ablate layer 23, head 4
node chat.mjs --model smollm2-135m --intervene 'L23H4*2@41' "..."       # double it, at position 41 only
node chat.mjs --model smollm2-135m --intervene 'L25N100=7@reply' "..."  # hold a neuron at 7 while replying
node chat.mjs --model smollm2-135m --intervene 'L*H5*0,L12N*+0.5' "..." # head 5 everywhere; add to all of layer 12's MLP
node chat.mjs --model smollm2-135m --intervene 'L23H4=trace-out/fr/turn1-tok0005@41' "..."  # patch from a --trace-raw dump
```

A spec is `L<layer>H<head>` or `L<layer>N<neuron>` (`*` = all), then `*k`
(scale), `=v` (set) or `+v` (add), where v is a number or a `--trace-raw`
dump's path without extension (optionally `#row`; default its last captured
row), then optionally `@all`, `@12`, `@10-20`, `@10-`, `@prompt` or `@reply`
(the forwards that choose reply tokens). A head is edited at its attention
context, the slice of the Wo input that belongs to it, so scaling it scales
exactly that head's contribution to the residual stream. A neuron is edited at
its SwiGLU activation. Edits at a position reach later tokens through the KV
cache. `intervene.mjs` has the details.

With `--trace` everything traced is the edited model, and each JSON lists
the edits. Identity edits (`L*H**1,L*N**1`) leave replies byte-identical on
SmolLM2-135M and Qwen3-1.7B, and patching a run with its own dump reproduces
its logits exactly. Editing every head and neuron in every layer costs about
7% of generation speed.

Patching finds where a model's answer comes from. With SmolLM2-135M, "What is
the capital of Italy?" gets "...is Rome". Patching in the France run's values
at position 41, where the city is chosen, a layer at a time, moves the answer
only at layer 23's attention, and of its 9 heads only head 4 does it alone:
`L23H4=<france dump>@41` makes the reply "The capital of Italy is Paris." That
head attends to the country tokens. Zeroing it alone leaves "Rome", because
heads 1 and 5 carry the same information.

## Answering from a pack

**SQuAD v2** (`grounded_items.py`, `grounded.mjs`; 100 questions, 70
answerable, 30 whose paragraph is on topic but lacks the answer).
SmolLM2-360M, reply contains a gold answer: torch fp32 64.3%, torch u8
65.7%, kernel u8 64.3%, kernel u5 61.4%. It rarely abstains on the
unanswerable ones (6.7% for u8; u5 23.3%, at the cost of 18.6% false
abstentions). Faithful kernel, but a 360M model is short of a useful
grounded-QA bar.

**Pack-native questions** (`pack_sample.mjs`, `pack_rag_retrieve.mjs`,
`rag_ref.py`, `rag_score.mjs`, `kernel_run.mjs`). 100 questions written by
an LLM from 140 passages sampled from the Simple English Wikipedia pack
(`data/pack_qa_items.json`, checked in): 70 answerable from the passage, 15
asking for a detail the passage lacks, 15 about things that don't exist.
For 57 of the 70, the pack's hybrid retrieval ranks a passage containing
the answer first, and for 69 it has one in the top 3. SmolLM2-360M u8:

| Condition | Answerable correct | Declined (of 30) |
| --- | ---: | ---: |
| No passages | 2/70 | 4/30 |
| Top passage | 48/70 | 1/30 |
| Top 3 passages | 54/70 | 0/30 |
| Top 3 + name check | 53/70 | 18/30 (all 15 fictional) |

The model alone answers almost nothing and rarely declines. With the
passages it answers most questions, but it declines almost nothing. The name
check (`rag_score.mjs`, gate `names`) declines when a capitalized word or
number from the question appears in none of the passages, which is the same
signal as a search result's `grounding.uncovered`. It cut confident errors
from 46 to 26 at the cost of one correct answer; checking that every word of
the answer appears in the passages (gate `support`) cut them to 30 but cost
seven. The pack's own `matchQuality` didn't help: this copy of the pack
predates the relevance calibrator and rated all 100 questions "strong".
(Pikelet 0.17 removed `matchQuality`. The `verdict` gate in `rag_score.mjs`
and the `matchQuality` columns in `pack_coverage.mjs` and
`pack_rag_retrieve.mjs` record these pre-0.17 measurements; under 0.17 those
fields read as undefined.)

The kernel gives the same reply as torch on all 100 top-3 items (prompt
reading 38 tokens/s, so a 561-token prompt takes 14.6 s; generation 21
tokens/s).

Larger models, top 3 passages, u8 on the kernel at 6 threads:

| Model | Gate | Answerable correct | Declined (of 30) | Confident errors |
| --- | --- | ---: | ---: | ---: |
| SmolLM2-1.7B | none | 52/70 | 14/30 | 27 |
| SmolLM2-1.7B | names | 50/70 | 24/30 | 16 |
| Qwen3-1.7B | none | 66/70 | 29/30 | 2 |
| Qwen3-1.7B | names | 64/70 | 29/30 | 2 |

SmolLM2-1.7B declines more than 360M but reads worse: it declines seven
questions whose answer is in the top passage, and some replies just echo
the question. Qwen3-1.7B gets 95 of 100 right (an answer or a correct
decline) with no gate; the name check only turns two of its correct answers
into declines. Its kernel replies match torch on 97 of 100 (prompt reading
34 tokens/s, 15.9 s for a mean 549-token prompt; generation 14 tokens/s).

```bash
DEVICE=cpu python3 rag_ref.py Qwen/Qwen3-1.7B qwen3-1.7b fp32 rag3
THREADS=6 node kernel_run.mjs qwen3-1.7b 8 rag_out-qwen3-1.7b-fp32-rag3.json
node rag_score.mjs rag_out-qwen3-1.7b-kernel-u8-rag3.json
```

`rag_ref.py`'s `PROMPT=quote` (quote the supporting sentence, then answer)
and `PROMPT=answer` (no decline instruction) were tried on SmolLM2-1.7B and
did worse: without the decline line it never declines, and it paraphrases
rather than copies the sentence. `ITEMS=a01,u03` runs a subset.

## Streaming the vocabulary (simulation)

`record_candidates.mjs` and `remote_rows_sim.py` ask whether the exact
embedding rows for the shortlist's rescoring (576 bytes each in u5) could be
range-read from a pack on demand instead of shipped. TinyStories generation
touches 11.7k of the 50,257 rows at K 128 and 15.9k at K 256. Ordered by how
often each row is a candidate (not by token id), with a 16 MB row cache at
K 128 seeded with the hottest rows, fewer than 1% of steps wait on a fetch. In practice that means
shipping a hot prefix and fetching the rare tail, and a fetch must block
rather than fall back to the approximate score, or output would depend on
network timing. TinyStories' vocabulary is narrow, so this is optimistic for
general text. The same idea applies to encoders, where input rows are known
as soon as the text is tokenized.

## Not done

- The threaded build in a browser (`llama-mt.web.mjs` in a worker, on a
  cross-origin-isolated page).
- A ring-buffer cache for GPT-Neo's local layers.
- GPT-2 124M.
- Firefox outside Playwright.

## Data and licenses

TinyStories data and models (roneneldan/TinyStories, CDLA-Sharing-1.0):
`score_items.json` and `instruct_items.json` hold token ids and text
derived from its validation files. SmolLM2 and SmolLM3 (HuggingFaceTB,
Apache-2.0). Qwen3 (Qwen, Apache-2.0). SQuAD
v2 (CC BY-SA 4.0) is downloaded by `grounded_items.py`, not checked in.
`data/pack_qa_items.json` quotes answers from Simple English Wikipedia
(CC BY-SA 4.0); the pack is at
`https://pub-6da2384a3bca4a44b2b2fa29a94cc811.r2.dev/wikipedia.pikelet`
(648.5 MiB; save it as `data/wikipedia.pikelet`).
