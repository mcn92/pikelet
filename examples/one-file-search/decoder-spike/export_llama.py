"""A Llama-architecture checkpoint (SmolLM2 by default) -> llama_kernel.cpp's blob:
`python3 export_llama.py [8|5|4] [hf id] [name]` writes <name>-u<bits>.bin
(u8 in blocks of 64; u5 in blocks of 32, see quant_u5.py, its rows' high-bit
plane padded to a multiple of 128 weights; or u4 in blocks of 32, f32 s/o,
weight j of a block in the low nibble of byte j and j+16 in the high) and the
tokenizer as llama-tokenizer/<name>.json (vocab, merges, special tokens).

Blob: a 64-byte header of int32 fields (magic 'LLM1', V, D, F, L, H, KVH,
HD, format, tied), f32 fields (rope_theta, rms_eps), and the no-RoPE layer
mask as two int32 (low, high: bit i set when layer i has no rotary
embeddings, SmolLM3's no_rope_layers), then flags (int32; bit 0: per-head
q/k RMSNorm, Qwen3), padded to 64 bytes;
then embed (V x D); per layer: attn_norm (D), with the q/k-norm flag q_norm
(HD) and k_norm (HD), wq (H*HD x D), wk (KVH*HD x
D), wv (KVH*HD x D), wo (D x H*HD), ffn_norm (D), w_gate (F x D), w_up
(F x D), w_down (D x F); final norm (D); lm_head (V x D) only if untied.
Every array is a multiple of 16 bytes, as in export_decoder.py."""
import json
import os
import sys
from pathlib import Path

import numpy as np
import torch
from huggingface_hub import snapshot_download
from safetensors import safe_open
from transformers import AutoConfig, AutoTokenizer
from quant_u5 import quant_u5, pack_u5

HERE = Path(__file__).resolve().parent
BITS = int(sys.argv[1]) if len(sys.argv) > 1 else 8
MODEL = sys.argv[2] if len(sys.argv) > 2 else 'HuggingFaceTB/SmolLM2-135M-Instruct'
NAME = sys.argv[3] if len(sys.argv) > 3 else 'smollm2-135m'
assert BITS in (8, 5, 4)

# Tensors are read one at a time from the checkpoint's safetensors files, in
# their own dtype (bf16 for SmolLM2/3), and become f32 only while written,
# which is exact: the blob is the same as from an f32 load, and a 3B model
# exports in a few GB. SKIP_DEQ=1 also skips the dequantized copy (.deq.pt,
# for llama_ref.py), which a 1.7B model cannot hold in 11 GB.
SKIP_DEQ = os.environ.get('SKIP_DEQ') == '1'
cfg = AutoConfig.from_pretrained(MODEL)
assert cfg.hidden_act == 'silu' and not getattr(cfg, 'attention_bias', False) and cfg.rope_scaling is None
assert not getattr(cfg, 'use_sliding_window', False)
ckpt = Path(MODEL) if Path(MODEL).is_dir() else Path(snapshot_download(MODEL, allow_patterns=['*.safetensors', '*.json']))
files = {}
for f in sorted(ckpt.glob('*.safetensors')):
    h = safe_open(str(f), framework='pt')
    for k in h.keys():
        files[k] = h


class F32View:
    def __getitem__(self, k):
        return files[k].get_tensor(k).float().numpy()


sd = F32View()
V, D, F, L = cfg.vocab_size, cfg.hidden_size, cfg.intermediate_size, cfg.num_hidden_layers
H, KVH = cfg.num_attention_heads, cfg.num_key_value_heads
HD = getattr(cfg, 'head_dim', None) or D // H
tied = bool(cfg.tie_word_embeddings)


