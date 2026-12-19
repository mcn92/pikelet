// Llama-architecture decoder (SmolLM2 and the like) over the same
// block-affine weights and integer GEMM as decoder.cpp: activations quantized
// to int16 per token, i32x4.dot_i16x8_s per weight block. Differences from
// the GPT-Neo kernel: the model's shape comes from the blob's header
// (export_llama.py) instead of constants, so buffers are allocated by
// llama_init; RMSNorm instead of LayerNorm; rotary position embeddings
// (rotate-half, as Hugging Face's Llama) instead of a position table;
// grouped-query attention scaled by 1/sqrt(HD) with no window; a SwiGLU FFN
// (silu(gate) * up, then down) and no biases. Weight formats: 8 (u8 blocks
// of 64, f32 s/o), 4 (u4 blocks of 32, f32 s/o, read by the GEMM as stored:
// half the memory of 8, for models whose u8 weights would not fit in wasm32)
// and 6 (u5 expanded at load by llama_expand_u5: u8 codes in blocks of 32,
// f32 s/o). The u5 file format (5) is only read by the expansion. Layers
// named in the header's no-RoPE mask (SmolLM3's every fourth layer) attend
// without rotary embeddings. With the header's q/k-norm flag (Qwen3), each
// head's query and key vectors get an RMSNorm over the head (weights HD,
// shared by all heads of a layer) before the rotary embedding.
//
// Built with -pthread (llama-mt.mjs), llama_set_threads(n) starts n-1 worker
// threads sharing the module's memory. Each GEMM splits its output rows
// across them and attention splits its (token, head) pairs, so every output
// value is computed by the same instructions as in the single-thread build:
// logits are bit-identical for any thread count.
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <math.h>
#include <wasm_simd128.h>
#ifdef __EMSCRIPTEN_PTHREADS__
#include <pthread.h>
#include <atomic>
#include <emscripten/threading.h>
#endif

namespace {

constexpr int B8 = 64, QB = 32, MAXSEQ = 256, MAXL = 64, MAXHD = 128;
constexpr int32_t MAGIC = 0x314D4C4C;  // "LLM1"

int V, D, F, L, H, KVH, HD, KVD, QD, MAXCTX, g_fmt;
bool g_tied;
uint64_t g_nope;  // bit i: layer i uses no rotary embeddings
bool g_qknorm;    // per-head RMSNorm on q and k (Qwen3)
float g_theta, g_eps;

struct QuantMat { const uint8_t* q; const uint8_t* h; const void* s; const void* o; };
struct Layer { const float *attn_norm, *ffn_norm, *q_norm, *k_norm; QuantMat wq, wk, wv, wo, wg, wu, wd; };
struct Layout { QuantMat embed, head; Layer layer[MAXL]; const float* norm; };

const uint8_t* cur;
const float* take_f32(int n) { const float* p = (const float*)cur; cur += (size_t)n * 4; return p; }
// Format 5 (u5 file): nibble plane rows*cols/2, high-bit plane
// rows*ceil(cols/128)*16, f16 s/o per block of 32. Format 4: nibble plane
// rows*cols/2 (per block of 32, weight j in the low nibble of byte j and
// j+16 in the high), f32 s/o per block of 32. Formats 8 and 6: u8 codes,
// f32 s/o per block of 64 (8) or 32 (6).
QuantMat take_quant(int fmt, int rows, int cols) {
    QuantMat m;
    const size_t n = (size_t)rows * cols;
    m.q = cur; cur += (fmt == 5 || fmt == 4) ? n / 2 : n;
    m.h = cur; if (fmt == 5) cur += (size_t)rows * ((cols + 127) / 128) * 16;
    const size_t nb = n / (fmt == 8 ? B8 : QB), sb = fmt == 5 ? 2 : 4;
    m.s = cur; cur += nb * sb;
    m.o = cur; cur += nb * sb;
    return m;
}
void fill_layout(const uint8_t* blob, int fmt, Layout& lay) {
    cur = blob + 64;
    lay.embed = take_quant(fmt, V, D);
    for (int i = 0; i < L; i++) {
        Layer& ly = lay.layer[i];
        ly.attn_norm = take_f32(D);
        ly.q_norm = g_qknorm ? take_f32(HD) : nullptr;
        ly.k_norm = g_qknorm ? take_f32(HD) : nullptr;
        ly.wq = take_quant(fmt, QD, D); ly.wk = take_quant(fmt, KVD, D); ly.wv = take_quant(fmt, KVD, D);
        ly.wo = take_quant(fmt, D, QD);
        ly.ffn_norm = take_f32(D);
        ly.wg = take_quant(fmt, F, D); ly.wu = take_quant(fmt, F, D); ly.wd = take_quant(fmt, D, F);
    }
    lay.norm = take_f32(D);
    lay.head = g_tied ? lay.embed : take_quant(fmt, V, D);
}

// Per-token int16 activations and per-block exact sums.
int16_t* g_xq;
float* g_xs;
float* g_xsum;   // per block of 32
float* g_xsum8;  // per block of 64

void quantize_acts(const float* X, int seq, int cols) {
    const int nb = cols / QB;
    for (int t = 0; t < seq; t++) {
        const float* x = X + (size_t)t * cols;
        float m = 0.f;
        for (int c = 0; c < cols; c++) { const float a = fabsf(x[c]); if (a > m) m = a; }
        const float inv = m > 0.f ? 32767.f / m : 0.f;
        g_xs[t] = m / 32767.f;
        int16_t* q = g_xq + (size_t)t * cols;
        const v128_t vinv = wasm_f32x4_splat(inv);
        for (int c = 0; c < cols; c += 8) {
            const v128_t a = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_nearest(wasm_f32x4_mul(wasm_v128_load(x + c), vinv)));
            const v128_t b = wasm_i32x4_trunc_sat_f32x4(wasm_f32x4_nearest(wasm_f32x4_mul(wasm_v128_load(x + c + 4), vinv)));
            wasm_v128_store(q + c, wasm_i16x8_narrow_i32x4(a, b));
        }
        for (int b = 0; b < nb; b++) {
            float sum = 0.f;
            for (int c = 0; c < QB; c++) sum += x[b * QB + c];
            g_xsum[t * nb + b] = sum;
        }
        for (int b = 0; b < cols / B8; b++) g_xsum8[t * (cols / B8) + b] = g_xsum[t * nb + 2 * b] + g_xsum[t * nb + 2 * b + 1];
    }
}

