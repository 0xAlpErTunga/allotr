// The seller search's small reading model: a BERT with two layers of 128 numbers that reads a question and a listing together and says how
// well the listing answers it. Built by build-wasm.sh into reader.wasm: no imports, no system calls, one block of memory that the caller fills.
#include <wasm_simd128.h>
typedef v128_t V;
enum { D = 128, F = 512, H = 2, HD = D / H, MAXN = 160, LAYERS = 2 };
// Weight matrices come as panels: eight outputs wide, one row per input. Order in `weights`: see export-reader.py.
extern unsigned char __heap_base;
static float x[MAXN * D], q[MAXN * D], k[MAXN * D], v[MAXN * D], h[MAXN * F], kt[(MAXN + 8) * HD], s[MAXN * (MAXN + 8)], vp[MAXN * HD], o[MAXN * D];

__attribute__((export_name("heap"))) unsigned char *heap(void) { return &__heap_base; }
__attribute__((export_name("input"))) float *input(void) { return x; }

static inline V expv(V a) {
  a = wasm_f32x4_max(wasm_f32x4_min(a, wasm_f32x4_const_splat(88.f)), wasm_f32x4_const_splat(-87.f));
  V n = wasm_f32x4_nearest(wasm_f32x4_mul(a, wasm_f32x4_const_splat(1.44269504f)));
  V r = wasm_f32x4_sub(a, wasm_f32x4_mul(n, wasm_f32x4_const_splat(0.693359375f)));
  r = wasm_f32x4_add(r, wasm_f32x4_mul(n, wasm_f32x4_const_splat(2.12194440e-4f)));
  V p = wasm_f32x4_const_splat(8.3333333e-3f);
#define P(c) p = wasm_f32x4_add(wasm_f32x4_mul(p, r), wasm_f32x4_const_splat(c))
  P(4.1666667e-2f); P(1.6666667e-1f); P(0.5f); P(1.f); P(1.f);
  V e = wasm_i32x4_shl(wasm_i32x4_add(wasm_i32x4_trunc_sat_f32x4(n), wasm_i32x4_const_splat(127)), 23);
  return wasm_f32x4_mul(p, e);
}
// x * (share of a normal distribution below x), Abramowitz and Stegun 26.2.17
static inline V gelu(V a) {
  V z = wasm_f32x4_abs(a), one = wasm_f32x4_const_splat(1.f);
  V t = wasm_f32x4_div(one, wasm_f32x4_add(one, wasm_f32x4_mul(z, wasm_f32x4_const_splat(0.2316419f))));
  V p = wasm_f32x4_const_splat(1.330274429f);
#define G(c) p = wasm_f32x4_add(wasm_f32x4_mul(p, t), wasm_f32x4_const_splat(c))
  G(-1.821255978f); G(1.781477937f); G(-0.356563782f); G(0.319381530f);
  p = wasm_f32x4_mul(p, t);
  V tail = wasm_f32x4_mul(wasm_f32x4_mul(expv(wasm_f32x4_mul(wasm_f32x4_mul(a, a), wasm_f32x4_const_splat(-0.5f))), wasm_f32x4_const_splat(0.3989422804f)), p);
  V phi = wasm_v128_bitselect(tail, wasm_f32x4_sub(one, tail), wasm_f32x4_lt(a, wasm_f32x4_const_splat(0.f)));
  return wasm_f32x4_mul(a, phi);
}

// out[n][m] = in[n][k] * w, + bias when there is one; w in panels of 8 columns. `step`: floats from one row of `in` to the next, `to` of `out`.
static void mul(const float *in, int step, int n, int kk, const float *w, int m, const float *bias, float *out, int to) {
  for (int c = 0; c < m; c += 8, w += kk * 8) {
    V b0 = bias ? wasm_v128_load(bias + c) : wasm_f32x4_const_splat(0.f), b1 = bias ? wasm_v128_load(bias + c + 4) : b0;
    int i = 0;
    for (; i + 3 < n; i += 4) {
      const float *a = in + i * step, *b = a + step, *d = b + step, *e = d + step, *p = w;
      V a0 = b0, a1 = b1, c0 = b0, c1 = b1, d0 = b0, d1 = b1, e0 = b0, e1 = b1;
      for (int j = 0; j < kk; j++, p += 8) {
        V w0 = wasm_v128_load(p), w1 = wasm_v128_load(p + 4), y;
        y = wasm_v128_load32_splat(a + j); a0 = wasm_f32x4_add(a0, wasm_f32x4_mul(y, w0)); a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(y, w1));
        y = wasm_v128_load32_splat(b + j); c0 = wasm_f32x4_add(c0, wasm_f32x4_mul(y, w0)); c1 = wasm_f32x4_add(c1, wasm_f32x4_mul(y, w1));
        y = wasm_v128_load32_splat(d + j); d0 = wasm_f32x4_add(d0, wasm_f32x4_mul(y, w0)); d1 = wasm_f32x4_add(d1, wasm_f32x4_mul(y, w1));
        y = wasm_v128_load32_splat(e + j); e0 = wasm_f32x4_add(e0, wasm_f32x4_mul(y, w0)); e1 = wasm_f32x4_add(e1, wasm_f32x4_mul(y, w1));
      }
      float *r = out + i * to + c;
      wasm_v128_store(r, a0); wasm_v128_store(r + 4, a1); r += to;
      wasm_v128_store(r, c0); wasm_v128_store(r + 4, c1); r += to;
      wasm_v128_store(r, d0); wasm_v128_store(r + 4, d1); r += to;
      wasm_v128_store(r, e0); wasm_v128_store(r + 4, e1);
    }
    for (; i < n; i++) {
      const float *a = in + i * step, *p = w;
      V a0 = b0, a1 = b1;
      for (int j = 0; j < kk; j++, p += 8) {
        V y = wasm_v128_load32_splat(a + j);
        a0 = wasm_f32x4_add(a0, wasm_f32x4_mul(y, wasm_v128_load(p))); a1 = wasm_f32x4_add(a1, wasm_f32x4_mul(y, wasm_v128_load(p + 4)));
      }
      wasm_v128_store(out + i * to + c, a0); wasm_v128_store(out + i * to + c + 4, a1);
    }
  }
}
static inline float sum4(V a) { return wasm_f32x4_extract_lane(a, 0) + wasm_f32x4_extract_lane(a, 1) + wasm_f32x4_extract_lane(a, 2) + wasm_f32x4_extract_lane(a, 3); }
// x = norm(x + add) * g + b, row by row
static void norm(float *a, const float *add, int n, const float *g, const float *b) {
  for (int i = 0; i < n; i++, a += D) {
    V m = wasm_f32x4_const_splat(0.f), d = m;
    for (int j = 0; j < D; j += 4) {
      V y = wasm_v128_load(a + j);
      if (add) { y = wasm_f32x4_add(y, wasm_v128_load(add + i * D + j)); wasm_v128_store(a + j, y); }
      m = wasm_f32x4_add(m, y);
    }
    V mean = wasm_f32x4_splat(sum4(m) / D);
    for (int j = 0; j < D; j += 4) { V y = wasm_f32x4_sub(wasm_v128_load(a + j), mean); d = wasm_f32x4_add(d, wasm_f32x4_mul(y, y)); }
    V by = wasm_f32x4_splat(1.f / __builtin_sqrtf(sum4(d) / D + 1e-12f));
    for (int j = 0; j < D; j += 4) wasm_v128_store(a + j, wasm_f32x4_add(wasm_f32x4_mul(wasm_f32x4_mul(wasm_f32x4_sub(wasm_v128_load(a + j), mean), by), wasm_v128_load(g + j)), wasm_v128_load(b + j)));
  }
}

