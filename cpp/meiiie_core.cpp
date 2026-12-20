#include "meiiie_core.hpp"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <functional>

#if defined(__AVX2__)
#include <immintrin.h>
#elif defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

#if !defined(__wasm__)
#include <condition_variable>
#include <fstream>
#include <mutex>
#include <thread>
#endif

namespace meiiie {

namespace {

inline float sigmoid_safe(float x) {
    if (x >= 0.0f) {
        float e = std::exp(-x);
        return 1.0f / (1.0f + e);
    }
    float e = std::exp(x);
    return e / (1.0f + e);
}

inline uint16_t f32_to_bf16(float x) {
    uint32_t u = 0;
    std::memcpy(&u, &x, sizeof(u));
    uint32_t lsb = (u >> 16) & 1u;
    u += 0x7fffu + lsb;
    return static_cast<uint16_t>(u >> 16);
}

inline float bf16_to_f32(uint16_t b) {
    uint32_t u = static_cast<uint32_t>(b) << 16;
    float x = 0.0f;
    std::memcpy(&x, &u, sizeof(x));
    return x;
}

inline size_t matrix_byte_size(int rows, int cols, uint32_t qmode) {
    if (qmode == QUANT_FP32) {
        return static_cast<size_t>(rows) * static_cast<size_t>(cols) * sizeof(float);
    }
    size_t n_groups = static_cast<size_t>(rows) * static_cast<size_t>(cols / GROUP_SIZE);
    if (qmode == QUANT_Q8) {
        return n_groups * (4u + static_cast<size_t>(GROUP_SIZE));
    }
    if (qmode == QUANT_Q4) {
        return n_groups * (4u + static_cast<size_t>(GROUP_SIZE / 2));
    }
    return 0;
}

inline void quantize_vec_q8(
    const float* x,
    int cols,
    int8_t* qx,
    float* scales,
    int32_t* sums
) {
    int n_groups = cols / GROUP_SIZE;
    for (int g = 0; g < n_groups; ++g) {
        const float* xg = x + g * GROUP_SIZE;
        float max_abs = 0.0f;
        for (int i = 0; i < GROUP_SIZE; ++i) {
            float a = std::fabs(xg[i]);
            if (a > max_abs) max_abs = a;
        }
        float scale = max_abs > 0.0f ? (max_abs / 127.0f) : 0.0f;
        float inv = max_abs > 0.0f ? (127.0f / max_abs) : 0.0f;
        scales[g] = scale;
        int8_t* qg = qx + g * GROUP_SIZE;
        int32_t s = 0;
        for (int i = 0; i < GROUP_SIZE; ++i) {
            int v = static_cast<int>(std::lrintf(xg[i] * inv));
            if (v > 127) v = 127;
            if (v < -127) v = -127;
            qg[i] = static_cast<int8_t>(v);
            s += v;
        }
        sums[g] = s;
    }
}

inline void dequant_row(const MatrixView& m, int row, float* out) {
    int cols = m.cols;
    if (m.qmode == QUANT_FP32) {
        const float* src = reinterpret_cast<const float*>(m.data) + static_cast<size_t>(row) * cols;
        std::memcpy(out, src, static_cast<size_t>(cols) * sizeof(float));
        return;
    }
    int n_groups = cols / GROUP_SIZE;
    if (m.qmode == QUANT_Q8) {
        size_t row_bytes = static_cast<size_t>(n_groups) * (4u + GROUP_SIZE);
        const uint8_t* ptr = m.data + static_cast<size_t>(row) * row_bytes;
        for (int g = 0; g < n_groups; ++g) {
            float sc = 0.0f;
            std::memcpy(&sc, ptr, 4);
            const int8_t* qs = reinterpret_cast<const int8_t*>(ptr + 4);
            float* dst = out + g * GROUP_SIZE;
            for (int i = 0; i < GROUP_SIZE; ++i) {
                dst[i] = sc * static_cast<float>(qs[i]);
            }
            ptr += 4 + GROUP_SIZE;
        }
        return;
    }
    if (m.qmode == QUANT_Q4) {
        constexpr int half = GROUP_SIZE / 2;
        size_t row_bytes = static_cast<size_t>(n_groups) * (4u + half);
        const uint8_t* ptr = m.data + static_cast<size_t>(row) * row_bytes;
        for (int g = 0; g < n_groups; ++g) {
            float sc = 0.0f;
            std::memcpy(&sc, ptr, 4);
            const uint8_t* qs = ptr + 4;
            float* dst = out + g * GROUP_SIZE;
            for (int i = 0; i < half; ++i) {
                uint8_t byte = qs[i];
                dst[i] = sc * static_cast<float>(static_cast<int>(byte & 0x0Fu) - 8);
                dst[i + half] = sc * static_cast<float>(static_cast<int>(byte >> 4) - 8);
            }
            ptr += 4 + half;
        }
    }
}

#if defined(__AVX2__)
inline float hsum_f32_avx2(__m256 v) {
    __m128 hi = _mm256_extractf128_ps(v, 1);
    __m128 s = _mm_add_ps(_mm256_castps256_ps128(v), hi);
    s = _mm_add_ps(s, _mm_movehl_ps(s, s));
    s = _mm_add_ss(s, _mm_shuffle_ps(s, s, 1));
    return _mm_cvtss_f32(s);
}

inline float dot_f32_avx2(const float* a, const float* b, int n) {
    __m256 acc = _mm256_setzero_ps();
    int i = 0;
    for (; i + 8 <= n; i += 8) {
        acc = _mm256_fmadd_ps(_mm256_loadu_ps(a + i), _mm256_loadu_ps(b + i), acc);
    }
    float sum = hsum_f32_avx2(acc);
    for (; i < n; ++i) sum += a[i] * b[i];
    return sum;
}

inline float dot_q4_q8_avx2(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx,
    const float* sx,
    const int32_t* sum_qx
) {
    const __m128i mask0f = _mm_set1_epi8(0x0F);
    const __m256i ones16 = _mm256_set1_epi16(1);
    __m256 acc = _mm256_setzero_ps();
    float bias_acc = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        float s = sw * sx[g];
        __m128i raw = _mm_loadu_si128(reinterpret_cast<const __m128i*>(ptr + 4));
        __m128i lo = _mm_and_si128(raw, mask0f);
        __m128i hi = _mm_and_si128(_mm_srli_epi16(raw, 4), mask0f);
        __m256i qw = _mm256_inserti128_si256(_mm256_castsi128_si256(lo), hi, 1);
        __m256i qxv = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(qx + g * 32));
        __m256i p16 = _mm256_maddubs_epi16(qw, qxv);
        __m256i p32 = _mm256_madd_epi16(p16, ones16);
        acc = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p32), _mm256_set1_ps(s), acc);
        bias_acc += s * static_cast<float>(sum_qx[g]);
        ptr += 20;
    }
    return hsum_f32_avx2(acc) - 8.0f * bias_acc;
}

inline void dot_q4_q8_pair_avx2(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx0,
    const float* sx0,
    const int32_t* sum_qx0,
    const int8_t* qx1,
    const float* sx1,
    const int32_t* sum_qx1,
    float& out0,
    float& out1
) {
    const __m128i mask0f = _mm_set1_epi8(0x0F);
    const __m256i ones16 = _mm256_set1_epi16(1);
    __m256 acc0 = _mm256_setzero_ps();
    __m256 acc1 = _mm256_setzero_ps();
    float bias0 = 0.0f;
    float bias1 = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        float s0 = sw * sx0[g];
        float s1 = sw * sx1[g];
        __m128i raw = _mm_loadu_si128(reinterpret_cast<const __m128i*>(ptr + 4));
        __m128i lo = _mm_and_si128(raw, mask0f);
        __m128i hi = _mm_and_si128(_mm_srli_epi16(raw, 4), mask0f);
        __m256i qw = _mm256_inserti128_si256(_mm256_castsi128_si256(lo), hi, 1);

        __m256i qxv0 = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(qx0 + g * 32));
        __m256i p32_0 = _mm256_madd_epi16(_mm256_maddubs_epi16(qw, qxv0), ones16);
        acc0 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p32_0), _mm256_set1_ps(s0), acc0);
        bias0 += s0 * static_cast<float>(sum_qx0[g]);

        __m256i qxv1 = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(qx1 + g * 32));
        __m256i p32_1 = _mm256_madd_epi16(_mm256_maddubs_epi16(qw, qxv1), ones16);
        acc1 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p32_1), _mm256_set1_ps(s1), acc1);
        bias1 += s1 * static_cast<float>(sum_qx1[g]);

        ptr += 20;
    }
    out0 = hsum_f32_avx2(acc0) - 8.0f * bias0;
    out1 = hsum_f32_avx2(acc1) - 8.0f * bias1;
}