// decoder.cpp's gemm_int_tile for u8 codes (formats 8 and 6) and u4 nibbles
// (format 4).
template <int NT, int FMT>
void gemm_int_tile(const QuantMat& m, int r0, int r1, int rows, int cols, int t0, float* Y) {
    constexpr int BS = FMT == 8 ? B8 : QB;
    constexpr int NV = BS / 8;
    constexpr bool NIB = FMT == 4;
    const int nblocks = cols / BS;
    const size_t rowBytes = NIB ? (size_t)cols / 2 : (size_t)cols;
    const int16_t* xq0 = g_xq + (size_t)t0 * cols;
    const float* xsum0 = (FMT == 8 ? g_xsum8 : g_xsum) + t0 * nblocks;
    const float* S = (const float*)m.s;
    const float* O = (const float*)m.o;
    for (int r = r0; r < r1; r++) {
        const uint8_t* arow = m.q + (size_t)r * rowBytes;
        const size_t sbase = (size_t)r * nblocks;
        v128_t facc[NT];
        float off[NT];
        for (int t = 0; t < NT; t++) { facc[t] = wasm_f32x4_const_splat(0.f); off[t] = 0.f; }
        for (int b = 0; b < nblocks; b++) {
            v128_t w[NV];
            if constexpr (NIB) {
                const v128_t packed = wasm_v128_load(arow + b * (QB / 2));
                const v128_t lo = wasm_v128_and(packed, wasm_u8x16_splat(0x0F));
                const v128_t hi = wasm_u8x16_shr(packed, 4);
                w[0] = wasm_u16x8_extend_low_u8x16(lo);
                w[1] = wasm_u16x8_extend_high_u8x16(lo);
                w[2] = wasm_u16x8_extend_low_u8x16(hi);
                w[3] = wasm_u16x8_extend_high_u8x16(hi);
            } else {
                for (int c = 0; c < BS; c += 16) {
                    const v128_t bytes = wasm_v128_load(arow + b * BS + c);
                    w[c / 8] = wasm_u16x8_extend_low_u8x16(bytes);
                    w[c / 8 + 1] = wasm_u16x8_extend_high_u8x16(bytes);
                }
            }
            const v128_t sv = wasm_f32x4_splat(S[sbase + b]);
            const float ob = O[sbase + b];
            for (int t = 0; t < NT; t++) {
                const int16_t* xq = xq0 + (size_t)t * cols + b * BS;
                v128_t vacc = wasm_i32x4_dot_i16x8(w[0], wasm_v128_load(xq));
                for (int k = 1; k < NV; k++) vacc = wasm_i32x4_add(vacc, wasm_i32x4_dot_i16x8(w[k], wasm_v128_load(xq + 8 * k)));
                facc[t] = wasm_f32x4_add(facc[t], wasm_f32x4_mul(wasm_f32x4_convert_i32x4(vacc), sv));
                off[t] += ob * xsum0[t * nblocks + b];
            }
        }
        for (int t = 0; t < NT; t++) {
            const float dot = wasm_f32x4_extract_lane(facc[t], 0) + wasm_f32x4_extract_lane(facc[t], 1)
                + wasm_f32x4_extract_lane(facc[t], 2) + wasm_f32x4_extract_lane(facc[t], 3);
            Y[(size_t)(t0 + t) * rows + r] = g_xs[t0 + t] * dot + off[t];
        }
    }
}

// Output rows r0..r1 of Y = A X, for every token.
template <int FMT>
void gemm_q(const QuantMat& m, int r0, int r1, int rows, int cols, int seq, float* Y) {
    int t = 0;
    for (; t + 8 <= seq; t += 8) gemm_int_tile<8, FMT>(m, r0, r1, rows, cols, t, Y);
    for (; t + 4 <= seq; t += 4) gemm_int_tile<4, FMT>(m, r0, r1, rows, cols, t, Y);
    for (; t + 2 <= seq; t += 2) gemm_int_tile<2, FMT>(m, r0, r1, rows, cols, t, Y);
    for (; t < seq; t++) gemm_int_tile<1, FMT>(m, r0, r1, rows, cols, t, Y);
}

// --- Thread pool ------------------------------------------------------------
// parallel(fn, ctx) runs fn(ctx, i, n) for i in 0..n-1, i = 0 on the calling
// thread, and returns when all have finished. Workers spin briefly between
// jobs (a token runs hundreds of short ones) and then sleep on a futex.
typedef void (*JobFn)(void* ctx, int index, int count);
int g_threads = 1;
#ifdef __EMSCRIPTEN_PTHREADS__
std::atomic<uint32_t> g_epoch{0};
std::atomic<int> g_pending{0};
JobFn g_fn;
void* g_ctx;
constexpr int SPIN = 1 << 15;

