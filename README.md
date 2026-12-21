# Meiiie-WASM

Pure C++17 AVX2 and WebAssembly SIMD128 inference engine for **Meiiie 1B v4**, a pure from-scratch Vietnamese language model (`1.06B` parameters, `25B` Vietnamese tokens) running 100% locally in the browser with zero server inference cost.

**Live demo (runs directly on your CPU):** https://meiiie.holilihu.online/#meiiie-tanvan  
**Weights & WASM runtime (Hugging Face):** https://huggingface.co/hacamy123456/Meiiie-1B-v4-WASM

## Why a Custom Engine?

Standard GGUF / `llama.cpp` / `wllama` builds do not support the custom architectural blocks used in Meiiie 1B v4 (`Canon-4` depthwise causal token mixing, `BlockAttnRes` depth-wise attention residuals, `Engram` hashed bigram conditional memory, `SmearGate`, `ValueResidual`, `QK-Norm`, and logit softcapping).

`meiiie-wasm` implements the exact `MeiiieV2` forward pass from scratch in ~1,000 lines of dependency-free C++17:

- **96.8 KB WebAssembly binary (`meiiie.wasm`)** compiled with `wasm32-wasi -O3 -msimd128` (`2 MB` initial memory + exact 64 KB page slab allocation for zero power-of-two allocator bloat)
- **1,064.8 MB lossless-grade Q8_0 weights (`meiiie_1b_v4_q8.mbin`)**: `Q8_0` (`group_size=32`) across all 20 transformer layers + tied `embed`/`lm_head` and `Engram`, preserving `cos = 0.999987` and `KL = 0.0014` vs PyTorch FP32 (cutting probability distortion by `78x` to `483x` compared to `Q4_0` so Vietnamese literary tone stays intact)
- **Weight-Shared Batch-2 PoE-SoulBridge (`forward_token_pair`)**: runs both the literary prose branch (`<|tanvan|>`) and conversational branch (`<|hoithoai|>`) in a single weight-matrix read per layer for Product-of-Experts decoding (`0.45 logP(<|tanvan|>) + 0.55 logP(BaseChat)`)
- **Resumable 2-phase 67-chunk browser loader**: downloads `16 MB` HTTP 206 `Range` slices into the browser Cache API first (`~20 MB` peak RAM during download), then hydrates directly into WASM memory with pause/resume, `MEIIIE01` magic validation, and instant cached reload

## Measured Benchmarks & Fidelity

| Runtime / Quant | Weight Size | WASM RAM (2-branch PoE) | Logit Cosine vs FP32 | KL Divergence vs FP32 |
| --- | ---: | ---: | ---: | ---: |
| PyTorch FP32 / BF16 (8 threads) | 2,117.1 MB | N/A | 1.000000 | 0.0000 |
| **Q8_0 WASM SIMD128 (default)** | **1,064.8 MB** | **1,136 MB (`kv=512`) / 1,264 MB (`kv=1536`)** | **0.999987** | **0.0014 to 0.0078** |
| Q4_0 WASM SIMD128 (compact fallback) | 634.8 MB | 706 MB (`kv=512`) | 0.998263 | 0.1060 to 0.6087 |

- **FP32 C++ vs PyTorch `forward_step`** (all 6 custom blocks + asymmetric Batch-2 PoE): `max_abs_err = 0.000000`, `cosine = 1.000000`
- **Q8_0 WASM SIMD128 (1 thread, `wasmtime` i7-11800H)**: `2.40 tok/s` Batch-2 PoE (`1,136.4 MB` total linear memory at `kv=512`)

## Repository Layout

```text
cpp/
  meiiie_core.hpp       Core model config, quantized block views, KV-cache state
  meiiie_core.cpp       AVX2 maddubs + WASM SIMD128 + scalar kernels & ThreadPool
  meiiie_capi.cpp       Flat C ABI shared by Windows DLL and exact-page WASM exports
  export_mbin.py        PyTorch checkpoint to MEIIIE01 (fp32 / q8 / q4) exporter
  native_bridge.py      Python ctypes wrapper for native AVX2 acceleration
  build_native.ps1      Build meiiie_engine.dll with Visual Studio cl.exe (AVX2)
  build_wasm.ps1        Build meiiie.wasm (96.8 KB) with Zig C++ (wasm32-wasi)
web/
  index.html            Full Neko Aurora browser UI locked to Meiiie · Hồn Tản Văn (PoE Q8)
  meiiie-bridge.js      Local Aurora API/SSE bridge + download lifecycle banner & modal
  worker.js             WebWorker with 2-phase 67-chunk Range 206 loader & full PoE sampler
  tokenizer.js          Pure JS NFC + GPT-2 ByteLevel BPE matching vn-bpe-32768-v2
  meiiie.wasm           Prebuilt 96.8 KB WebAssembly SIMD128 runtime
  cf_worker.js          Read-only Cloudflare Worker serving static assets + R2 Range 206
HF_MODEL_CARD.md        Hugging Face Model Card for Meiiie 1B v4 Q8 WASM
```

## Build From Source

### Native Windows DLL (MSVC x64 AVX2)

```powershell
.\cpp\build_native.ps1
```

### WebAssembly SIMD128 (`meiiie.wasm`)

```powershell
.\cpp\build_wasm.ps1
```

### Export Quantized Weights (`.mbin`)

```bash
python cpp/export_mbin.py --checkpoint path/to/meiiie_1b_v4_best_base.pt --output meiiie_1b_v4_q8.mbin --quant q8
```

## Deploy Static App on Cloudflare Workers + R2 ($0/month Free Tier)

1. Upload `web/*` under prefix `wasm_aurora/` and `meiiie.wasm`, `tokenizer.json`, `meiiie_1b_v4_q8.mbin` under prefix `wasm/` in an R2 bucket.
2. Deploy `web/cf_worker.js` with an R2 binding named `WEIGHTS` pointing to that bucket.
3. Attach your custom domain or enable `workers.dev`. All inference runs on visitor browsers with zero server compute cost.

## Honest Limitations

- **Browser memory footprint:** Running the lossless-grade `1.06B` `Q8_0` model in WASM32 uses `~1.14 GB` (`kv=512`) to `~1.26 GB` (`kv=1536`) linear memory. Desktop browsers (Chrome, Edge, Firefox, Safari) and Android devices (`>= 8 GB` RAM) handle this smoothly; iOS Safari tabs with strict ~1 GB per-tab memory limits may reload the tab (optional compact fallback: append `?weights=/meiiie_1b_v4_q4.mbin`).
- **Base-model behavior on long essays:** `Meiiie 1B v4` runs directly on the clean `25B`-token pretrained checkpoint (prior to heavy SFT) to preserve natural literary voice. It is designed for expressive Vietnamese prose and conversation rather than factual encyclopedia lookup.

## License

Apache 2.0. See [LICENSE](LICENSE).