inline float dot_q8_q8_avx2(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx,
    const float* sx
) {
    const __m256i ones16 = _mm256_set1_epi16(1);
    __m256 acc = _mm256_setzero_ps();
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        __m256i qw = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(ptr + 4));
        __m256i qxv = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(qx + g * 32));
        __m256i ax = _mm256_sign_epi8(qw, qw);
        __m256i sy = _mm256_sign_epi8(qxv, qw);
        __m256i p32 = _mm256_madd_epi16(_mm256_maddubs_epi16(ax, sy), ones16);
        acc = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p32), _mm256_set1_ps(sw * sx[g]), acc);
        ptr += 36;
    }
    return hsum_f32_avx2(acc);
}

inline void dot_q8_q8_pair_avx2(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx0,
    const float* sx0,
    const int8_t* qx1,
    const float* sx1,
    float& out0,
    float& out1
) {
    const __m256i ones16 = _mm256_set1_epi16(1);
    __m256 acc0 = _mm256_setzero_ps();
    __m256 acc1 = _mm256_setzero_ps();
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        __m256i qw = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(ptr + 4));
        __m256i ax = _mm256_sign_epi8(qw, qw);

        __m256i qxv0 = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(qx0 + g * 32));
        __m256i sy0 = _mm256_sign_epi8(qxv0, qw);
        __m256i p32_0 = _mm256_madd_epi16(_mm256_maddubs_epi16(ax, sy0), ones16);
        acc0 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p32_0), _mm256_set1_ps(sw * sx0[g]), acc0);

        __m256i qxv1 = _mm256_loadu_si256(reinterpret_cast<const __m256i*>(qx1 + g * 32));
        __m256i sy1 = _mm256_sign_epi8(qxv1, qw);
        __m256i p32_1 = _mm256_madd_epi16(_mm256_maddubs_epi16(ax, sy1), ones16);
        acc1 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(p32_1), _mm256_set1_ps(sw * sx1[g]), acc1);

        ptr += 36;
    }
    out0 = hsum_f32_avx2(acc0);
    out1 = hsum_f32_avx2(acc1);
}
#elif defined(__wasm_simd128__)
inline float hsum_f32_wasm(v128_t v) {
    return wasm_f32x4_extract_lane(v, 0) + wasm_f32x4_extract_lane(v, 1)
         + wasm_f32x4_extract_lane(v, 2) + wasm_f32x4_extract_lane(v, 3);
}

inline float dot_f32_wasm(const float* a, const float* b, int n) {
    v128_t acc = wasm_f32x4_splat(0.0f);
    int i = 0;
    for (; i + 4 <= n; i += 4) {
        acc = wasm_f32x4_add(acc, wasm_f32x4_mul(wasm_v128_load(a + i), wasm_v128_load(b + i)));
    }
    float sum = hsum_f32_wasm(acc);
    for (; i < n; ++i) sum += a[i] * b[i];
    return sum;
}

inline v128_t dot16_u8_i8_wasm(v128_t wu, v128_t xs) {
    v128_t w_lo = wasm_u16x8_extend_low_u8x16(wu);
    v128_t w_hi = wasm_u16x8_extend_high_u8x16(wu);
    v128_t x_lo = wasm_i16x8_extend_low_i8x16(xs);
    v128_t x_hi = wasm_i16x8_extend_high_i8x16(xs);
    return wasm_i32x4_add(wasm_i32x4_dot_i16x8(w_lo, x_lo), wasm_i32x4_dot_i16x8(w_hi, x_hi));
}

inline v128_t dot16_i8_i8_wasm(v128_t ws, v128_t xs) {
    v128_t w_lo = wasm_i16x8_extend_low_i8x16(ws);
    v128_t w_hi = wasm_i16x8_extend_high_i8x16(ws);
    v128_t x_lo = wasm_i16x8_extend_low_i8x16(xs);
    v128_t x_hi = wasm_i16x8_extend_high_i8x16(xs);
    return wasm_i32x4_add(wasm_i32x4_dot_i16x8(w_lo, x_lo), wasm_i32x4_dot_i16x8(w_hi, x_hi));
}

inline float dot_q4_q8_wasm(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx,
    const float* sx,
    const int32_t* sum_qx
) {
    const v128_t mask0f = wasm_u8x16_splat(0x0F);
    v128_t acc = wasm_f32x4_splat(0.0f);
    float bias_acc = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        float s = sw * sx[g];
        v128_t raw = wasm_v128_load(ptr + 4);
        v128_t lo = wasm_v128_and(raw, mask0f);
        v128_t hi = wasm_u8x16_shr(raw, 4);
        v128_t x0 = wasm_v128_load(qx + g * 32);
        v128_t x1 = wasm_v128_load(qx + g * 32 + 16);
        v128_t sum32 = wasm_i32x4_add(dot16_u8_i8_wasm(lo, x0), dot16_u8_i8_wasm(hi, x1));
        acc = wasm_f32x4_add(acc, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum32), wasm_f32x4_splat(s)));
        bias_acc += s * static_cast<float>(sum_qx[g]);
        ptr += 20;
    }
    return hsum_f32_wasm(acc) - 8.0f * bias_acc;
}

inline void dot_q4_q8_pair_wasm(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx0,
    const float* sx0,
    const int32_t* sum_qx0,
    const int8_t* qx1,
    const float* sx1,
    const int32_t* sum_qx1,
    float& out0,
    float& out1
) {
    const v128_t mask0f = wasm_u8x16_splat(0x0F);
    v128_t acc0 = wasm_f32x4_splat(0.0f);
    v128_t acc1 = wasm_f32x4_splat(0.0f);
    float bias0 = 0.0f;
    float bias1 = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        float s0 = sw * sx0[g];
        float s1 = sw * sx1[g];
        v128_t raw = wasm_v128_load(ptr + 4);
        v128_t lo = wasm_v128_and(raw, mask0f);
        v128_t hi = wasm_u8x16_shr(raw, 4);

        v128_t a0 = wasm_v128_load(qx0 + g * 32);
        v128_t a1 = wasm_v128_load(qx0 + g * 32 + 16);
        v128_t sum0 = wasm_i32x4_add(dot16_u8_i8_wasm(lo, a0), dot16_u8_i8_wasm(hi, a1));
        acc0 = wasm_f32x4_add(acc0, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum0), wasm_f32x4_splat(s0)));
        bias0 += s0 * static_cast<float>(sum_qx0[g]);

        v128_t b0 = wasm_v128_load(qx1 + g * 32);
        v128_t b1 = wasm_v128_load(qx1 + g * 32 + 16);
        v128_t sum1 = wasm_i32x4_add(dot16_u8_i8_wasm(lo, b0), dot16_u8_i8_wasm(hi, b1));
        acc1 = wasm_f32x4_add(acc1, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum1), wasm_f32x4_splat(s1)));
        bias1 += s1 * static_cast<float>(sum_qx1[g]);

        ptr += 20;
    }
    out0 = hsum_f32_wasm(acc0) - 8.0f * bias0;
    out1 = hsum_f32_wasm(acc1) - 8.0f * bias1;
}

inline float dot_q8_q8_wasm(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx,
    const float* sx
) {
    v128_t acc = wasm_f32x4_splat(0.0f);
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        v128_t w0 = wasm_v128_load(ptr + 4);
        v128_t w1 = wasm_v128_load(ptr + 20);
        v128_t x0 = wasm_v128_load(qx + g * 32);
        v128_t x1 = wasm_v128_load(qx + g * 32 + 16);
        v128_t sum32 = wasm_i32x4_add(dot16_i8_i8_wasm(w0, x0), dot16_i8_i8_wasm(w1, x1));
        acc = wasm_f32x4_add(acc, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum32), wasm_f32x4_splat(sw * sx[g])));
        ptr += 36;
    }
    return hsum_f32_wasm(acc);
}

