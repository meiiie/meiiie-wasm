#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace meiiie {

constexpr uint32_t QUANT_FP32 = 0;
constexpr uint32_t QUANT_Q8 = 1;
constexpr uint32_t QUANT_Q4 = 2;
constexpr int GROUP_SIZE = 32;

struct ModelConfig {
    uint32_t version = 1;
    uint32_t quant_mode = QUANT_Q4;
    int vocab_size = 0;
    int d_model = 0;
    int n_layers = 0;
    int n_heads = 0;
    int n_kv_heads = 0;
    int head_dim = 0;
    int n_rep = 1;
    int ffn_hidden = 0;
    int max_seq_len = 0;
    int attnres_block_size = 0;
    int canon_k = 0;
    int engram_buckets = 0;
    int engram_dim = 0;
    int use_smear = 0;
    int use_val_res = 0;
    int use_qk_norm = 0;
    float rms_eps = 1e-6f;
    float rope_theta = 10000.0f;
    float logit_softcap = 0.0f;
    uint32_t embed_qmode = QUANT_Q8;
    uint32_t layer_qmode = QUANT_Q4;
};

struct MatrixView {
    const uint8_t* data = nullptr;
    int rows = 0;
    int cols = 0;
    uint32_t qmode = QUANT_FP32;
};

struct LayerWeights {
    const float* attn_res_qw = nullptr;
    const float* attn_norm = nullptr;
    const float* canon_attn_w = nullptr;
    const float* canon_attn_b = nullptr;
    MatrixView qkv_proj;
    const float* q_norm = nullptr;
    const float* k_norm = nullptr;
    float val_res_lam = 0.0f;
    MatrixView o_proj;

    const float* mlp_res_qw = nullptr;
    const float* mlp_norm = nullptr;
    const float* canon_mlp_w = nullptr;
    const float* canon_mlp_b = nullptr;
    MatrixView gate_up_proj;
    MatrixView down_proj;
};

struct BranchState {
    int pos = 0;
    int max_kv_len = 0;
    int prev_token_id = 0;
    bool use_bf16_kv = true;
    std::vector<float> prev_embed;
    std::vector<float> canon_attn_hist;
    std::vector<float> canon_mlp_hist;
    std::vector<uint16_t> k_cache_bf16;
    std::vector<uint16_t> v_cache_bf16;
    std::vector<float> k_cache_f32;
    std::vector<float> v_cache_f32;

    void reset();
};

class ThreadPool;

class MeiiieModel {
public:
    MeiiieModel();
    ~MeiiieModel();

    bool load_from_buffer(const uint8_t* data, size_t size, std::string* err_out = nullptr);
    bool load_from_file(const std::string& path, std::string* err_out = nullptr);
    void set_num_threads(int n_threads);
    int num_threads() const;

    const ModelConfig& config() const { return cfg_; }
    BranchState create_state(int max_kv_len = 0) const;

    void forward_token(BranchState& st, int token_id, float* out_logits, bool compute_logits = true);
    void forward_token_pair(
        BranchState& st0,
        int tok0,
        BranchState& st1,
        int tok1,
        float* out_logits0,
        float* out_logits1,
        bool compute_logits = true
    );

private:
    bool parse_weights(const uint8_t* data, size_t size, std::string* err_out);
    void ensure_scratch(int batch);

    ModelConfig cfg_;
    std::vector<uint8_t> owned_buf_;
    const uint8_t* raw_data_ = nullptr;
    size_t raw_size_ = 0;

    MatrixView embed_;
    const float* smear_tanh_ = nullptr;
    MatrixView engram_table_;
    MatrixView engram_mem_proj_;
    const float* engram_gate_norm_ = nullptr;
    MatrixView engram_gate_proj_;
    const float* engram_gate_bias_ = nullptr;
    std::vector<LayerWeights> layers_;
    const float* final_res_qw_ = nullptr;
    const float* final_norm_ = nullptr;

    std::vector<float> rope_cos_;
    std::vector<float> rope_sin_;

    struct Scratch {
        std::vector<float> h[2];
        std::vector<float> tmp[2];
        std::vector<float> x[2];
        std::vector<float> qkv[2];
        std::vector<float> v0[2];
        std::vector<float> attn_out[2];
        std::vector<float> gate_up[2];
        std::vector<float> ffn_hid[2];
        std::vector<float> delta[2];
        std::vector<float> eng_mem[2];
        std::vector<float> eng_gate[2];
        std::vector<float> eng_row[2];
        std::vector<float> attn_scores;
        std::vector<std::vector<float>> blocks[2];
        std::vector<float> partial[2];
        std::vector<int8_t> qx[2];
        std::vector<float> qx_scales[2];
        std::vector<int32_t> qx_sums[2];
    };
    Scratch scratch_;
    ThreadPool* pool_ = nullptr;
};

}
