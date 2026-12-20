---
language:
  - vi
license: apache-2.0
pipeline_tag: text-generation
tags:
  - vietnamese
  - from-scratch
  - 1b-llm
  - wasm
  - webassembly
  - quantized-q4
  - engram
  - block-attnres
  - neko-core
  - meiiie
---

<div align="center">
  <img src="assets/icon-192.png" alt="Meiiie 1B v4 · Neko Core Logo" width="96" />
  <h1>Meiiie 1B v4 · Pure C++ AVX2 &amp; WebAssembly SIMD128 (Q4_0)</h1>
  <p><b>A 1.06B-Parameter From-Scratch Vietnamese Language Model Running 100% in the Browser</b><br/>by <b>Neko Core</b></p>

  <p>
    <a href="https://meiiie.holilihu.online"><img src="https://img.shields.io/badge/Live%20Browser%20Demo-meiiie.holilihu.online-111113?logo=cloudflare" alt="Live Demo"/></a>
    <a href="https://github.com/meiiie/meiiie-wasm"><img src="https://img.shields.io/badge/GitHub-meiiie%2Fmeiiie--wasm-181717?logo=github" alt="GitHub"/></a>
    <a href="https://www.apache.org/licenses/LICENSE-2.0"><img src="https://img.shields.io/badge/License-Apache%202.0-2d6a4f" alt="Apache 2.0"/></a>
    <img src="https://img.shields.io/badge/Format-MEIIIE01%20Q4__0%20(634.8%20MB)-96590a" alt="634.8 MB Q4"/>
    <img src="https://img.shields.io/badge/WASM%20Engine-96.6%20KB%20SIMD128-1fa7a0" alt="96.6 KB WASM"/>
  </p>
</div>

## Overview

This release packages the clean **25B-token base checkpoint of Meiiie 1B v4** (`1,058.2M` total parameters, `991.1M` unique tied parameters, trained from random initialization exclusively on Vietnamese data) into a compact **634.8 MB quantized binary (`meiiie_1b_v4_q4.mbin`)** paired with a **96.6 KB WebAssembly SIMD128 runtime (`meiiie.wasm`)**.

Try it directly in your browser (zero server inference, 100% local on-device compute): **https://meiiie.holilihu.online**

Source code and build instructions: **https://github.com/meiiie/meiiie-wasm**

## Two Built-in Conversational Modes (Same Weights, 0s Switch)

1. **`Meiiie · Hồn Tản Văn (PoE)`**: Weight-Shared Product-of-Experts decoding (`0.45 logP(<|tanvan|>) + 0.55 logP(BaseChat)`) on the clean pretrained base checkpoint. Preserves warm, natural Vietnamese literary prose inside everyday conversation without robotic assistant phrasing.
2. **`Meiiie 1B · Bản Gốc 25B (1x)`**: Single-branch decoding on the exact same in-memory weights for ~1.7x higher speed and tighter factual focus.

## Architecture & Quantization Format (`MEIIIE01`)

| Property | Value |
| --- | --- |
| Parameters | `1,058.2M` total (`991.1M` unique with tied `embed`/`lm_head`) |
| Dimensions | `d_model = 2048`, `n_layers = 20`, `n_heads = 16`, `n_kv_heads = 4`, `ffn_hidden = 5632` |
| Context length | `max_seq_len = 2048` (`rope_theta = 100000.0`) |
| Custom blocks | `Canon-4`, `BlockAttnRes` (`block_size = 4`), `Engram-65k` (`dim = 256`), `SmearGate`, `ValueResidual`, `QK-Norm`, `logit_softcap = 30.0` |
| Quantization | `Q4_0` (`group_size = 32`) on 20 transformer layers; `Q8_0` on tied `embed`/`lm_head` and `Engram`; `FP32` on norms/biases/gates; `BF16` KV-cache |
| Binary size | `665,637,024` bytes (`634.8 MB`, `3.33x` smaller than `2,117.1 MB` BF16) |
| Tokenizer | `vn-bpe-32768-v2` (`32,768` vocab, NFC + GPT-2 ByteLevel BPE) |

## Measured Speed & Fidelity (Intel Core i7-11800H CPU, 0 GPU)

| Engine | Weight Size | Load Time | Base 1x | PoE Batch-2 | Parity vs Reference |
| --- | ---: | ---: | ---: | ---: | --- |
| PyTorch BF16 (8 threads) | 2,117.1 MB | ~12 s | ~4.0 tok/s | 2.0 tok/s | Reference |
| **WASM SIMD128 (1 thread)** | **634.8 MB** | **0.79 s** | **6.14 tok/s** | **3.64 tok/s** | `cos = 0.999978` vs Native AVX2 |
| **Native C++17 AVX2 (4-12 threads)** | **634.8 MB** | **0.68 s** | **21.51 tok/s** | **15.15 tok/s** | FP32 mode `max_err = 0.000000` |

## Files

- `meiiie_1b_v4_q4.mbin` (`634.8 MB`): Quantized weights in `MEIIIE01` format.
- `tokenizer.json` (`2.29 MB`): Exact `vn-bpe-32768-v2` ByteLevel BPE tokenizer.
- `meiiie.wasm` (`96.6 KB`): Compiled `wasm32-wasi -O3 -msimd128` inference runtime.

## Limitations & Intended Use

- **Memory requirement in browser:** Allocates `~1.0 to 1.1 GB` of WASM linear memory. Recommended for desktop browsers (Chrome 91+, Edge 91+, Firefox 89+, Safari 16.4+) and Android devices with `>= 8 GB` RAM; iOS Safari tabs with low per-tab memory caps may reload.
- **Not a factual knowledge base:** Because this checkpoint is the clean `25B`-token base model without retrieval grounding, it can fabricate dates, names, or literary citations. It is intended for creative Vietnamese prose, expressive conversation, and edge/browser inference research.
- **Long-form drift:** Beyond ~`250 to 300` generated tokens, a `1B` base model may repeat narrative motifs.

## Citation & License

Released under the **Apache 2.0** license by **Neko Core**.