inline void dot_q8_q8_pair_wasm(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx0,
    const float* sx0,
    const int8_t* qx1,
    const float* sx1,
    float& out0,
    float& out1
) {
    v128_t acc0 = wasm_f32x4_splat(0.0f);
    v128_t acc1 = wasm_f32x4_splat(0.0f);
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        v128_t w0 = wasm_v128_load(ptr + 4);
        v128_t w1 = wasm_v128_load(ptr + 20);

        v128_t a0 = wasm_v128_load(qx0 + g * 32);
        v128_t a1 = wasm_v128_load(qx0 + g * 32 + 16);
        v128_t sum0 = wasm_i32x4_add(dot16_i8_i8_wasm(w0, a0), dot16_i8_i8_wasm(w1, a1));
        acc0 = wasm_f32x4_add(acc0, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum0), wasm_f32x4_splat(sw * sx0[g])));

        v128_t b0 = wasm_v128_load(qx1 + g * 32);
        v128_t b1 = wasm_v128_load(qx1 + g * 32 + 16);
        v128_t sum1 = wasm_i32x4_add(dot16_i8_i8_wasm(w0, b0), dot16_i8_i8_wasm(w1, b1));
        acc1 = wasm_f32x4_add(acc1, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sum1), wasm_f32x4_splat(sw * sx1[g])));

        ptr += 36;
    }
    out0 = hsum_f32_wasm(acc0);
    out1 = hsum_f32_wasm(acc1);
}
#endif

inline float dot_f32(const float* a, const float* b, int n) {
#if defined(__AVX2__)
    return dot_f32_avx2(a, b, n);
#elif defined(__wasm_simd128__)
    return dot_f32_wasm(a, b, n);
#else
    float sum = 0.0f;
    for (int i = 0; i < n; ++i) sum += a[i] * b[i];
    return sum;
#endif
}

inline float dot_q4_q8(const uint8_t* w_row, int n_groups, const int8_t* qx, const float* sx, const int32_t* sum_qx) {
#if defined(__AVX2__)
    return dot_q4_q8_avx2(w_row, n_groups, qx, sx, sum_qx);
#elif defined(__wasm_simd128__)
    return dot_q4_q8_wasm(w_row, n_groups, qx, sx, sum_qx);
#else
    float acc = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        const uint8_t* qs = ptr + 4;
        const int8_t* qxg = qx + g * 32;
        int32_t d = 0;
        for (int i = 0; i < 16; ++i) {
            uint8_t b = qs[i];
            d += static_cast<int32_t>(b & 0x0Fu) * static_cast<int32_t>(qxg[i]);
            d += static_cast<int32_t>(b >> 4) * static_cast<int32_t>(qxg[i + 16]);
        }
        acc += (sw * sx[g]) * static_cast<float>(d - 8 * sum_qx[g]);
        ptr += 20;
    }
    return acc;
#endif
}

inline void dot_q4_q8_pair(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx0,
    const float* sx0,
    const int32_t* sum_qx0,
    const int8_t* qx1,
    const float* sx1,
    const int32_t* sum_qx1,
    float& out0,
    float& out1
) {
#if defined(__AVX2__)
    dot_q4_q8_pair_avx2(w_row, n_groups, qx0, sx0, sum_qx0, qx1, sx1, sum_qx1, out0, out1);
#elif defined(__wasm_simd128__)
    dot_q4_q8_pair_wasm(w_row, n_groups, qx0, sx0, sum_qx0, qx1, sx1, sum_qx1, out0, out1);
#else
    float a0 = 0.0f;
    float a1 = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        const uint8_t* qs = ptr + 4;
        const int8_t* g0 = qx0 + g * 32;
        const int8_t* g1 = qx1 + g * 32;
        int32_t d0 = 0;
        int32_t d1 = 0;
        for (int i = 0; i < 16; ++i) {
            uint8_t b = qs[i];
            int32_t lo = static_cast<int32_t>(b & 0x0Fu);
            int32_t hi = static_cast<int32_t>(b >> 4);
            d0 += lo * g0[i] + hi * g0[i + 16];
            d1 += lo * g1[i] + hi * g1[i + 16];
        }
        a0 += (sw * sx0[g]) * static_cast<float>(d0 - 8 * sum_qx0[g]);
        a1 += (sw * sx1[g]) * static_cast<float>(d1 - 8 * sum_qx1[g]);
        ptr += 20;
    }
    out0 = a0;
    out1 = a1;
#endif
}

inline float dot_q8_q8(const uint8_t* w_row, int n_groups, const int8_t* qx, const float* sx) {
#if defined(__AVX2__)
    return dot_q8_q8_avx2(w_row, n_groups, qx, sx);
#elif defined(__wasm_simd128__)
    return dot_q8_q8_wasm(w_row, n_groups, qx, sx);
#else
    float acc = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        const int8_t* qs = reinterpret_cast<const int8_t*>(ptr + 4);
        const int8_t* qxg = qx + g * 32;
        int32_t d = 0;
        for (int i = 0; i < 32; ++i) d += static_cast<int32_t>(qs[i]) * static_cast<int32_t>(qxg[i]);
        acc += (sw * sx[g]) * static_cast<float>(d);
        ptr += 36;
    }
    return acc;
#endif
}

inline void dot_q8_q8_pair(
    const uint8_t* w_row,
    int n_groups,
    const int8_t* qx0,
    const float* sx0,
    const int8_t* qx1,
    const float* sx1,
    float& out0,
    float& out1
) {
#if defined(__AVX2__)
    dot_q8_q8_pair_avx2(w_row, n_groups, qx0, sx0, qx1, sx1, out0, out1);
#elif defined(__wasm_simd128__)
    dot_q8_q8_pair_wasm(w_row, n_groups, qx0, sx0, qx1, sx1, out0, out1);
#else
    float a0 = 0.0f;
    float a1 = 0.0f;
    const uint8_t* ptr = w_row;
    for (int g = 0; g < n_groups; ++g) {
        float sw = 0.0f;
        std::memcpy(&sw, ptr, 4);
        const int8_t* qs = reinterpret_cast<const int8_t*>(ptr + 4);
        const int8_t* g0 = qx0 + g * 32;
        const int8_t* g1 = qx1 + g * 32;
        int32_t d0 = 0;
        int32_t d1 = 0;
        for (int i = 0; i < 32; ++i) {
            int32_t wv = static_cast<int32_t>(qs[i]);
            d0 += wv * g0[i];
            d1 += wv * g1[i];
        }
        a0 += (sw * sx0[g]) * static_cast<float>(d0);
        a1 += (sw * sx1[g]) * static_cast<float>(d1);
        ptr += 36;
    }
    out0 = a0;
    out1 = a1;
#endif
}

inline void rms_norm(const float* x, const float* w, float* out, int dim, float eps) {
    float ss = dot_f32(x, x, dim);
    float inv = 1.0f / std::sqrt(ss / static_cast<float>(dim) + eps);
    for (int i = 0; i < dim; ++i) {
        out[i] = x[i] * inv * w[i];
    }
}

inline void block_attn_res(
    const std::vector<std::vector<float>>& blocks,
    int n_blocks,
    const float* partial,
    bool has_partial,
    const float* qw,
    float* out,
    int dim,
    float eps
) {
    int n_src = n_blocks + (has_partial ? 1 : 0);
    if (n_src == 1) {
        const float* s0 = (n_blocks == 1) ? blocks[0].data() : partial;
        std::memcpy(out, s0, static_cast<size_t>(dim) * sizeof(float));
        return;
    }
    float scores[64];
    float max_sc = -1e30f;
    for (int i = 0; i < n_src; ++i) {
        const float* src = (i < n_blocks) ? blocks[i].data() : partial;
        float dot = dot_f32(src, qw, dim);
        float ss = dot_f32(src, src, dim);
        float inv_rms = 1.0f / std::sqrt(ss / static_cast<float>(dim) + eps);
        float sc = dot * inv_rms;
        scores[i] = sc;
        if (sc > max_sc) max_sc = sc;
    }
    float denom = 0.0f;
    for (int i = 0; i < n_src; ++i) {
        scores[i] = std::exp(scores[i] - max_sc);
        denom += scores[i];
    }
    float inv_d = 1.0f / denom;
    for (int i = 0; i < n_src; ++i) scores[i] *= inv_d;

    const float* s0 = blocks[0].data();
    float w0 = scores[0];
    for (int d = 0; d < dim; ++d) out[d] = s0[d] * w0;
    for (int i = 1; i < n_src; ++i) {
        const float* src = (i < n_blocks) ? blocks[i].data() : partial;
        float wi = scores[i];
        for (int d = 0; d < dim; ++d) out[d] += src[d] * wi;
    }
}