void* worker_main(void* arg) {
    const int index = (int)(intptr_t)arg;
    uint32_t seen = 0;
    for (;;) {
        uint32_t e;
        int spins = 0;
        while ((e = g_epoch.load(std::memory_order_acquire)) == seen) {
            if (++spins < SPIN) continue;
            emscripten_futex_wait((volatile void*)&g_epoch, seen, INFINITY);
        }
        seen = e;
        g_fn(g_ctx, index, g_threads);
        g_pending.fetch_sub(1, std::memory_order_acq_rel);
    }
    return nullptr;
}
#endif

void parallel(JobFn fn, void* ctx) {
#ifdef __EMSCRIPTEN_PTHREADS__
    if (g_threads > 1) {
        g_fn = fn;
        g_ctx = ctx;
        g_pending.store(g_threads - 1, std::memory_order_relaxed);
        g_epoch.fetch_add(1, std::memory_order_release);
        emscripten_futex_wake((volatile void*)&g_epoch, g_threads - 1);
        fn(ctx, 0, g_threads);
        while (g_pending.load(std::memory_order_acquire) != 0) {}
        return;
    }
#endif
    fn(ctx, 0, 1);
}

// The share [lo, hi) of 0..n that part `index` of `count` takes.
inline void share(int n, int index, int count, int& lo, int& hi) {
    lo = (int)((int64_t)n * index / count);
    hi = (int)((int64_t)n * (index + 1) / count);
}

struct GemmJob { const QuantMat* m; int rows, cols, seq; float* Y; };
void gemm_part(void* p, int index, int count) {
    const GemmJob& j = *(const GemmJob*)p;
    int r0, r1;
    share(j.rows, index, count, r0, r1);
    if (r0 == r1) return;
    if (g_fmt == 6) gemm_q<6>(*j.m, r0, r1, j.rows, j.cols, j.seq, j.Y);
    else if (g_fmt == 4) gemm_q<4>(*j.m, r0, r1, j.rows, j.cols, j.seq, j.Y);
    else gemm_q<8>(*j.m, r0, r1, j.rows, j.cols, j.seq, j.Y);
}

// Y = A X; quantize=false reuses the previous call's activations.
void gemm(const QuantMat& m, int rows, int cols, const float* X, int seq, float* Y, bool quantize = true) {
    if (quantize) quantize_acts(X, seq, cols);
    GemmJob job{ &m, rows, cols, seq, Y };
    parallel(gemm_part, &job);
}

void dequant_row(const QuantMat& m, int row, int cols, float* out) {
    const int bs = g_fmt == 8 ? B8 : QB;
    const float* S = (const float*)m.s + (size_t)row * (cols / bs);
    const float* O = (const float*)m.o + (size_t)row * (cols / bs);
    if (g_fmt == 4) {
        const uint8_t* q = m.q + (size_t)row * cols / 2;
        for (int c = 0; c < cols; c++) {
            const int b = c / QB, k = c % QB;
            const int w = k < 16 ? q[b * 16 + k] & 0x0F : q[b * 16 + k - 16] >> 4;
            out[c] = (float)w * S[b] + O[b];
        }
        return;
    }
    const uint8_t* q = m.q + (size_t)row * cols;
    for (int c = 0; c < cols; c++) out[c] = (float)q[c] * S[c / bs] + O[c / bs];
}

void rmsnorm(const float* x, const float* g, float* y) {
    float ss = 0.f;
    for (int d = 0; d < D; d++) ss += x[d] * x[d];
    const float inv = 1.f / sqrtf(ss / D + g_eps);
    for (int d = 0; d < D; d++) y[d] = g[d] * (x[d] * inv);
}

// RMSNorm of one head vector (HD values) in place.
void headnorm(float* x, const float* g) {
    float ss = 0.f;
    for (int d = 0; d < HD; d++) ss += x[d] * x[d];
    const float inv = 1.f / sqrtf(ss / HD + g_eps);
    for (int d = 0; d < HD; d++) x[d] = g[d] * (x[d] * inv);
}

// exp(x) for x in [-88, 0] (decoder.cpp's Cephes expf).
inline v128_t exp_neg_f32x4(v128_t x) {
    x = wasm_f32x4_max(x, wasm_f32x4_splat(-87.3f));
    const v128_t n = wasm_f32x4_nearest(wasm_f32x4_mul(x, wasm_f32x4_splat(1.44269504f)));
    v128_t r = wasm_f32x4_sub(x, wasm_f32x4_mul(n, wasm_f32x4_splat(0.693359375f)));
    r = wasm_f32x4_sub(r, wasm_f32x4_mul(n, wasm_f32x4_splat(-2.12194440e-4f)));
    v128_t p = wasm_f32x4_splat(1.9875691500e-4f);
    p = wasm_f32x4_add(wasm_f32x4_mul(p, r), wasm_f32x4_splat(1.3981999507e-3f));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, r), wasm_f32x4_splat(8.3334519073e-3f));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, r), wasm_f32x4_splat(4.1665795894e-2f));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, r), wasm_f32x4_splat(1.6666665459e-1f));
    p = wasm_f32x4_add(wasm_f32x4_mul(p, r), wasm_f32x4_splat(5.0000001201e-1f));
    p = wasm_f32x4_add(wasm_f32x4_add(wasm_f32x4_mul(p, wasm_f32x4_mul(r, r)), r), wasm_f32x4_splat(1.f));
    const v128_t pow2n = wasm_i32x4_shl(wasm_i32x4_add(wasm_i32x4_trunc_sat_f32x4(n), wasm_i32x4_splat(127)), 23);
    return wasm_f32x4_mul(p, pow2n);
}

