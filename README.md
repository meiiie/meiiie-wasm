# Meiiie-WASM

Pure C++17 AVX2 and WebAssembly SIMD128 inference engine for **Meiiie 1B v4**, a pure from-scratch Vietnamese language model (`1.06B` parameters, `25B` Vietnamese tokens) running 100% locally in the browser with zero server inference cost.

**Live demo (runs directly on your CPU):** https://meiiie.holilihu.online  
**Quantized weights (Hugging Face):** https://huggingface.co/hacamy123456/Meiiie-1B-v4-WASM

## Why a Custom Engine?

Standard GGUF / `llama.cpp` / `wllama` builds do not support the custom architectural blocks used in Meiiie 1B v4 (`Canon-4` depthwise causal token mixing, `BlockAttnRes` depth-wise attention residuals, `Engram` hashed bigram conditional memory, `SmearGate`, `ValueResidual`, `QK-Norm`, and logit softcapping).

`meiiie-wasm` implements the exact `MeiiieV2` forward pass from scratch in ~1,000 lines of dependency-free C++17:

- **96.6 KB WebAssembly binary (`meiiie.wasm`)** compiled with `wasm32-wasi -O3 -msimd128`
- **634.8 MB quantized weights (`meiiie_1b_v4_q4.mbin`)**: `Q4_0` (`group_size=32`) for all 20 transformer layers + `Q8_0` for tied `embed`/`lm_head` and `Engram`, reducing checkpoint size by `3.33x` vs `2.12 GB` BF16
- **Weight-Shared Batch-2 PoE-SoulBridge (`forward_token_pair`)**: runs both the literary prose branch (`<|tanvan|>`) and conversational branch (`<|hoithoai|>`) in a single weight-matrix read per layer, cutting DRAM bandwidth in half for Product-of-Experts decoding (`0.45 logP(<|tanvan|>) + 0.55 logP(BaseChat)`)
- **Resumable 40-chunk browser loader**: downloads `16 MB` HTTP 206 `Range` slices into the browser Cache API with pause/resume, exponential backoff retry, `MEIIIE01` magic validation, and zero double-RAM spike during caching

## Measured Benchmarks (Intel Core i7-11800H CPU, 0 GPU)

| Runtime | Weight Size / Load | Single Base (1x) | Batch-2 PoE (`Hồn Tản Văn`) |
| --- | ---: | ---: | ---: |
| PyTorch BF16 (8 threads) | 2,117 MB / ~12 s | ~4.0 tok/s | 2.0 tok/s |
| **WASM SIMD128 (1 thread, browser engine)** | **634.8 MB / 0.79 s** | **6.14 tok/s** | **3.64 tok/s** |
| **Native C++17 AVX2 (4 to 12 threads)** | **634.8 MB / 0.68 s** | **21.51 tok/s** | **15.15 tok/s** |

### Numerical Parity Verification

- **FP32 C++ vs PyTorch `forward_step`** (all 6 custom blocks + asymmetric Batch-2 PoE): `max_abs_err = 0.000000`, `cosine = 1.000000`
- **WASM SIMD128 vs Native AVX2 on 1B Q4**: `cosine = 0.999978`, `top-1 match = True`

## Repository Layout

```text
cpp/
  meiiie_core.hpp       Core model config, quantized block views, KV-cache state
  meiiie_core.cpp       AVX2 maddubs + WASM SIMD128 + scalar kernels & ThreadPool
  meiiie_capi.cpp       Flat C ABI shared by Windows DLL and WebAssembly exports
  export_mbin.py        PyTorch checkpoint to MEIIIE01 (fp32 / q8 / q4) exporter
  native_bridge.py      Python ctypes wrapper for native AVX2 acceleration
  build_native.ps1      Build meiiie_engine.dll with Visual Studio cl.exe (AVX2)
  build_wasm.ps1        Build meiiie.wasm (96.6 KB) with Zig C++ (wasm32-wasi)
web/
  index.html            Pure-white Aurora browser UI (PoE + Base 25B only)
  app.css               Self-hosted Be Vietnam Pro typography & responsive layout
  app.js                State machine, download lifecycle controller, local history
  worker.js             WebWorker with 40-chunk Range 206 resumable loader & PoE sampler
  tokenizer.js          Pure JS NFC + GPT-2 ByteLevel BPE matching vn-bpe-32768-v2
  meiiie.wasm           Prebuilt 96.6 KB WebAssembly SIMD128 runtime
  cf_worker.js          Read-only Cloudflare Worker serving static assets + R2 Range 206
HF_MODEL_CARD.md        Hugging Face Model Card for Meiiie 1B v4 Q4 WASM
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
python cpp/export_mbin.py --checkpoint path/to/meiiie_1b_v4_best_base.pt --output meiiie_1b_v4_q4.mbin --quant q4
```

## Deploy Static App on Cloudflare Workers + R2 ($0/month Free Tier)

1. Upload `web/*`, `tokenizer.json`, and `meiiie_1b_v4_q4.mbin` under prefix `wasm/` in an R2 bucket.
2. Deploy `web/cf_worker.js` with an R2 binding named `WEIGHTS` pointing to that bucket.
3. Attach your custom domain or enable `workers.dev`. All inference runs on visitor browsers with zero server compute cost.

## Honest Limitations

- **Browser memory footprint:** Running a `1.06B` Q4 model in WASM32 uses `~1.0 to 1.1 GB` linear memory. Desktop browsers (Chrome, Edge, Firefox, Safari) and high-RAM Android devices (`>= 8 GB` RAM) handle this smoothly; older iOS Safari devices with strict per-tab RAM limits may reload the tab.
- **Base-model behavior on long essays:** `Meiiie 1B v4` runs directly on the clean `25B`-token pretrained checkpoint (prior to heavy SFT) to preserve natural literary voice. On very long generations (`> 250 tokens`), a `1B` base model can repeat narrative motifs or invent poetic details rather than acting as a strict encyclopedia.

## License

Apache 2.0. See [LICENSE](LICENSE).