inline void canon_step(
    const float* x_in,
    float* x_out,
    float* hist,
    const float* w,
    const float* b,
    int dim,
    int canon_k
) {
    int width = canon_k - 1;
    for (int d = 0; d < dim; ++d) {
        const float* wd = w + d * canon_k;
        float x0 = x_in[d];
        float acc = x0 * (1.0f + wd[width]) + b[d];
        for (int j = 0; j < width; ++j) {
            acc += hist[j * dim + d] * wd[j];
        }
        x_out[d] = acc;
        for (int j = 0; j + 1 < width; ++j) {
            hist[j * dim + d] = hist[(j + 1) * dim + d];
        }
        if (width > 0) {
            hist[(width - 1) * dim + d] = x0;
        }
    }
}

inline void apply_rope_half(float* vec, const float* cos_p, const float* sin_p, int head_dim) {
    int half = head_dim / 2;
    for (int i = 0; i < half; ++i) {
        float x1 = vec[i];
        float x2 = vec[i + half];
        float c = cos_p[i];
        float s = sin_p[i];
        vec[i] = x1 * c - x2 * s;
        vec[i + half] = x1 * s + x2 * c;
    }
}

}

class ThreadPool {
public:
    explicit ThreadPool(int n_threads) { resize(n_threads); }
    ~ThreadPool() { shutdown(); }

    int num_threads() const { return n_threads_; }

    void resize(int n_threads) {
        if (n_threads < 1) n_threads = 1;
#if defined(__wasm__)
        n_threads_ = 1;
        (void)n_threads;
#else
        if (n_threads == n_threads_) return;
        shutdown();
        n_threads_ = n_threads;
        if (n_threads_ <= 1) return;
        stop_ = false;
        uint64_t start_epoch = epoch_;
        workers_.reserve(static_cast<size_t>(n_threads_ - 1));
        for (int tid = 1; tid < n_threads_; ++tid) {
            workers_.emplace_back([this, tid, start_epoch]() { worker_loop(tid, start_epoch); });
        }
#endif
    }

    template <typename Fn>
    void parallel_for(int total, const Fn& fn) {
#if defined(__wasm__)
        fn(0, total);
#else
        if (n_threads_ <= 1 || total < 64) {
            fn(0, total);
            return;
        }
        auto thunk = [](void* ctx, int a, int b) {
            (*static_cast<const Fn*>(ctx))(a, b);
        };
        {
            std::lock_guard<std::mutex> lk(mu_);
            job_fn_ = thunk;
            job_ctx_ = const_cast<void*>(static_cast<const void*>(&fn));
            job_total_ = total;
            done_.store(0, std::memory_order_relaxed);
            ++epoch_;
        }
        cv_.notify_all();
        int end0 = total / n_threads_;
        fn(0, end0);
        int target = n_threads_ - 1;
        while (done_.load(std::memory_order_acquire) < target) {
#if defined(__AVX2__)
            _mm_pause();
#else
            std::this_thread::yield();
#endif
        }
#endif
    }

private:
    void shutdown() {
#if !defined(__wasm__)
        if (workers_.empty()) return;
        {
            std::lock_guard<std::mutex> lk(mu_);
            stop_ = true;
            ++epoch_;
        }
        cv_.notify_all();
        for (auto& t : workers_) {
            if (t.joinable()) t.join();
        }
        workers_.clear();
        n_threads_ = 1;
#endif
    }

#if !defined(__wasm__)
    void worker_loop(int tid, uint64_t start_epoch) {
        uint64_t seen = start_epoch;
        for (;;) {
            void (*fn)(void*, int, int) = nullptr;
            void* ctx = nullptr;
            int total = 0;
            {
                std::unique_lock<std::mutex> lk(mu_);
                cv_.wait(lk, [&]() { return epoch_ != seen || stop_; });
                if (stop_) return;
                seen = epoch_;
                fn = job_fn_;
                ctx = job_ctx_;
                total = job_total_;
            }
            int start = (tid * total) / n_threads_;
            int end = ((tid + 1) * total) / n_threads_;
            if (start < end) {
                fn(ctx, start, end);
            }
            done_.fetch_add(1, std::memory_order_release);
        }
    }

    std::vector<std::thread> workers_;
    std::mutex mu_;
    std::condition_variable cv_;
    void (*job_fn_)(void*, int, int) = nullptr;
    void* job_ctx_ = nullptr;
    int job_total_ = 0;
    uint64_t epoch_ = 0;
    bool stop_ = false;
    std::atomic<int> done_{0};
#endif
    int n_threads_ = 1;
};

void BranchState::reset() {
    pos = 0;
    prev_token_id = 0;
    std::fill(prev_embed.begin(), prev_embed.end(), 0.0f);
    std::fill(canon_attn_hist.begin(), canon_attn_hist.end(), 0.0f);
    std::fill(canon_mlp_hist.begin(), canon_mlp_hist.end(), 0.0f);
}

MeiiieModel::MeiiieModel() {
#if defined(__wasm__)
    pool_ = new ThreadPool(1);
#else
    unsigned hc = std::thread::hardware_concurrency();
    int def_t = hc >= 8 ? 8 : (hc > 0 ? static_cast<int>(hc) : 4);
    pool_ = new ThreadPool(def_t);
#endif
}

MeiiieModel::~MeiiieModel() {
    delete pool_;
    pool_ = nullptr;
}

void MeiiieModel::set_num_threads(int n_threads) {
    if (pool_) pool_->resize(n_threads);
}

int MeiiieModel::num_threads() const {
    return pool_ ? pool_->num_threads() : 1;
}

bool MeiiieModel::load_from_file(const std::string& path, std::string* err_out) {
#if defined(__wasm__)
    if (err_out) *err_out = "load_from_file is unavailable in WASM";
    return false;
#else
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f.is_open()) {
        if (err_out) *err_out = "Cannot open model file: " + path;
        return false;
    }
    std::streamsize sz = f.tellg();
    if (sz <= 84) {
        if (err_out) *err_out = "Model file too small";
        return false;
    }
    owned_buf_.resize(static_cast<size_t>(sz));
    f.seekg(0, std::ios::beg);
    if (!f.read(reinterpret_cast<char*>(owned_buf_.data()), sz)) {
        if (err_out) *err_out = "Failed to read model file";
        return false;
    }
    return parse_weights(owned_buf_.data(), owned_buf_.size(), err_out);
#endif
}

bool MeiiieModel::load_from_buffer(const uint8_t* data, size_t size, std::string* err_out) {
    owned_buf_.clear();
    return parse_weights(data, size, err_out);
}