// silu(g) * u, four lanes at a time: sigmoid(g) = 1 / (1 + e) for g >= 0 and
// e / (1 + e) below, with e = exp(-|g|).
inline v128_t swiglu_f32x4(v128_t g, v128_t u) {
    const v128_t one = wasm_f32x4_splat(1.f);
    const v128_t e = exp_neg_f32x4(wasm_f32x4_neg(wasm_f32x4_abs(g)));
    const v128_t den = wasm_f32x4_add(one, e);
    const v128_t sig = wasm_v128_bitselect(wasm_f32x4_div(one, den), wasm_f32x4_div(e, den), wasm_f32x4_ge(g, wasm_f32x4_const_splat(0.f)));
    return wasm_f32x4_mul(wasm_f32x4_mul(g, sig), u);
}

inline float hsum(v128_t v) {
    return wasm_f32x4_extract_lane(v, 0) + wasm_f32x4_extract_lane(v, 1)
        + wasm_f32x4_extract_lane(v, 2) + wasm_f32x4_extract_lane(v, 3);
}

float* g_cos;  // MAXCTX x HD/2
float* g_sin;

// Rotate-half RoPE on one head vector at position pos: pairs (i, i + HD/2).
void rope(float* x, int pos) {
    const int half = HD / 2;
    const float* c = g_cos + (size_t)pos * half;
    const float* s = g_sin + (size_t)pos * half;
    for (int i = 0; i < half; i++) {
        const float a = x[i], b = x[i + half];
        x[i] = a * c[i] - b * s[i];
        x[i + half] = b * c[i] + a * s[i];
    }
}

// One query row (already scaled) against cached keys 0..i of one KV head
// (row stride KVD): scores, softmax, weighted sum of the cached values.
#ifdef LLAMA_TRACE
#define TRACE_PARAM , float* probs
#else
#define TRACE_PARAM
#endif
void attend(const float* q, const float* kc, const float* vc, int i, float* sc, float* out TRACE_PARAM) {
    const int hv = HD / 4;
    v128_t qv[MAXHD / 4];
    for (int k = 0; k < hv; k++) qv[k] = wasm_v128_load(q + 4 * k);
    const int n = i + 1;
    float mx = -1e30f;
    for (int j = 0; j < n; j++) {
        const float* kv = kc + (size_t)j * KVD;
        v128_t acc = wasm_f32x4_mul(qv[0], wasm_v128_load(kv));
        for (int k = 1; k < hv; k++) acc = wasm_f32x4_add(acc, wasm_f32x4_mul(qv[k], wasm_v128_load(kv + 4 * k)));
        const float s = hsum(acc);
        sc[j] = s;
        if (s > mx) mx = s;
    }
    const v128_t vmx = wasm_f32x4_splat(mx);
    for (int j = 0; j < n; j += 4) wasm_v128_store(sc + j, exp_neg_f32x4(wasm_f32x4_sub(wasm_v128_load(sc + j), vmx)));
    float den = 0.f;
    for (int j = 0; j < n; j++) den += sc[j];
    const float inv = 1.f / den;
#ifdef LLAMA_TRACE
    if (probs) for (int j = 0; j < n; j++) probs[j] = sc[j] * inv;
#endif
    v128_t ov[MAXHD / 4];
    for (int k = 0; k < hv; k++) ov[k] = wasm_f32x4_const_splat(0.f);
    for (int j = 0; j < n; j++) {
        const v128_t a = wasm_f32x4_splat(sc[j] * inv);
        const float* vv = vc + (size_t)j * KVD;
        for (int k = 0; k < hv; k++) ov[k] = wasm_f32x4_add(ov[k], wasm_f32x4_mul(a, wasm_v128_load(vv + 4 * k)));
    }
    for (int k = 0; k < hv; k++) wasm_v128_store(out + 4 * k, ov[k]);
}

float *bx, *bn, *bq, *bctx, *bo, *bg, *bu, *kcache, *vcache, *scores;  // scores: one row per thread

#ifdef LLAMA_TRACE
// Trace capture (llama_trace_set; null buffers = off). Only the last R =
// min(seq, rows) tokens of a call are captured; captured row r is token
// t = seq - R + r. Layouts, all f32:
//   resid [1 + 4L][R][D]  embeddings, then per layer attn_out, resid_mid, mlp_out, resid_post
//   att   [L][H][R][attStride]  attention probabilities over keys 0..pos0+t
//   heads [L][R][H][D]    each head's contribution to the residual (its slice of Wo times its context)
//   acts  [L][R][F]       SwiGLU output, the down projection's input
//   ctx   [L][R][QD]      attention context, the Wo input (head h: slice h*HD..)
// Captures are taken after any interventions (Edit) have been applied.
struct Trace { float *resid, *att, *heads, *acts, *ctx; int rows, attStride; } g_tr;
float* g_trtmp;  // per thread: one row of QD (heads) or F (projections) plus F accumulators
inline int trace_rows(int seq) { return g_tr.rows < seq ? g_tr.rows : seq; }

