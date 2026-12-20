#include "meiiie_core.hpp"

#include <cstdlib>
#include <cstring>
#include <string>

#if defined(_WIN32)
#define MEIIIE_EXPORT __declspec(dllexport)
#elif defined(__wasm__)
#define MEIIIE_EXPORT __attribute__((visibility("default")))
#else
#define MEIIIE_EXPORT __attribute__((visibility("default")))
#endif

static std::string g_last_err;

extern "C" {

MEIIIE_EXPORT void* meiiie_alloc(size_t n_bytes) {
    return std::malloc(n_bytes > 0 ? n_bytes : 1);
}

MEIIIE_EXPORT void meiiie_free(void* ptr) {
    std::free(ptr);
}

MEIIIE_EXPORT const char* meiiie_last_error() {
    return g_last_err.c_str();
}

MEIIIE_EXPORT void* meiiie_load_file(const char* path, int n_threads) {
    auto* m = new meiiie::MeiiieModel();
    if (n_threads > 0) m->set_num_threads(n_threads);
    std::string err;
    if (!m->load_from_file(path ? path : "", &err)) {
        g_last_err = err;
        delete m;
        return nullptr;
    }
    return m;
}

MEIIIE_EXPORT void* meiiie_load_buffer(const uint8_t* data, size_t size, int n_threads) {
    auto* m = new meiiie::MeiiieModel();
    if (n_threads > 0) m->set_num_threads(n_threads);
    std::string err;
    if (!m->load_from_buffer(data, size, &err)) {
        g_last_err = err;
        delete m;
        return nullptr;
    }
    return m;
}

MEIIIE_EXPORT void meiiie_destroy(void* handle) {
    delete static_cast<meiiie::MeiiieModel*>(handle);
}

MEIIIE_EXPORT void meiiie_set_threads(void* handle, int n_threads) {
    if (handle) static_cast<meiiie::MeiiieModel*>(handle)->set_num_threads(n_threads);
}

MEIIIE_EXPORT int meiiie_vocab_size(void* handle) {
    return handle ? static_cast<meiiie::MeiiieModel*>(handle)->config().vocab_size : 0;
}

MEIIIE_EXPORT int meiiie_max_seq_len(void* handle) {
    return handle ? static_cast<meiiie::MeiiieModel*>(handle)->config().max_seq_len : 0;
}

MEIIIE_EXPORT int meiiie_quant_mode(void* handle) {
    return handle ? static_cast<int>(static_cast<meiiie::MeiiieModel*>(handle)->config().quant_mode) : -1;
}

MEIIIE_EXPORT void* meiiie_state_create(void* handle, int max_kv_len) {
    if (!handle) return nullptr;
    auto* m = static_cast<meiiie::MeiiieModel*>(handle);
    return new meiiie::BranchState(m->create_state(max_kv_len));
}

MEIIIE_EXPORT void meiiie_state_reset(void* st) {
    if (st) static_cast<meiiie::BranchState*>(st)->reset();
}

MEIIIE_EXPORT int meiiie_state_pos(void* st) {
    return st ? static_cast<meiiie::BranchState*>(st)->pos : 0;
}

MEIIIE_EXPORT void meiiie_state_destroy(void* st) {
    delete static_cast<meiiie::BranchState*>(st);
}

MEIIIE_EXPORT void meiiie_forward_token(
    void* handle,
    void* st,
    int token_id,
    float* out_logits,
    int compute_logits
) {
    if (!handle || !st) return;
    static_cast<meiiie::MeiiieModel*>(handle)->forward_token(
        *static_cast<meiiie::BranchState*>(st),
        token_id,
        out_logits,
        compute_logits != 0
    );
}

MEIIIE_EXPORT void meiiie_forward_token_pair(
    void* handle,
    void* st0,
    int tok0,
    void* st1,
    int tok1,
    float* out_logits0,
    float* out_logits1,
    int compute_logits
) {
    if (!handle || !st0 || !st1) return;
    static_cast<meiiie::MeiiieModel*>(handle)->forward_token_pair(
        *static_cast<meiiie::BranchState*>(st0),
        tok0,
        *static_cast<meiiie::BranchState*>(st1),
        tok1,
        out_logits0,
        out_logits1,
        compute_logits != 0
    );
}

}