bool MeiiieModel::parse_weights(const uint8_t* data, size_t size, std::string* err_out) {
    if (!data || size < 84) {
        if (err_out) *err_out = "Buffer smaller than 84-byte MEIIIE01 header";
        return false;
    }
    if (std::memcmp(data, "MEIIIE01", 8) != 0) {
        if (err_out) *err_out = "Invalid magic header (expected MEIIIE01)";
        return false;
    }
    uint32_t u[16];
    float fl[3];
    std::memcpy(u, data + 8, sizeof(u));
    std::memcpy(fl, data + 72, sizeof(fl));

    cfg_.version = u[0];
    cfg_.quant_mode = u[1];
    cfg_.vocab_size = static_cast<int>(u[2]);
    cfg_.d_model = static_cast<int>(u[3]);
    cfg_.n_layers = static_cast<int>(u[4]);
    cfg_.n_heads = static_cast<int>(u[5]);
    cfg_.n_kv_heads = static_cast<int>(u[6]);
    cfg_.ffn_hidden = static_cast<int>(u[7]);
    cfg_.max_seq_len = static_cast<int>(u[8]);
    cfg_.attnres_block_size = static_cast<int>(u[9]);
    cfg_.canon_k = static_cast<int>(u[10]);
    cfg_.engram_buckets = static_cast<int>(u[11]);
    cfg_.engram_dim = static_cast<int>(u[12]);
    cfg_.use_smear = static_cast<int>(u[13]);
    cfg_.use_val_res = static_cast<int>(u[14]);
    cfg_.use_qk_norm = static_cast<int>(u[15]);
    cfg_.rms_eps = fl[0];
    cfg_.rope_theta = fl[1];
    cfg_.logit_softcap = fl[2];
    cfg_.head_dim = cfg_.d_model / cfg_.n_heads;
    cfg_.n_rep = cfg_.n_heads / cfg_.n_kv_heads;
    cfg_.embed_qmode = (cfg_.quant_mode == QUANT_FP32) ? QUANT_FP32 : QUANT_Q8;
    cfg_.layer_qmode = cfg_.quant_mode;

    raw_data_ = data;
    raw_size_ = size;
    size_t off = 84;

    auto take_bytes = [&](size_t n) -> const uint8_t* {
        if (off + n > size) return nullptr;
        const uint8_t* p = data + off;
        off += n;
        return p;
    };
    auto take_f32 = [&](size_t count) -> const float* {
        const uint8_t* p = take_bytes(count * sizeof(float));
        return reinterpret_cast<const float*>(p);
    };
    auto take_mat = [&](int rows, int cols, uint32_t qm) -> MatrixView {
        size_t nb = matrix_byte_size(rows, cols, qm);
        const uint8_t* p = take_bytes(nb);
        return MatrixView{p, rows, cols, qm};
    };

    embed_ = take_mat(cfg_.vocab_size, cfg_.d_model, cfg_.embed_qmode);
    if (!embed_.data) {
        if (err_out) *err_out = "Truncated embed.weight";
        return false;
    }

    if (cfg_.use_smear) {
        smear_tanh_ = take_f32(cfg_.d_model);
    } else {
        smear_tanh_ = nullptr;
    }

    if (cfg_.engram_buckets > 0 && cfg_.engram_dim > 0) {
        engram_table_ = take_mat(cfg_.engram_buckets, cfg_.engram_dim, cfg_.embed_qmode);
        engram_mem_proj_ = take_mat(cfg_.d_model, cfg_.engram_dim, cfg_.embed_qmode);
        engram_gate_norm_ = take_f32(cfg_.d_model);
        engram_gate_proj_ = take_mat(cfg_.d_model, cfg_.d_model, cfg_.embed_qmode);
        engram_gate_bias_ = take_f32(cfg_.d_model);
    }

    int qkv_dim = cfg_.n_heads * cfg_.head_dim + 2 * cfg_.n_kv_heads * cfg_.head_dim;
    layers_.assign(static_cast<size_t>(cfg_.n_layers), LayerWeights{});
    for (int idx = 0; idx < cfg_.n_layers; ++idx) {
        LayerWeights& lw = layers_[idx];
        if (cfg_.attnres_block_size > 0 && idx > 0) {
            lw.attn_res_qw = take_f32(cfg_.d_model);
        }
        lw.attn_norm = take_f32(cfg_.d_model);
        if (cfg_.canon_k > 0) {
            lw.canon_attn_w = take_f32(static_cast<size_t>(cfg_.d_model) * cfg_.canon_k);
            lw.canon_attn_b = take_f32(cfg_.d_model);
        }
        lw.qkv_proj = take_mat(qkv_dim, cfg_.d_model, cfg_.layer_qmode);
        if (cfg_.use_qk_norm) {
            lw.q_norm = take_f32(cfg_.head_dim);
            lw.k_norm = take_f32(cfg_.head_dim);
        }
        if (cfg_.use_val_res && idx > 0) {
            const float* lp = take_f32(1);
            lw.val_res_lam = lp ? lp[0] : 0.0f;
        }
        lw.o_proj = take_mat(cfg_.d_model, cfg_.d_model, cfg_.layer_qmode);

        if (cfg_.attnres_block_size > 0) {
            lw.mlp_res_qw = take_f32(cfg_.d_model);
        }
        lw.mlp_norm = take_f32(cfg_.d_model);
        if (cfg_.canon_k > 0) {
            lw.canon_mlp_w = take_f32(static_cast<size_t>(cfg_.d_model) * cfg_.canon_k);
            lw.canon_mlp_b = take_f32(cfg_.d_model);
        }
        lw.gate_up_proj = take_mat(2 * cfg_.ffn_hidden, cfg_.d_model, cfg_.layer_qmode);
        lw.down_proj = take_mat(cfg_.d_model, cfg_.ffn_hidden, cfg_.layer_qmode);
    }

    if (cfg_.attnres_block_size > 0) {
        final_res_qw_ = take_f32(cfg_.d_model);
    } else {
        final_res_qw_ = nullptr;
    }
    final_norm_ = take_f32(cfg_.d_model);
    if (!final_norm_ || off != size) {
        if (err_out) {
            *err_out = "Weight file size mismatch (parsed " + std::to_string(off) + " of " + std::to_string(size) + " bytes)";
        }
        return false;
    }

    int half_d = cfg_.head_dim / 2;
    rope_cos_.resize(static_cast<size_t>(cfg_.max_seq_len) * half_d);
    rope_sin_.resize(static_cast<size_t>(cfg_.max_seq_len) * half_d);
    for (int t = 0; t < cfg_.max_seq_len; ++t) {
        for (int i = 0; i < half_d; ++i) {
            double inv_freq = 1.0 / std::pow(static_cast<double>(cfg_.rope_theta), static_cast<double>(2 * i) / cfg_.head_dim);
            double ang = static_cast<double>(t) * inv_freq;
            rope_cos_[t * half_d + i] = static_cast<float>(std::cos(ang));
            rope_sin_[t * half_d + i] = static_cast<float>(std::sin(ang));
        }
    }

    ensure_scratch(2);
    return true;
}

void MeiiieModel::ensure_scratch(int batch) {
    int D = cfg_.d_model;
    int qkv_dim = cfg_.n_heads * cfg_.head_dim + 2 * cfg_.n_kv_heads * cfg_.head_dim;
    int kv_dim = cfg_.n_kv_heads * cfg_.head_dim;
    int max_cols = std::max({D, cfg_.ffn_hidden, cfg_.engram_dim});
    int max_blocks = (cfg_.attnres_block_size > 0) ? (1 + (cfg_.n_layers + cfg_.attnres_block_size - 1) / cfg_.attnres_block_size) : 1;

    for (int b = 0; b < batch; ++b) {
        scratch_.h[b].resize(D);
        scratch_.tmp[b].resize(D);
        scratch_.x[b].resize(D);
        scratch_.qkv[b].resize(qkv_dim);
        scratch_.v0[b].resize(kv_dim);
        scratch_.attn_out[b].resize(D);
        scratch_.gate_up[b].resize(2 * cfg_.ffn_hidden);
        scratch_.ffn_hid[b].resize(cfg_.ffn_hidden);
        scratch_.delta[b].resize(D);
        scratch_.eng_mem[b].resize(D);
        scratch_.eng_gate[b].resize(D);
        scratch_.eng_row[b].resize(std::max(1, cfg_.engram_dim));
        scratch_.partial[b].resize(D);
        scratch_.blocks[b].resize(max_blocks);
        for (auto& blk : scratch_.blocks[b]) blk.resize(D);
        scratch_.qx[b].resize(max_cols);
        scratch_.qx_scales[b].resize(max_cols / GROUP_SIZE + 1);
        scratch_.qx_sums[b].resize(max_cols / GROUP_SIZE + 1);
    }
    scratch_.attn_scores.resize(cfg_.max_seq_len);
}

BranchState MeiiieModel::create_state(int max_kv_len) const {
    BranchState st;
    st.max_kv_len = (max_kv_len > 0 && max_kv_len <= cfg_.max_seq_len) ? max_kv_len : cfg_.max_seq_len;
    st.use_bf16_kv = (cfg_.quant_mode != QUANT_FP32);
    st.prev_embed.assign(cfg_.d_model, 0.0f);
    int width = std::max(0, cfg_.canon_k - 1);
    size_t c_sz = static_cast<size_t>(cfg_.n_layers) * width * cfg_.d_model;
    st.canon_attn_hist.assign(c_sz, 0.0f);
    st.canon_mlp_hist.assign(c_sz, 0.0f);
    size_t kv_sz = static_cast<size_t>(cfg_.n_layers) * cfg_.n_kv_heads * st.max_kv_len * cfg_.head_dim;
    if (st.use_bf16_kv) {
        st.k_cache_bf16.assign(kv_sz, 0);
        st.v_cache_bf16.assign(kv_sz, 0);
    } else {
        st.k_cache_f32.assign(kv_sz, 0.0f);
        st.v_cache_f32.assign(kv_sz, 0.0f);
    }
    st.pos = 0;
    st.prev_token_id = 0;
    return st;
}