// Interventions (llama_edit_set). Each edit changes one head's attention
// context (its HD-float slice of the Wo input, so scaling it scales the
// head's output exactly) or one MLP neuron's SwiGLU activation (the down
// projection's input), in layer li, for every token whose position is in
// [lo, hi]. kind: 0 head, 1 neuron; idx -1 = every head or neuron of the
// layer. op: 0 multiply by v, 1 set to v, 2 add v. With vec, op 1 and 2 take
// their values from vec instead: HD floats for one head (H*HD for idx -1),
// one float for a neuron (F for idx -1). All fields are 4 bytes (32 per edit).
struct Edit { int li, kind, idx, op, lo, hi; float v; const float* vec; };
constexpr int MAXEDITS = 4096;
Edit g_ed[MAXEDITS];
int g_ned;
inline float edit_one(const Edit& e, float x, int k) {
    const float v = e.vec ? e.vec[k] : e.v;
    return e.op == 0 ? x * e.v : e.op == 1 ? v : x + v;
}
// Applies the layer's edits of one kind to buf (seq rows of stride floats,
// unit floats per head or neuron, count units).
void apply_edits(int li, int kind, float* buf, int seq, int pos0, int stride, int unit, int count) {
    for (int i = 0; i < g_ned; i++) {
        const Edit& e = g_ed[i];
        if (e.li != li || e.kind != kind) continue;
        const int u0 = e.idx < 0 ? 0 : e.idx, u1 = e.idx < 0 ? count : e.idx + 1;
        for (int t = 0; t < seq; t++) {
            const int p = pos0 + t;
            if (p < e.lo || p > e.hi) continue;
            float* row = buf + (size_t)t * stride;
            for (int u = u0; u < u1; u++)
                for (int k = 0; k < unit; k++)
                    row[u * unit + k] = edit_one(e, row[u * unit + k], (u - u0) * unit + k);
        }
    }
}
struct AttendJob { const float *kc, *vc; int seq, pos0, group, li; };
#else
struct AttendJob { const float *kc, *vc; int seq, pos0, group; };
#endif
void attend_part(void* p, int index, int count) {
    const AttendJob& j = *(const AttendJob*)p;
    int lo, hi;
    share(j.seq * H, index, count, lo, hi);
    float* sc = scores + (size_t)index * (MAXCTX + 4);
    for (int w = lo; w < hi; w++) {
        const int t = w / H, h = w % H, kvh = h / j.group;
#ifdef LLAMA_TRACE
        const int R = trace_rows(j.seq), r = t - (j.seq - R);
        float* probs = g_tr.att && r >= 0 ? g_tr.att + (((size_t)j.li * H + h) * R + r) * g_tr.attStride : nullptr;
        attend(bq + (size_t)t * QD + h * HD, j.kc + kvh * HD, j.vc + kvh * HD, j.pos0 + t, sc, bctx + (size_t)t * QD + h * HD, probs);
#else
        attend(bq + (size_t)t * QD + h * HD, j.kc + kvh * HD, j.vc + kvh * HD, j.pos0 + t, sc, bctx + (size_t)t * QD + h * HD);
#endif
    }
}

#ifdef LLAMA_TRACE
// Per-head contributions for the captured rows: heads[li][r][h][d] =
// sum over head h's QD slice c of Wo[d][c] * ctx[t][c], in f32 (the forward's
// own Wo product uses int16 activations, so the heads sum to attn_out only
// approximately). Output rows d are split across threads.
struct HeadsJob { const QuantMat* wo; int seq, li; };
void heads_part(void* p, int index, int count) {
    const HeadsJob& j = *(const HeadsJob*)p;
    const int R = trace_rows(j.seq);
    int lo, hi;
    share(D, index, count, lo, hi);
    float* row = g_trtmp + (size_t)index * (QD + 2 * F);
    for (int d = lo; d < hi; d++) {
        dequant_row(*j.wo, d, QD, row);
        for (int r = 0; r < R; r++) {
            const float* ctx = bctx + (size_t)(j.seq - R + r) * QD;
            float* out = g_tr.heads + (((size_t)j.li * R + r) * H) * D;
            for (int h = 0; h < H; h++) {
                float acc = 0.f;
                for (int c = h * HD; c < (h + 1) * HD; c++) acc += row[c] * ctx[c];
                out[(size_t)h * D + d] = acc;
            }
        }
    }
}
// Transposed product out[c] = sum_r W[r][c] * u[r] over a rows x cols
// matrix: each thread accumulates its share of rows into its own cols
// accumulators, summed afterwards by the caller.
struct ProjJob { const QuantMat* m; int rows, cols; const float* u; };
void proj_part(void* p, int index, int count) {
    const ProjJob& j = *(const ProjJob*)p;
    int lo, hi;
    share(j.rows, index, count, lo, hi);
    float* row = g_trtmp + (size_t)index * (QD + 2 * F);
    float* acc = row + F;
    for (int c = 0; c < j.cols; c++) acc[c] = 0.f;
    for (int r = lo; r < hi; r++) {
        dequant_row(*j.m, r, j.cols, row);
        const float w = j.u[r];
        for (int c = 0; c < j.cols; c++) acc[c] += w * row[c];
    }
}
#endif

int read_header(const uint8_t* blob) {
    const int32_t* h = (const int32_t*)blob;
    if (h[0] != MAGIC) return -10;
    V = h[1]; D = h[2]; F = h[3]; L = h[4]; H = h[5]; KVH = h[6]; HD = h[7];
    g_tied = h[9] != 0;
    g_theta = ((const float*)h)[10];
    g_eps = ((const float*)h)[11];
    g_nope = (uint64_t)(uint32_t)h[12] | ((uint64_t)(uint32_t)h[13] << 32);
    g_qknorm = (h[14] & 1) != 0;
    if (L < 1 || L > MAXL || H < 1 || KVH < 1 || H % KVH || HD < 4 || HD > MAXHD || HD % 4 || HD % 2
        || D % B8 || F % B8 || (H * HD) % B8) return -11;
    QD = H * HD;
    KVD = KVH * HD;
    return h[8];
}

template <typename T> T* alloc(size_t n) { return (T*)aligned_alloc(16, ((n * sizeof(T)) + 15) / 16 * 16); }

} // namespace