def quant_u8(w):
    rows, cols = w.shape
    c = w.reshape(rows, cols // 64, 64)
    lo, hi = c.min(2), c.max(2)
    scale = np.where(hi - lo <= 0, 1e-12, (hi - lo) / 255).astype(np.float32)
    q = np.clip(np.round((c - lo[..., None]) / scale[..., None]), 0, 255).astype(np.uint8)
    deq = (q.astype(np.float32) * scale[..., None] + lo[..., None]).reshape(rows, cols)
    return q.reshape(rows, cols), scale, lo.astype(np.float32), deq


# Written to the file as it goes: a 3B model's blob (2.3 GB at u4) cannot
# be held in memory beside the checkpoint in 11 GB.
out_path = HERE / f'{NAME}-u{BITS}.bin'
blob = open(out_path, 'wb')
deq_sd = {}


def emit(arr):
    assert blob.tell() % 16 == 0
    blob.write(np.ascontiguousarray(arr).tobytes())


def quant_u4(w):
    rows, cols = w.shape
    c = w.reshape(rows, cols // 32, 32)
    lo, hi = c.min(2), c.max(2)
    scale = np.where(hi - lo <= 0, 1e-12, (hi - lo) / 15).astype(np.float32)
    q = np.clip(np.round((c - lo[..., None]) / scale[..., None]), 0, 15).astype(np.uint8)
    deq = (q.astype(np.float32) * scale[..., None] + lo[..., None]).reshape(rows, cols)
    packed = (q[:, :, :16] | (q[:, :, 16:] << 4)).astype(np.uint8).reshape(rows, cols // 2)
    return packed, scale, lo.astype(np.float32), deq


def emit_quant(name):
    if BITS == 5:
        # pack_u5's high-bit plane runs in groups of 128 weights; SmolLM2's
        # D (576, 960) is not a multiple of 128, so each row's codes are
        # zero-padded to one for that plane (ceil(cols / 128) * 16 bytes per
        # row) and the nibble plane is cut back to cols / 2. llama_kernel.cpp only
        # reads u5 when expanding it (format 6), never in the GEMM.
        q, s16, o16, deq = quant_u5(sd[name])
        rows, cols = q.shape
        pad = -cols % 128
        nib, hib = pack_u5(np.pad(q, ((0, 0), (0, pad))))
        emit(nib[:, :cols // 2]); emit(hib); emit(s16); emit(o16)
    elif BITS == 4:
        q, s, o, deq = quant_u4(sd[name])
        emit(q); emit(s); emit(o)
    else:
        q, s, o, deq = quant_u8(sd[name])
        emit(q); emit(s); emit(o)
    if not SKIP_DEQ:
        deq_sd[name] = deq


header = np.zeros(16, dtype=np.int32)
header[:10] = [0x314D4C4C, V, D, F, L, H, KVH, HD, BITS, int(tied)]
header[10:12] = np.array([cfg.rope_theta, cfg.rms_norm_eps], dtype=np.float32).view(np.int32)
nope = sum(1 << i for i, use in enumerate(getattr(cfg, 'no_rope_layers', None) or [1] * L) if not use)
assert L <= 64
header[12:14] = np.array([nope & 0xFFFFFFFF, nope >> 32], dtype=np.uint32).view(np.int32)
qknorm = 'model.layers.0.self_attn.q_norm.weight' in files
header[14] = int(qknorm)
emit(header)
emit_quant('model.embed_tokens.weight')
for i in range(L):
    p = f'model.layers.{i}.'
    emit(sd[p + 'input_layernorm.weight'])
    if qknorm:
        emit(sd[p + 'self_attn.q_norm.weight']); emit(sd[p + 'self_attn.k_norm.weight'])
    for w in ('q_proj', 'k_proj', 'v_proj', 'o_proj'):
        emit_quant(p + f'self_attn.{w}.weight')
    emit(sd[p + 'post_attention_layernorm.weight'])
    for w in ('gate_proj', 'up_proj', 'down_proj'):
        emit_quant(p + f'mlp.{w}.weight')
emit(sd['model.norm.weight'])
if not tied:
    emit_quant('lm_head.weight')
size = blob.tell()
blob.close()
print(f'{out_path.name} {size / 1e6:.1f} MB  V={V} D={D} F={F} L={L} H={H} KVH={KVH} HD={HD} tied={tied} no-RoPE mask={nope:#x} qk-norm={qknorm}')

# The dequantized weights, for torch references of exactly what the blob holds.
if not SKIP_DEQ:
    torch.save({k: torch.from_numpy(v) for k, v in deq_sd.items()}, HERE / f'{NAME}-u{BITS}.deq.pt')

tok = AutoTokenizer.from_pretrained(MODEL)
tj = json.loads(tok.backend_tokenizer.to_str())
merges = [m if isinstance(m, str) else ' '.join(m) for m in tj['model']['merges']]
specials = {t['content']: t['id'] for t in tj['added_tokens']}
digits = any(p.get('type') == 'Digits' for p in (tj['pre_tokenizer'].get('pretokenizers') or [tj['pre_tokenizer']]))
# A Split pre-tokenizer's regex (Llama-3 style), made JavaScript-compatible:
# its case-insensitive group (?i:...) is spelled out, as not every engine
# bpe.mjs runs in has regexp modifiers.
split = [p for p in (tj['pre_tokenizer'].get('pretokenizers') or [tj['pre_tokenizer']]) if p.get('type') == 'Split']
pattern = None
if split:
    pattern = split[0]['pattern']['Regex']
    ci = "(?i:'s|'t|'re|'ve|'m|'ll|'d)"
    if ci in pattern:
        alts = [''.join(f'[{c.lower()}{c.upper()}]' if c.isalpha() else c for c in a) for a in ci[4:-1].split('|')]
        pattern = pattern.replace(ci, '(?:' + '|'.join(alts) + ')')
    assert '(?i' not in pattern, pattern
# A Unicode normalizer (Qwen's NFC) runs on the text before splitting.
nz = tj.get('normalizer')
normalizer = None
if nz:
    assert nz['type'] in ('NFC', 'NFKC', 'NFD', 'NFKD'), nz
    normalizer = nz['type']
out = HERE / 'llama-tokenizer'
out.mkdir(exist_ok=True)
(out / f'{NAME}.json').write_text(json.dumps({'vocab': tj['model']['vocab'], 'merges': merges, 'specials': specials,
                                               'individualDigits': digits, 'eos': tok.eos_token_id,
                                               **({'pattern': pattern} if pattern else {}),
                                               **({'ignoreMerges': True} if tj['model'].get('ignore_merges') else {}),
                                               **({'normalize': normalizer} if normalizer else {})}))