static void matvec_single(
    ThreadPool* pool,
    const MatrixView& m,
    const float* x,
    float* y,
    int8_t* qx,
    float* qx_scales,
    int32_t* qx_sums
) {
    int rows = m.rows;
    int cols = m.cols;
    if (m.qmode == QUANT_FP32) {
        const float* wf = reinterpret_cast<const float*>(m.data);
        pool->parallel_for(rows, [&](int a, int b) {
            for (int r = a; r < b; ++r) {
                y[r] = dot_f32(wf + static_cast<size_t>(r) * cols, x, cols);
            }
        });
        return;
    }
    quantize_vec_q8(x, cols, qx, qx_scales, qx_sums);
    int n_groups = cols / GROUP_SIZE;
    if (m.qmode == QUANT_Q4) {
        size_t stride = static_cast<size_t>(n_groups) * 20u;
        pool->parallel_for(rows, [&](int a, int b) {
            for (int r = a; r < b; ++r) {
                y[r] = dot_q4_q8(m.data + static_cast<size_t>(r) * stride, n_groups, qx, qx_scales, qx_sums);
            }
        });
        return;
    }
    if (m.qmode == QUANT_Q8) {
        size_t stride = static_cast<size_t>(n_groups) * 36u;
        pool->parallel_for(rows, [&](int a, int b) {
            for (int r = a; r < b; ++r) {
                y[r] = dot_q8_q8(m.data + static_cast<size_t>(r) * stride, n_groups, qx, qx_scales);
            }
        });
    }
}

static void matvec_pair(
    ThreadPool* pool,
    const MatrixView& m,
    const float* x0,
    const float* x1,
    float* y0,
    float* y1,
    int8_t* qx0,
    float* sx0,
    int32_t* sum0,
    int8_t* qx1,
    float* sx1,
    int32_t* sum1
) {
    int rows = m.rows;
    int cols = m.cols;
    if (m.qmode == QUANT_FP32) {
        const float* wf = reinterpret_cast<const float*>(m.data);
        pool->parallel_for(rows, [&](int a, int b) {
            for (int r = a; r < b; ++r) {
                const float* wr = wf + static_cast<size_t>(r) * cols;
                y0[r] = dot_f32(wr, x0, cols);
                y1[r] = dot_f32(wr, x1, cols);
            }
        });
        return;
    }
    quantize_vec_q8(x0, cols, qx0, sx0, sum0);
    quantize_vec_q8(x1, cols, qx1, sx1, sum1);
    int n_groups = cols / GROUP_SIZE;
    if (m.qmode == QUANT_Q4) {
        size_t stride = static_cast<size_t>(n_groups) * 20u;
        pool->parallel_for(rows, [&](int a, int b) {
            for (int r = a; r < b; ++r) {
                dot_q4_q8_pair(
                    m.data + static_cast<size_t>(r) * stride,
                    n_groups,
                    qx0, sx0, sum0,
                    qx1, sx1, sum1,
                    y0[r], y1[r]
                );
            }
        });
        return;
    }
    if (m.qmode == QUANT_Q8) {
        size_t stride = static_cast<size_t>(n_groups) * 36u;
        pool->parallel_for(rows, [&](int a, int b) {
            for (int r = a; r < b; ++r) {
                dot_q8_q8_pair(
                    m.data + static_cast<size_t>(r) * stride,
                    n_groups,
                    qx0, sx0,
                    qx1, sx1,
                    y0[r], y1[r]
                );
            }
        });
    }
}

static void gqa_attend_step(
    const ModelConfig& cfg,
    const LayerWeights& lw,
    int layer_idx,
    BranchState& st,
    float* qkv,
    float* v0,
    float* attn_out,
    const float* rope_cos,
    const float* rope_sin,
    float* scores_buf
) {
    int H = cfg.n_heads;
    int KVH = cfg.n_kv_heads;
    int HD = cfg.head_dim;
    int pos = st.pos;
    float* q_base = qkv;
    float* k_base = qkv + H * HD;
    float* v_base = k_base + KVH * HD;

    if (cfg.use_qk_norm) {
        for (int h = 0; h < H; ++h) {
            rms_norm(q_base + h * HD, lw.q_norm, q_base + h * HD, HD, cfg.rms_eps);
        }
        for (int kh = 0; kh < KVH; ++kh) {
            rms_norm(k_base + kh * HD, lw.k_norm, k_base + kh * HD, HD, cfg.rms_eps);
        }
    }

    int half_d = HD / 2;
    const float* c_p = rope_cos + pos * half_d;
    const float* s_p = rope_sin + pos * half_d;
    for (int h = 0; h < H; ++h) apply_rope_half(q_base + h * HD, c_p, s_p, HD);
    for (int kh = 0; kh < KVH; ++kh) apply_rope_half(k_base + kh * HD, c_p, s_p, HD);

    if (layer_idx == 0) {
        std::memcpy(v0, v_base, static_cast<size_t>(KVH * HD) * sizeof(float));
    } else if (cfg.use_val_res) {
        float lam = lw.val_res_lam;
        float one_m = 1.0f - lam;
        int n_v = KVH * HD;
        for (int i = 0; i < n_v; ++i) {
            v_base[i] = one_m * v_base[i] + lam * v0[i];
        }
    }

    size_t layer_kv_stride = static_cast<size_t>(KVH) * st.max_kv_len * HD;
    size_t head_kv_stride = static_cast<size_t>(st.max_kv_len) * HD;
    for (int kh = 0; kh < KVH; ++kh) {
        size_t dst_off = static_cast<size_t>(layer_idx) * layer_kv_stride + static_cast<size_t>(kh) * head_kv_stride + static_cast<size_t>(pos) * HD;
        const float* ks = k_base + kh * HD;
        const float* vs = v_base + kh * HD;
        if (st.use_bf16_kv) {
            uint16_t* kd = st.k_cache_bf16.data() + dst_off;
            uint16_t* vd = st.v_cache_bf16.data() + dst_off;
            for (int d = 0; d < HD; ++d) {
                kd[d] = f32_to_bf16(ks[d]);
                vd[d] = f32_to_bf16(vs[d]);
            }
        } else {
            std::memcpy(st.k_cache_f32.data() + dst_off, ks, static_cast<size_t>(HD) * sizeof(float));
            std::memcpy(st.v_cache_f32.data() + dst_off, vs, static_cast<size_t>(HD) * sizeof(float));
        }
    }

    float scale = 1.0f / std::sqrt(static_cast<float>(HD));
    int seq_len = pos + 1;
    float kv_tmp[256];
    for (int h = 0; h < H; ++h) {
        int kh = h / cfg.n_rep;
        const float* qh = q_base + h * HD;
        size_t kh_base = static_cast<size_t>(layer_idx) * layer_kv_stride + static_cast<size_t>(kh) * head_kv_stride;
        float max_s = -1e30f;
        if (st.use_bf16_kv) {
            const uint16_t* k_head = st.k_cache_bf16.data() + kh_base;
            for (int t = 0; t < seq_len; ++t) {
                const uint16_t* kt = k_head + static_cast<size_t>(t) * HD;
                for (int d = 0; d < HD; ++d) kv_tmp[d] = bf16_to_f32(kt[d]);
                float sc = dot_f32(qh, kv_tmp, HD) * scale;
                scores_buf[t] = sc;
                if (sc > max_s) max_s = sc;
            }
        } else {
            const float* k_head = st.k_cache_f32.data() + kh_base;
            for (int t = 0; t < seq_len; ++t) {
                float sc = dot_f32(qh, k_head + static_cast<size_t>(t) * HD, HD) * scale;
                scores_buf[t] = sc;
                if (sc > max_s) max_s = sc;
            }
        }
        float sum_e = 0.0f;
        for (int t = 0; t < seq_len; ++t) {
            float e = std::exp(scores_buf[t] - max_s);
            scores_buf[t] = e;
            sum_e += e;
        }
        float inv_e = 1.0f / sum_e;
        float* oh = attn_out + h * HD;
        std::fill(oh, oh + HD, 0.0f);
        if (st.use_bf16_kv) {
            const uint16_t* v_head = st.v_cache_bf16.data() + kh_base;
            for (int t = 0; t < seq_len; ++t) {
                float p = scores_buf[t] * inv_e;
                const uint16_t* vt = v_head + static_cast<size_t>(t) * HD;
                for (int d = 0; d < HD; ++d) oh[d] += p * bf16_to_f32(vt[d]);
            }
        } else {
            const float* v_head = st.v_cache_f32.data() + kh_base;
            for (int t = 0; t < seq_len; ++t) {
                float p = scores_buf[t] * inv_e;
                const float* vt = v_head + static_cast<size_t>(t) * HD;
                for (int d = 0; d < HD; ++d) oh[d] += p * vt[d];
            }
        }
    }
}