extern "C" {

// Sets the thread count (1 to 64) for later calls: call it once, before
// llama_init, which sizes per-thread buffers from it. Returns the count in
// effect: always 1 in the single-thread build.
int llama_set_threads(int n) {
#ifdef __EMSCRIPTEN_PTHREADS__
    if (n < 1 || n > 64 || g_threads != 1 || kcache) return g_threads;
    for (int i = 1; i < n; i++) {
        pthread_t th;
        if (pthread_create(&th, nullptr, worker_main, (void*)(intptr_t)i) != 0) break;
        pthread_detach(th);
        g_threads = i + 1;
    }
#else
    (void)n;
#endif
    return g_threads;
}

// Reads the blob's header and allocates the KV cache (maxctx positions) and
// work buffers. Call once per module before llama_forward. bits: the
// blob's format, 8, 6 or 4. Returns 0, or negative on error.
int llama_init(const uint8_t* blob, int bits, int maxctx) {
    const int fmt = read_header(blob);
    if (fmt < 0) return fmt;
    if (fmt != bits || (bits != 8 && bits != 6 && bits != 4)) return -4;
    if (maxctx < 1 || maxctx > 32768) return -1;
    g_fmt = bits;
    MAXCTX = maxctx;
    const int maxcols = D > F ? (D > QD ? D : QD) : (F > QD ? F : QD);
    g_xq = alloc<int16_t>((size_t)MAXSEQ * maxcols);
    g_xs = alloc<float>(MAXSEQ);
    g_xsum = alloc<float>((size_t)MAXSEQ * (maxcols / QB));
    g_xsum8 = alloc<float>((size_t)MAXSEQ * (maxcols / B8));
    bx = alloc<float>((size_t)MAXSEQ * D);
    bn = alloc<float>((size_t)MAXSEQ * D);
    bq = alloc<float>((size_t)MAXSEQ * QD);
    bctx = alloc<float>((size_t)MAXSEQ * QD);
    bo = alloc<float>((size_t)MAXSEQ * D);
    bg = alloc<float>((size_t)MAXSEQ * F);
    bu = alloc<float>((size_t)MAXSEQ * F);
    kcache = alloc<float>((size_t)L * MAXCTX * KVD);
    vcache = alloc<float>((size_t)L * MAXCTX * KVD);
    scores = alloc<float>((size_t)g_threads * (MAXCTX + 4));
    const int half = HD / 2;
    g_cos = alloc<float>((size_t)MAXCTX * half);
    g_sin = alloc<float>((size_t)MAXCTX * half);
    if (!g_xq || !kcache || !vcache || !g_cos || !g_sin || !bg || !bu) return -5;
    // As transformers: inv_freq = 1 / theta^(2i/HD) in f32, angle = pos *
    // inv_freq in f32, then cos/sin.
    for (int i = 0; i < half; i++) {
        const float inv = 1.f / powf(g_theta, (float)(2 * i) / (float)HD);
        for (int p = 0; p < MAXCTX; p++) {
            const float a = (float)p * inv;
            g_cos[(size_t)p * half + i] = cosf(a);
            g_sin[(size_t)p * half + i] = sinf(a);
        }
    }
    return 0;
}

// Expands a u5 blob (format 5) into format 6 at dst, header included; with
// dst null, only returns the size dst needs.
size_t llama_expand_u5(const uint8_t* src, uint8_t* dst) {
    if (read_header(src) != 5) return 0;
    Layout in;
    fill_layout(src, 5, in);
    size_t pos = 0;
    auto bytes = [&](const void* p, size_t n) { if (dst) __builtin_memcpy(dst + pos, p, n); pos += n; };
    auto vec = [&](const float* v, int n) { bytes(v, (size_t)n * 4); };
    auto quant = [&](const QuantMat& m, int rows, int cols) {
        const int nb = cols / QB;
        const size_t hstride = (size_t)((cols + 127) / 128) * 16;
        uint8_t* q = dst ? dst + pos : nullptr;
        pos += (size_t)rows * cols;
        float* sv = dst ? (float*)(dst + pos) : nullptr;
        pos += (size_t)rows * nb * 4;
        float* ov = dst ? (float*)(dst + pos) : nullptr;
        pos += (size_t)rows * nb * 4;
        if (!dst) return;
        const uint16_t* s16 = (const uint16_t*)m.s;
        const uint16_t* o16 = (const uint16_t*)m.o;
        auto f16 = [](uint16_t h) {
            union { uint32_t u; float f; } v;
            v.u = ((uint32_t)(h & 0x8000) << 16) | ((uint32_t)(h & 0x7FFF) << 13);
            return v.f * 5.192296858534828e33f;  // 2^112
        };
        for (int r = 0; r < rows; r++) {
            const uint8_t* nibs = m.q + (size_t)r * cols / 2;
            const uint8_t* h = m.h + (size_t)r * hstride;
            for (int c = 0; c < cols; c++) {
                const int b = c / QB, k = c % QB;
                const int lo = k < 16 ? nibs[b * 16 + k] & 0x0F : nibs[b * 16 + k - 16] >> 4;
                q[(size_t)r * cols + c] = (uint8_t)(lo | (((h[(c / 128) * 16 + c % 16] >> ((c % 128) / 16)) & 1) << 4));
            }
            for (int b = 0; b < nb; b++) {
                sv[(size_t)r * nb + b] = f16(s16[(size_t)r * nb + b]);
                ov[(size_t)r * nb + b] = f16(o16[(size_t)r * nb + b]);
            }
        }
    };
    int32_t header[16];
    __builtin_memcpy(header, src, 64);
    header[8] = 6;
    bytes(header, 64);
    quant(in.embed, V, D);
    for (int i = 0; i < L; i++) {
        const Layer& ly = in.layer[i];
        vec(ly.attn_norm, D);
        if (g_qknorm) { vec(ly.q_norm, HD); vec(ly.k_norm, HD); }
        quant(ly.wq, QD, D); quant(ly.wk, KVD, D); quant(ly.wv, KVD, D); quant(ly.wo, D, QD);
        vec(ly.ffn_norm, D);
        quant(ly.wg, F, D); quant(ly.wu, F, D); quant(ly.wd, D, F);
    }
    vec(in.norm, D);
    if (!g_tied) quant(in.head, V, D);
    return pos;
}

// The model's shape, for the caller: [V, D, F, L, H, KVH, HD, MAXCTX].
int llama_dim(int i) {
    const int dims[8] = { V, D, F, L, H, KVH, HD, MAXCTX };
    return i >= 0 && i < 8 ? dims[i] : -1;
}

// Runs tokens ids[0..seq) at positions pos0.. (the cache holds positions
// 0..pos0-1 from earlier calls) and writes the last token's V logits
// (allLogits: every token's, seq*V). Returns 0, or negative on error.
int llama_forward(const uint8_t* blob, const int* ids, int seq, int pos0, float* logits, int allLogits) {
    if (!kcache) return -6;
    if (seq < 1 || seq > MAXSEQ || pos0 < 0 || pos0 + seq > MAXCTX) return -1;
    if (read_header(blob) != g_fmt) return -4;
    Layout lay;
    fill_layout(blob, g_fmt, lay);
    for (int t = 0; t < seq; t++) if (ids[t] < 0 || ids[t] >= V) return -2;
#ifdef LLAMA_TRACE
    if (g_tr.att && g_tr.rows > 0 && pos0 + seq > g_tr.attStride) return -1;
#endif
    for (int t = 0; t < seq; t++) dequant_row(lay.embed, ids[t], D, bx + (size_t)t * D);
#ifdef LLAMA_TRACE
    const int TR = trace_rows(seq);
    auto cap = [&](int slot, const float* src) {
        if (!g_tr.resid) return;
        for (int r = 0; r < TR; r++) {
            const float* a = src + (size_t)(seq - TR + r) * D;
            float* b = g_tr.resid + ((size_t)slot * TR + r) * D;
            for (int d = 0; d < D; d++) b[d] = a[d];
        }
    };
    cap(0, bx);
#endif
    const float qscale = 1.f / sqrtf((float)HD);
    const int group = H / KVH;
    for (int li = 0; li < L; li++) {
        const Layer& ly = lay.layer[li];
        float* kc = kcache + (size_t)li * MAXCTX * KVD;
        float* vc = vcache + (size_t)li * MAXCTX * KVD;
        for (int t = 0; t < seq; t++) rmsnorm(bx + (size_t)t * D, ly.attn_norm, bn + (size_t)t * D);
        gemm(ly.wq, QD, D, bn, seq, bq);
        gemm(ly.wk, KVD, D, bn, seq, kc + (size_t)pos0 * KVD, false);
        gemm(ly.wv, KVD, D, bn, seq, vc + (size_t)pos0 * KVD, false);
        const bool userope = !((g_nope >> li) & 1);
        for (int t = 0; t < seq; t++) {
            const int i = pos0 + t;
            for (int h = 0; h < H; h++) {
                float* q = bq + (size_t)t * QD + h * HD;
                if (ly.q_norm) headnorm(q, ly.q_norm);
                if (userope) rope(q, i);
                for (int d = 0; d < HD; d++) q[d] *= qscale;
            }
            for (int h = 0; h < KVH; h++) {
                float* k = kc + (size_t)i * KVD + h * HD;
                if (ly.k_norm) headnorm(k, ly.k_norm);
                if (userope) rope(k, i);
            }
        }
        AttendJob aj{ kc, vc, seq, pos0, group };
#ifdef LLAMA_TRACE
        aj.li = li;
#endif
        parallel(attend_part, &aj);
#ifdef LLAMA_TRACE
        apply_edits(li, 0, bctx, seq, pos0, QD, HD, H);
        if (g_tr.ctx)
            for (int r = 0; r < TR; r++)
                for (int c = 0; c < QD; c++)
                    g_tr.ctx[((size_t)li * TR + r) * QD + c] = bctx[(size_t)(seq - TR + r) * QD + c];
        if (g_tr.heads && TR > 0) { HeadsJob hj{ &ly.wo, seq, li }; parallel(heads_part, &hj); }
#endif
        gemm(ly.wo, D, QD, bctx, seq, bo);
        for (size_t i = 0; i < (size_t)seq * D; i++) bx[i] += bo[i];
#ifdef LLAMA_TRACE
        cap(1 + 4 * li + 0, bo);
        cap(1 + 4 * li + 1, bx);
#endif
        for (int t = 0; t < seq; t++) rmsnorm(bx + (size_t)t * D, ly.ffn_norm, bn + (size_t)t * D);
        gemm(ly.wg, F, D, bn, seq, bg);
        gemm(ly.wu, F, D, bn, seq, bu, false);
        for (size_t i = 0; i < (size_t)seq * F; i += 4)
            wasm_v128_store(bg + i, swiglu_f32x4(wasm_v128_load(bg + i), wasm_v128_load(bu + i)));
#ifdef LLAMA_TRACE
        apply_edits(li, 1, bg, seq, pos0, F, 1, F);
        if (g_tr.acts)
            for (int r = 0; r < TR; r++)
                for (int f = 0; f < F; f++)
                    g_tr.acts[((size_t)li * TR + r) * F + f] = bg[(size_t)(seq - TR + r) * F + f];
#endif
        gemm(ly.wd, D, F, bg, seq, bo);
        for (size_t i = 0; i < (size_t)seq * D; i++) bx[i] += bo[i];
#ifdef LLAMA_TRACE
        cap(1 + 4 * li + 2, bo);
        cap(1 + 4 * li + 3, bx);
#endif
    }
    const int first = allLogits ? 0 : seq - 1;
    for (int t = first; t < seq; t++) rmsnorm(bx + (size_t)t * D, lay.norm, bn + (size_t)(t - first) * D);
    gemm(lay.head, V, D, bn, seq - first, logits);
    return 0;
}

#ifdef LLAMA_TRACE
// Trace exports (the llama-trace build only).
// Sets the capture buffers (see Trace; null = that part off) for later
// llama_forward calls. rows: how many of a call's last tokens to capture
// (0 = none); attStride: floats per attention row, at least pos0 + seq.
int llama_trace_set(float* resid, float* att, float* heads, float* acts, float* ctx, int rows, int attStride) {
    if (!kcache) return -6;
    if (rows < 0 || rows > MAXSEQ || (att && attStride < 1)) return -1;
    if (!g_trtmp) g_trtmp = alloc<float>((size_t)g_threads * (QD + 2 * F));
    if (!g_trtmp) return -5;
    g_tr = Trace{ resid, att, heads, acts, ctx, rows, attStride };
    return 0;
}

// Replaces the interventions applied by later llama_forward calls with n
// edits (see Edit; n = 0 clears them). The edits are copied; their vec
// arrays are not and must stay allocated while in use. Returns 0, or -1 for
// a bad edit (nothing is changed then).
int llama_edit_set(const Edit* edits, int n) {
    if (n < 0 || n > MAXEDITS) return -1;
    for (int i = 0; i < n; i++) {
        const Edit& e = edits[i];
        const int count = e.kind == 0 ? H : e.kind == 1 ? F : 0;
        if (e.li < 0 || e.li >= L || !count || e.idx < -1 || e.idx >= count || e.op < 0 || e.op > 2
            || (e.op == 0 && e.vec) || e.lo > e.hi) return -1;
    }
    for (int i = 0; i < n; i++) g_ed[i] = edits[i];
    g_ned = n;
    return 0;
}

// Logit lens: final RMSNorm + LM head on n rows of x (n <= MAXSEQ), V logits each.
int llama_lens(const uint8_t* blob, const float* x, int n, float* logits) {
    if (n < 1 || n > MAXSEQ) return -1;
    Layout lay;
    fill_layout(blob, g_fmt, lay);
    for (int t = 0; t < n; t++) rmsnorm(x + (size_t)t * D, lay.norm, bn + (size_t)t * D);
    gemm(lay.head, V, D, bn, n, logits);
    return 0;
}

// The final RMSNorm's weights (D floats) and its epsilon (returned).
float llama_final_norm(const uint8_t* blob, float* out) {
    Layout lay;
    fill_layout(blob, g_fmt, lay);
    for (int d = 0; d < D; d++) out[d] = lay.norm[d];
    return g_eps;
}

namespace {
bool mat_of(const Layout& lay, int li, int mat, const QuantMat*& m, int& rows, int& cols) {
    if (mat == 7 || mat == 8) { m = mat == 7 ? &lay.embed : &lay.head; rows = V; cols = D; return true; }
    if (li < 0 || li >= L || mat < 0 || mat > 6) return false;
    const Layer& ly = lay.layer[li];
    const QuantMat* ms[7] = { &ly.wq, &ly.wk, &ly.wv, &ly.wo, &ly.wg, &ly.wu, &ly.wd };
    const int rs[7] = { QD, KVD, KVD, D, F, F, D };
    const int cs[7] = { D, D, D, QD, D, D, F };
    m = ms[mat]; rows = rs[mat]; cols = cs[mat];
    return true;
}
}

// One dequantized weight row. mat: 0..6 = q k v o gate up down of layer li,
// 7 = embedding, 8 = LM head (the embedding when tied). Returns the row
// length, or -1.
int llama_weight_row(const uint8_t* blob, int li, int mat, int row, float* out) {
    Layout lay;
    fill_layout(blob, g_fmt, lay);
    const QuantMat* m; int rows, cols;
    if (!mat_of(lay, li, mat, m, rows, cols) || row < 0 || row >= rows) return -1;
    dequant_row(*m, row, cols, out);
    return cols;
}

// Transposed product out[c] = sum_r W[r][c] * u[r] (u: rows floats, out:
// cols floats) for the matrices of llama_weight_row except 7 and 8. With mat
// 6 (down) and u = an output direction, out[n] is how much neuron n's unit
// activation moves the residual along u. Returns cols, or -1.
int llama_project_t(const uint8_t* blob, int li, int mat, const float* u, float* out) {
    if (!g_trtmp) return -6;
    Layout lay;
    fill_layout(blob, g_fmt, lay);
    const QuantMat* m; int rows, cols;
    if (mat > 6 || !mat_of(lay, li, mat, m, rows, cols) || cols > F) return -1;
    ProjJob pj{ m, rows, cols, u };
    parallel(proj_part, &pj);
    for (int c = 0; c < cols; c++) out[c] = 0.f;
    for (int i = 0; i < g_threads; i++) {
        const float* acc = g_trtmp + (size_t)i * (QD + 2 * F) + F;
        for (int c = 0; c < cols; c++) out[c] += acc[c];
    }
    return cols;
}
#endif

} // extern "C"
