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
  - quantized-q8
  - quantized-q4
  - engram
  - block-attnres
  - neko-core
  - meiiie
---

<div align="center">
  <img src="assets/icon-192.png" alt="Meiiie 1B v4 · Neko Core Logo" width="96" />
  <h1>Meiiie 1B v4 · Pure C++ AVX2 &amp; WebAssembly SIMD128 (Q8_0)</h1>
  <p><b>A 1.06B-Parameter From-Scratch Vietnamese Language Model Running 100% in the Browser</b><br/>by <b>Neko Core</b></p>

  <p>
    <a href="https://meiiie.holilihu.online/#meiiie-tanvan"><img src="https://img.shields.io/badge/Live%20Browser%20Demo-meiiie.holilihu.online-111113?logo=cloudflare" alt="Live Demo"/></a>
    <a href="https://github.com/meiiie/meiiie-wasm"><img src="https://img.shields.io/badge/GitHub-meiiie%2Fmeiiie--wasm-181717?logo=github" alt="GitHub"/></a>
    <a href="https://www.apache.org/licenses/LICENSE-2.0"><img src="https://img.shields.io/badge/License-Apache%202.0-2d6a4f" alt="Apache 2.0"/></a>
    <img src="https://img.shields.io/badge/Format-MEIIIE01%20Q8__0%20(1.06%20GB)-96590a" alt="1.06 GB Q8"/>
    <img src="https://img.shields.io/badge/WASM%20Engine-96.8%20KB%20SIMD128-1fa7a0" alt="96.8 KB WASM"/>
  </p>
</div>

## Overview

This release packages the clean **25B-token base checkpoint of Meiiie 1B v4** (`1,058.2M` total parameters, `991.1M` unique tied parameters, trained from random initialization exclusively on Vietnamese data) into a lossless-grade **1,064.8 MB Q8_0 binary (`meiiie_1b_v4_q8.mbin`)** paired with a **96.8 KB WebAssembly SIMD128 runtime (`meiiie.wasm`)**.

Try it directly in your browser (zero server inference, 100% local on-device compute): **https://meiiie.holilihu.online/#meiiie-tanvan**

Source code and build instructions: **https://github.com/meiiie/meiiie-wasm**

## Why Q8_0 Instead of Q4_0 for Literary Vietnamese?

Direct logit audits against the PyTorch FP32 reference on `meiiie_1b_v4_best_base.pt` showed that symmetric `Q4_0` (`634.8 MB`) introduces `KL = 0.106` to `0.609` nats of probability distortion, flattening expressive Vietnamese prose into generic phrasing. Upgrading to `Q8_0` (`1,064.8 MB`) cuts KL divergence by `78x` to `483x` (`KL = 0.0014` to `0.0078`, `cosine = 0.999987`), reproducing the exact FP32 literary voice word for word in WebAssembly.

## Locked Conversational Mode: `Meiiie · Hồn Tản Văn (PoE)`

Weight-Shared Product-of-Experts decoding (`0.45 logP(<|tanvan|>) + 0.55 logP(BaseChat)`) on the clean pretrained base checkpoint, paired with cross-turn anti-repeat penalties (`prev_assistant_ids`), 7-gram loop blocking, and punctuation-spam guards.

## Architecture & Quantization Format (`MEIIIE01`)

| Property | Value |
| --- | --- |
| Parameters | `1,058.2M` total (`991.1M` unique with tied `embed`/`lm_head`) |
| Dimensions | `d_model = 2048`, `n_layers = 20`, `n_heads = 16`, `n_kv_heads = 4`, `ffn_hidden = 5632` |
| Context length | `max_seq_len = 2048` (`rope_theta = 100000.0`) |
| Custom blocks | `Canon-4`, `BlockAttnRes` (`block_size = 4`), `Engram-65k` (`dim = 256`), `SmearGate`, `ValueResidual`, `QK-Norm`, `logit_softcap = 30.0` |
| Default Quantization | `Q8_0` (`group_size = 32`) on all 20 transformer layers, tied `embed`/`lm_head`, and `Engram`; `FP32` on norms/biases/gates; `BF16` KV-cache |
| Binary size (`Q8_0`) | `1,116,524,704` bytes (`1,064.8 MB`, `2.0x` smaller than `2,117.1 MB` BF16) |
| Compact fallback (`Q4_0`) | `665,637,024` bytes (`634.8 MB`, retained for low-RAM devices) |
| Tokenizer | `vn-bpe-32768-v2` (`32,768` vocab, NFC + GPT-2 ByteLevel BPE) |

## Measured Fidelity & Footprint

| Build | File Size | WASM RAM (`kv=512` / `1536`) | Cosine vs FP32 | KL vs FP32 |
| --- | ---: | ---: | ---: | ---: |
| **Q8_0 (default)** | **1,064.8 MB** | **1,136.4 MB / 1,264.4 MB** | **0.999987** | **0.0014 to 0.0078** |
| Q4_0 (compact) | 634.8 MB | 706.4 MB / 835 MB | 0.998263 | 0.1060 to 0.6087 |

## Files

- `meiiie_1b_v4_q8.mbin` (`1,064.8 MB`): Default lossless-grade Q8_0 weights in `MEIIIE01` format.
- `meiiie_1b_v4_q4.mbin` (`634.8 MB`): Optional compact Q4_0 weights for constrained devices.
- `tokenizer.json` (`2.29 MB`): Exact `vn-bpe-32768-v2` ByteLevel BPE tokenizer.
- `meiiie.wasm` (`96.8 KB`): Compiled `wasm32-wasi -O3 -msimd128` inference runtime (`2 MB` initial memory, exact-page weight slab).

## Limitations & Intended Use

- **Memory requirement in browser:** `Q8_0` allocates `~1.14 GB` (`kv=512`) to `~1.26 GB` (`kv=1536`) of WASM linear memory. Recommended for desktop browsers (Chrome 91+, Edge 91+, Firefox 89+, Safari 16.4+) and Android devices with `>= 8 GB` RAM; iOS Safari tabs with ~1 GB per-tab caps may reload.
- **Not a factual knowledge base:** Because this checkpoint is the clean `25B`-token base model without retrieval grounding, it is intended for expressive Vietnamese prose, literary conversation, and edge/browser inference research.

## Citation & License

Released under the **Apache 2.0** license by **Neko Core**.