void MeiiieModel::forward_token(BranchState& st, int token_id, float* out_logits, bool compute_logits) {
    if (st.pos >= st.max_kv_len) return;
    int D = cfg_.d_model;
    float* h = scratch_.h[0].data();
    dequant_row(embed_, token_id, h);

    if (cfg_.use_smear) {
        if (st.pos > 0) {
            for (int d = 0; d < D; ++d) {
                float raw_d = h[d];
                h[d] = raw_d + smear_tanh_[d] * st.prev_embed[d];
                st.prev_embed[d] = raw_d;
            }
        } else {
            std::memcpy(st.prev_embed.data(), h, static_cast<size_t>(D) * sizeof(float));
        }
    }

    if (cfg_.engram_buckets > 0 && cfg_.engram_dim > 0) {
        int prev_id = (st.pos > 0) ? st.prev_token_id : 0;
        uint64_t hashed = ((static_cast<uint64_t>(prev_id) * 1000003ULL) ^ (static_cast<uint64_t>(token_id) * 9176ULL))
            % static_cast<uint64_t>(cfg_.engram_buckets);
        dequant_row(engram_table_, static_cast<int>(hashed), scratch_.eng_row[0].data());
        matvec_single(
            pool_, engram_mem_proj_, scratch_.eng_row[0].data(), scratch_.eng_mem[0].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data()
        );
        rms_norm(h, engram_gate_norm_, scratch_.tmp[0].data(), D, cfg_.rms_eps);
        matvec_single(
            pool_, engram_gate_proj_, scratch_.tmp[0].data(), scratch_.eng_gate[0].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data()
        );
        for (int d = 0; d < D; ++d) {
            float g = sigmoid_safe(scratch_.eng_gate[0][d] + engram_gate_bias_[d]);
            h[d] += g * scratch_.eng_mem[0][d];
        }
    }
    st.prev_token_id = token_id;

    int n_blocks = 1;
    bool has_partial = false;
    std::memcpy(scratch_.blocks[0][0].data(), h, static_cast<size_t>(D) * sizeof(float));
    int width = std::max(0, cfg_.canon_k - 1);

    for (int idx = 0; idx < cfg_.n_layers; ++idx) {
        const LayerWeights& lw = layers_[idx];
        float* h_in = scratch_.tmp[0].data();
        if (cfg_.attnres_block_size > 0) {
            if (idx == 0) {
                std::memcpy(h_in, scratch_.blocks[0][0].data(), static_cast<size_t>(D) * sizeof(float));
            } else {
                block_attn_res(scratch_.blocks[0], n_blocks, scratch_.partial[0].data(), has_partial, lw.attn_res_qw, h_in, D, cfg_.rms_eps);
            }
        } else {
            std::memcpy(h_in, h, static_cast<size_t>(D) * sizeof(float));
        }

        rms_norm(h_in, lw.attn_norm, scratch_.x[0].data(), D, cfg_.rms_eps);
        const float* x_attn_in = scratch_.x[0].data();
        if (cfg_.canon_k > 0) {
            float* c_hist = st.canon_attn_hist.data() + static_cast<size_t>(idx) * width * D;
            canon_step(scratch_.x[0].data(), scratch_.tmp[0].data(), c_hist, lw.canon_attn_w, lw.canon_attn_b, D, cfg_.canon_k);
            x_attn_in = scratch_.tmp[0].data();
        }
        matvec_single(
            pool_, lw.qkv_proj, x_attn_in, scratch_.qkv[0].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data()
        );
        gqa_attend_step(
            cfg_, lw, idx, st, scratch_.qkv[0].data(), scratch_.v0[0].data(),
            scratch_.attn_out[0].data(), rope_cos_.data(), rope_sin_.data(), scratch_.attn_scores.data()
        );
        matvec_single(
            pool_, lw.o_proj, scratch_.attn_out[0].data(), scratch_.delta[0].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data()
        );

        if (cfg_.attnres_block_size > 0) {
            if (!has_partial) {
                std::memcpy(scratch_.partial[0].data(), scratch_.delta[0].data(), static_cast<size_t>(D) * sizeof(float));
                has_partial = true;
            } else {
                for (int d = 0; d < D; ++d) scratch_.partial[0][d] += scratch_.delta[0][d];
            }
            block_attn_res(scratch_.blocks[0], n_blocks, scratch_.partial[0].data(), true, lw.mlp_res_qw, h, D, cfg_.rms_eps);
        } else {
            for (int d = 0; d < D; ++d) h[d] += scratch_.delta[0][d];
        }

        rms_norm(h, lw.mlp_norm, scratch_.x[0].data(), D, cfg_.rms_eps);
        const float* x_mlp_in = scratch_.x[0].data();
        if (cfg_.canon_k > 0) {
            float* c_hist = st.canon_mlp_hist.data() + static_cast<size_t>(idx) * width * D;
            canon_step(scratch_.x[0].data(), scratch_.tmp[0].data(), c_hist, lw.canon_mlp_w, lw.canon_mlp_b, D, cfg_.canon_k);
            x_mlp_in = scratch_.tmp[0].data();
        }
        matvec_single(
            pool_, lw.gate_up_proj, x_mlp_in, scratch_.gate_up[0].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data()
        );
        int F = cfg_.ffn_hidden;
        const float* gate = scratch_.gate_up[0].data();
        const float* up = gate + F;
        for (int i = 0; i < F; ++i) {
            float g = gate[i];
            scratch_.ffn_hid[0][i] = (g * sigmoid_safe(g)) * up[i];
        }
        matvec_single(
            pool_, lw.down_proj, scratch_.ffn_hid[0].data(), scratch_.delta[0].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data()
        );
        if (cfg_.attnres_block_size > 0) {
            for (int d = 0; d < D; ++d) scratch_.partial[0][d] += scratch_.delta[0][d];
            if ((idx + 1) % cfg_.attnres_block_size == 0) {
                std::memcpy(scratch_.blocks[0][n_blocks].data(), scratch_.partial[0].data(), static_cast<size_t>(D) * sizeof(float));
                ++n_blocks;
                has_partial = false;
            }
        } else {
            for (int d = 0; d < D; ++d) h[d] += scratch_.delta[0][d];
        }
    }

    st.pos += 1;
    if (!compute_logits || !out_logits) return;

    if (cfg_.attnres_block_size > 0) {
        block_attn_res(scratch_.blocks[0], n_blocks, scratch_.partial[0].data(), has_partial, final_res_qw_, h, D, cfg_.rms_eps);
    }
    rms_norm(h, final_norm_, scratch_.x[0].data(), D, cfg_.rms_eps);
    matvec_single(
        pool_, embed_, scratch_.x[0].data(), out_logits,
        scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data()
    );
    if (cfg_.logit_softcap > 0.0f) {
        float cap = cfg_.logit_softcap;
        float inv_cap = 1.0f / cap;
        for (int v = 0; v < cfg_.vocab_size; ++v) {
            out_logits[v] = cap * std::tanh(out_logits[v] * inv_cap);
        }
    }
}

