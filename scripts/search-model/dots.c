// The seller search's comparison of one question with every listing (engine.ts): the dot product of a vector of 128 small numbers with each of n
// others. Built by build-wasm.sh into dots.wasm; the memory is the caller's.
#include <wasm_simd128.h>
extern unsigned char __heap_base;
__attribute__((export_name("heap"))) unsigned char *heap(void) { return &__heap_base; }

// out[i] = question . vectors[i] * unit. No sum can overflow: 128 * 127 * 127 is about two million.
__attribute__((export_name("dots"))) void dots(const signed char *question, const signed char *vectors, int n, float *out, float unit) {
  v128_t q[16];
  for (int j = 0; j < 16; j++) q[j] = wasm_i16x8_load8x8(question + j * 8);
  for (int i = 0; i < n; i++, vectors += 128) {
    v128_t s = wasm_i32x4_const_splat(0);
    for (int j = 0; j < 16; j++) s = wasm_i32x4_add(s, wasm_i32x4_dot_i16x8(q[j], wasm_i16x8_load8x8(vectors + j * 8)));
    out[i] = (float)(wasm_i32x4_extract_lane(s, 0) + wasm_i32x4_extract_lane(s, 1) + wasm_i32x4_extract_lane(s, 2) + wasm_i32x4_extract_lane(s, 3)) * unit;
  }
}