// `x` holds the n pieces' starting vectors (word + place + which text). Returns the score.
__attribute__((export_name("read"))) float read_pair(const float *w, int n) {
  if (n < 1 || n > MAXN) return -1e9f;
  norm(x, 0, n, w, w + D); w += 2 * D;
  int wide = (n + 7) & ~7;
  for (int l = 0; l < LAYERS; l++) {
    int m = l == LAYERS - 1 ? 1 : n; // only the first piece's numbers are used at the end, so the last layer works out no others
    mul(x, D, m, D, w, D, w + D * D, q, D); w += D * D + D;
    mul(x, D, n, D, w, D, w + D * D, k, D); w += D * D + D;
    mul(x, D, n, D, w, D, w + D * D, v, D); w += D * D + D;
    for (int a = 0; a < H; a++) {
      for (int c = 0; c < wide; c += 8) for (int j = 0; j < HD; j++) for (int z = 0; z < 8; z++) kt[c * HD + j * 8 + z] = c + z < n ? k[(c + z) * D + a * HD + j] : 0;
      mul(q + a * HD, D, m, HD, kt, wide, 0, s, wide);
      for (int i = 0; i < m; i++) {
        float *r = s + i * wide, top = -1e30f;
        for (int j = 0; j < n; j++) if (r[j] > top) top = r[j];
        V t = wasm_f32x4_splat(top), all = wasm_f32x4_const_splat(0.f);
        for (int j = n; j < wide; j++) r[j] = -1e30f;
        for (int j = 0; j < wide; j += 4) { V e = expv(wasm_f32x4_mul(wasm_f32x4_sub(wasm_v128_load(r + j), t), wasm_f32x4_const_splat(0.125f))); all = wasm_f32x4_add(all, e); wasm_v128_store(r + j, e); }
        V by = wasm_f32x4_splat(1.f / sum4(all));
        for (int j = 0; j < wide; j += 4) wasm_v128_store(r + j, wasm_f32x4_mul(wasm_v128_load(r + j), by));
      }
      for (int c = 0; c < HD; c += 8) for (int j = 0; j < n; j++) for (int z = 0; z < 8; z += 4) wasm_v128_store(vp + c * n + j * 8 + z, wasm_v128_load(v + j * D + a * HD + c + z));
      mul(s, wide, m, n, vp, HD, 0, o + a * HD, D);
    }
    mul(o, D, m, D, w, D, w + D * D, q, D); w += D * D + D;
    norm(x, q, m, w, w + D); w += 2 * D;
    mul(x, D, m, D, w, F, w + D * F, h, F); w += D * F + F;
    for (int i = 0; i < m * F; i += 4) wasm_v128_store(h + i, gelu(wasm_v128_load(h + i)));
    mul(h, F, m, F, w, D, w + F * D, q, D); w += F * D + D;
    norm(x, q, m, w, w + D); w += 2 * D;
  }
  // pooler: tanh(first * W + b), then one number
  mul(x, D, 1, D, w, D, w + D * D, q, D); w += D * D + D;
  V r = wasm_f32x4_const_splat(0.f), one = wasm_f32x4_const_splat(1.f);
  for (int j = 0; j < D; j += 4) {
    V e = expv(wasm_f32x4_mul(wasm_v128_load(q + j), wasm_f32x4_const_splat(-2.f)));
    r = wasm_f32x4_add(r, wasm_f32x4_mul(wasm_f32x4_div(wasm_f32x4_sub(one, e), wasm_f32x4_add(one, e)), wasm_v128_load(w + j)));
  }
  return sum4(r) + w[D];
}