void MeiiieModel::forward_token_pair(
    BranchState& st0,
    int tok0,
    BranchState& st1,
    int tok1,
    float* out_logits0,
    float* out_logits1,
    bool compute_logits
) {
    if (st0.pos >= st0.max_kv_len || st1.pos >= st1.max_kv_len) return;
    int D = cfg_.d_model;
    BranchState* states[2] = {&st0, &st1};
    int toks[2] = {tok0, tok1};

    for (int b = 0; b < 2; ++b) {
        float* h = scratch_.h[b].data();
        dequant_row(embed_, toks[b], h);
        if (cfg_.use_smear) {
            if (states[b]->pos > 0) {
                for (int d = 0; d < D; ++d) {
                    float raw_d = h[d];
                    h[d] = raw_d + smear_tanh_[d] * states[b]->prev_embed[d];
                    states[b]->prev_embed[d] = raw_d;
                }
            } else {
                std::memcpy(states[b]->prev_embed.data(), h, static_cast<size_t>(D) * sizeof(float));
            }
        }
    }

    if (cfg_.engram_buckets > 0 && cfg_.engram_dim > 0) {
        for (int b = 0; b < 2; ++b) {
            int prev_id = (states[b]->pos > 0) ? states[b]->prev_token_id : 0;
            uint64_t hashed = ((static_cast<uint64_t>(prev_id) * 1000003ULL) ^ (static_cast<uint64_t>(toks[b]) * 9176ULL))
                % static_cast<uint64_t>(cfg_.engram_buckets);
            dequant_row(engram_table_, static_cast<int>(hashed), scratch_.eng_row[b].data());
            rms_norm(scratch_.h[b].data(), engram_gate_norm_, scratch_.tmp[b].data(), D, cfg_.rms_eps);
        }
        matvec_pair(
            pool_, engram_mem_proj_,
            scratch_.eng_row[0].data(), scratch_.eng_row[1].data(),
            scratch_.eng_mem[0].data(), scratch_.eng_mem[1].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data(),
            scratch_.qx[1].data(), scratch_.qx_scales[1].data(), scratch_.qx_sums[1].data()
        );
        matvec_pair(
            pool_, engram_gate_proj_,
            scratch_.tmp[0].data(), scratch_.tmp[1].data(),
            scratch_.eng_gate[0].data(), scratch_.eng_gate[1].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data(),
            scratch_.qx[1].data(), scratch_.qx_scales[1].data(), scratch_.qx_sums[1].data()
        );
        for (int b = 0; b < 2; ++b) {
            for (int d = 0; d < D; ++d) {
                float g = sigmoid_safe(scratch_.eng_gate[b][d] + engram_gate_bias_[d]);
                scratch_.h[b][d] += g * scratch_.eng_mem[b][d];
            }
        }
    }
    st0.prev_token_id = tok0;
    st1.prev_token_id = tok1;

    int n_blocks = 1;
    bool has_partial = false;
    for (int b = 0; b < 2; ++b) {
        std::memcpy(scratch_.blocks[b][0].data(), scratch_.h[b].data(), static_cast<size_t>(D) * sizeof(float));
    }
    int width = std::max(0, cfg_.canon_k - 1);

    for (int idx = 0; idx < cfg_.n_layers; ++idx) {
        const LayerWeights& lw = layers_[idx];
        const float* x_attn_in[2] = {nullptr, nullptr};
        for (int b = 0; b < 2; ++b) {
            float* h_in = scratch_.tmp[b].data();
            if (cfg_.attnres_block_size > 0) {
                if (idx == 0) {
                    std::memcpy(h_in, scratch_.blocks[b][0].data(), static_cast<size_t>(D) * sizeof(float));
                } else {
                    block_attn_res(scratch_.blocks[b], n_blocks, scratch_.partial[b].data(), has_partial, lw.attn_res_qw, h_in, D, cfg_.rms_eps);
                }
            } else {
                std::memcpy(h_in, scratch_.h[b].data(), static_cast<size_t>(D) * sizeof(float));
            }
            rms_norm(h_in, lw.attn_norm, scratch_.x[b].data(), D, cfg_.rms_eps);
            x_attn_in[b] = scratch_.x[b].data();
            if (cfg_.canon_k > 0) {
                float* c_hist = states[b]->canon_attn_hist.data() + static_cast<size_t>(idx) * width * D;
                canon_step(scratch_.x[b].data(), scratch_.tmp[b].data(), c_hist, lw.canon_attn_w, lw.canon_attn_b, D, cfg_.canon_k);
                x_attn_in[b] = scratch_.tmp[b].data();
            }
        }

        matvec_pair(
            pool_, lw.qkv_proj,
            x_attn_in[0], x_attn_in[1],
            scratch_.qkv[0].data(), scratch_.qkv[1].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data(),
            scratch_.qx[1].data(), scratch_.qx_scales[1].data(), scratch_.qx_sums[1].data()
        );
        for (int b = 0; b < 2; ++b) {
            gqa_attend_step(
                cfg_, lw, idx, *states[b], scratch_.qkv[b].data(), scratch_.v0[b].data(),
                scratch_.attn_out[b].data(), rope_cos_.data(), rope_sin_.data(), scratch_.attn_scores.data()
            );
        }
        matvec_pair(
            pool_, lw.o_proj,
            scratch_.attn_out[0].data(), scratch_.attn_out[1].data(),
            scratch_.delta[0].data(), scratch_.delta[1].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data(),
            scratch_.qx[1].data(), scratch_.qx_scales[1].data(), scratch_.qx_sums[1].data()
        );

        const float* x_mlp_in[2] = {nullptr, nullptr};
        for (int b = 0; b < 2; ++b) {
            if (cfg_.attnres_block_size > 0) {
                if (!has_partial) {
                    std::memcpy(scratch_.partial[b].data(), scratch_.delta[b].data(), static_cast<size_t>(D) * sizeof(float));
                } else {
                    for (int d = 0; d < D; ++d) scratch_.partial[b][d] += scratch_.delta[b][d];
                }
                block_attn_res(scratch_.blocks[b], n_blocks, scratch_.partial[b].data(), true, lw.mlp_res_qw, scratch_.h[b].data(), D, cfg_.rms_eps);
            } else {
                for (int d = 0; d < D; ++d) scratch_.h[b][d] += scratch_.delta[b][d];
            }
            rms_norm(scratch_.h[b].data(), lw.mlp_norm, scratch_.x[b].data(), D, cfg_.rms_eps);
            x_mlp_in[b] = scratch_.x[b].data();
            if (cfg_.canon_k > 0) {
                float* c_hist = states[b]->canon_mlp_hist.data() + static_cast<size_t>(idx) * width * D;
                canon_step(scratch_.x[b].data(), scratch_.tmp[b].data(), c_hist, lw.canon_mlp_w, lw.canon_mlp_b, D, cfg_.canon_k);
                x_mlp_in[b] = scratch_.tmp[b].data();
            }
        }
        has_partial = true;

        matvec_pair(
            pool_, lw.gate_up_proj,
            x_mlp_in[0], x_mlp_in[1],
            scratch_.gate_up[0].data(), scratch_.gate_up[1].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data(),
            scratch_.qx[1].data(), scratch_.qx_scales[1].data(), scratch_.qx_sums[1].data()
        );
        int F = cfg_.ffn_hidden;
        for (int b = 0; b < 2; ++b) {
            const float* gate = scratch_.gate_up[b].data();
            const float* up = gate + F;
            for (int i = 0; i < F; ++i) {
                float g = gate[i];
                scratch_.ffn_hid[b][i] = (g * sigmoid_safe(g)) * up[i];
            }
        }
        matvec_pair(
            pool_, lw.down_proj,
            scratch_.ffn_hid[0].data(), scratch_.ffn_hid[1].data(),
            scratch_.delta[0].data(), scratch_.delta[1].data(),
            scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data(),
            scratch_.qx[1].data(), scratch_.qx_scales[1].data(), scratch_.qx_sums[1].data()
        );

        if (cfg_.attnres_block_size > 0) {
            for (int b = 0; b < 2; ++b) {
                for (int d = 0; d < D; ++d) scratch_.partial[b][d] += scratch_.delta[b][d];
            }
            if ((idx + 1) % cfg_.attnres_block_size == 0) {
                for (int b = 0; b < 2; ++b) {
                    std::memcpy(scratch_.blocks[b][n_blocks].data(), scratch_.partial[b].data(), static_cast<size_t>(D) * sizeof(float));
                }
                ++n_blocks;
                has_partial = false;
            }
        } else {
            for (int b = 0; b < 2; ++b) {
                for (int d = 0; d < D; ++d) scratch_.h[b][d] += scratch_.delta[b][d];
            }
        }
    }

    st0.pos += 1;
    st1.pos += 1;
    if (!compute_logits || !out_logits0 || !out_logits1) return;

    for (int b = 0; b < 2; ++b) {
        if (cfg_.attnres_block_size > 0) {
            block_attn_res(scratch_.blocks[b], n_blocks, scratch_.partial[b].data(), has_partial, final_res_qw_, scratch_.h[b].data(), D, cfg_.rms_eps);
        }
        rms_norm(scratch_.h[b].data(), final_norm_, scratch_.x[b].data(), D, cfg_.rms_eps);
    }
    matvec_pair(
        pool_, embed_,
        scratch_.x[0].data(), scratch_.x[1].data(),
        out_logits0, out_logits1,
        scratch_.qx[0].data(), scratch_.qx_scales[0].data(), scratch_.qx_sums[0].data(),
        scratch_.qx[1].data(), scratch_.qx_scales[1].data(), scratch_.qx_sums[1].data()
    );
    if (cfg_.logit_softcap > 0.0f) {
        float cap = cfg_.logit_softcap;
        float inv_cap = 1.0f / cap;
        for (int v = 0; v < cfg_.vocab_size; ++v) {
            out_logits0[v] = cap * std::tanh(out_logits0[v] * inv_cap);
            out_logits1[v] = cap * std::tanh(out_logits1[v] * inv_cap);
        }
    }
}

}
