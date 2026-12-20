from __future__ import annotations

import argparse
from pathlib import Path
import struct
import time

import numpy as np
import torch

MAGIC = b"MEIIIE01"
QUANT_FP32 = 0
QUANT_Q8 = 1
QUANT_Q4 = 2
GROUP_SIZE = 32


def _quantize_q8_blocks(arr: np.ndarray, group_size: int = GROUP_SIZE) -> bytes:
    x = np.ascontiguousarray(arr, dtype=np.float32)
    rows, cols = x.shape
    if cols % group_size != 0:
        raise ValueError(f"cols={cols} must be divisible by group_size={group_size}")
    n_groups = cols // group_size
    g = x.reshape(rows * n_groups, group_size)
    max_abs = np.max(np.abs(g), axis=1)
    scales = np.where(max_abs > 0.0, max_abs / 127.0, 1.0).astype(np.float32)
    inv_scales = np.where(max_abs > 0.0, 127.0 / max_abs, 0.0).astype(np.float32)
    q = np.clip(np.rint(g * inv_scales[:, None]), -127, 127).astype(np.int8)
    scale_bytes = scales.view(np.uint8).reshape(rows * n_groups, 4)
    q_bytes = q.view(np.uint8).reshape(rows * n_groups, group_size)
    return np.concatenate([scale_bytes, q_bytes], axis=1).tobytes()


def _quantize_q4_blocks(arr: np.ndarray, group_size: int = GROUP_SIZE) -> bytes:
    x = np.ascontiguousarray(arr, dtype=np.float32)
    rows, cols = x.shape
    if cols % group_size != 0 or group_size % 2 != 0:
        raise ValueError(f"cols={cols} must be divisible by even group_size={group_size}")
    half = group_size // 2
    n_groups = cols // group_size
    g = x.reshape(rows * n_groups, group_size)
    max_abs = np.max(np.abs(g), axis=1)
    scales = np.where(max_abs > 0.0, max_abs / 7.0, 1.0).astype(np.float32)
    inv_scales = np.where(max_abs > 0.0, 7.0 / max_abs, 0.0).astype(np.float32)
    q = np.clip(np.rint(g * inv_scales[:, None]), -8, 7).astype(np.int16) + 8
    lo = q[:, :half].astype(np.uint8)
    hi = q[:, half:].astype(np.uint8)
    packed = (lo | (hi << 4)).astype(np.uint8)
    scale_bytes = scales.view(np.uint8).reshape(rows * n_groups, 4)
    return np.concatenate([scale_bytes, packed], axis=1).tobytes()


def _pack_matrix(tensor: torch.Tensor, qmode: int) -> bytes:
    arr = tensor.detach().float().cpu().numpy()
    if qmode == QUANT_FP32:
        return np.ascontiguousarray(arr, dtype=np.float32).tobytes()
    if qmode == QUANT_Q8:
        return _quantize_q8_blocks(arr, GROUP_SIZE)
    if qmode == QUANT_Q4:
        return _quantize_q4_blocks(arr, GROUP_SIZE)
    raise ValueError(f"Unsupported quant mode: {qmode}")


def _pack_f32(tensor: torch.Tensor) -> bytes:
    return np.ascontiguousarray(tensor.detach().float().cpu().numpy(), dtype=np.float32).tobytes()


def _pack_attnres_qw(sd: dict[str, torch.Tensor], prefix: str) -> bytes:
    q = sd[f"{prefix}.query"].detach().float().cpu()
    nw = sd[f"{prefix}.norm.weight"].detach().float().cpu()
    return _pack_f32(q * nw)


def _extract_state_dict(ckpt: dict) -> dict[str, torch.Tensor]:
    if "model" in ckpt and isinstance(ckpt["model"], dict):
        return ckpt["model"]
    if "state" in ckpt and isinstance(ckpt["state"], dict):
        return ckpt["state"]
    if "state_dict" in ckpt and isinstance(ckpt["state_dict"], dict):
        return ckpt["state_dict"]
    raise KeyError(f"Checkpoint missing model state dict: keys={list(ckpt.keys())}")


def _resolve_qkv(sd: dict[str, torch.Tensor], idx: int) -> torch.Tensor:
    fused_key = f"layers.{idx}.attn.qkv_proj.weight"
    if fused_key in sd:
        return sd[fused_key]
    q = sd[f"layers.{idx}.attn.q_proj.weight"]
    k = sd[f"layers.{idx}.attn.k_proj.weight"]
    v = sd[f"layers.{idx}.attn.v_proj.weight"]
    return torch.cat([q, k, v], dim=0)


def _resolve_gate_up(sd: dict[str, torch.Tensor], idx: int) -> torch.Tensor:
    fused_key = f"layers.{idx}.mlp.gate_up_proj.weight"
    if fused_key in sd:
        return sd[fused_key]
    g = sd[f"layers.{idx}.mlp.gate_proj.weight"]
    u = sd[f"layers.{idx}.mlp.up_proj.weight"]
    return torch.cat([g, u], dim=0)


def export_meiiie_mbin(
    checkpoint_path: Path,
    output_path: Path,
    *,
    quant: str = "q4",
) -> dict[str, int | float | str]:
    t0 = time.perf_counter()
    quant_map = {"fp32": QUANT_FP32, "q8": QUANT_Q8, "q4": QUANT_Q4}
    if quant not in quant_map:
        raise ValueError(f"Unknown quant={quant}; expected one of {sorted(quant_map)}")
    qmode = quant_map[quant]

    ckpt = torch.load(checkpoint_path, map_location="cpu", weights_only=False)
    cfg = ckpt["config"]
    sd = _extract_state_dict(ckpt)

    vocab_size = int(cfg["vocab_size"])
    d_model = int(cfg["d_model"])
    n_layers = int(cfg["n_layers"])
    n_heads = int(cfg["n_heads"])
    n_kv_heads = int(cfg["n_kv_heads"])
    ffn_hidden = int(cfg["ffn_hidden"])
    max_seq_len = int(cfg["max_seq_len"])
    attnres_block_size = int(cfg.get("attnres_block_size", 4)) if cfg.get("use_attnres", True) else 0
    canon_k = int(cfg.get("canon_kernel_size", 4)) if cfg.get("use_canon", True) else 0
    engram_buckets = int(cfg.get("engram_buckets", 0)) if cfg.get("use_engram", False) else 0
    engram_dim = int(cfg.get("engram_dim", 0)) if cfg.get("use_engram", False) else 0
    use_smear = 1 if cfg.get("use_smear_gate", False) else 0
    use_val_res = 1 if cfg.get("use_value_residual", False) else 0
    use_qk_norm = 1 if cfg.get("use_qk_norm", False) else 0
    rms_eps = float(cfg.get("rms_norm_eps", 1e-6))
    rope_theta = float(cfg.get("rope_theta", 10000.0))
    logit_softcap = float(cfg.get("logit_softcap", 0.0) or 0.0)

    if cfg.get("mlp_type", "swiglu") != "swiglu":
        raise ValueError("Exporter requires swiglu MLP")
    if int(cfg.get("num_loops", 1)) != 1:
        raise ValueError("Exporter requires num_loops == 1")
    if not cfg.get("tie_embeddings", True):
        raise ValueError("Exporter requires tie_embeddings == True")
    if "lm_head.weight" in sd:
        diff = (sd["embed.weight"].float() - sd["lm_head.weight"].float()).abs().max().item()
        if diff > 1e-5:
            raise ValueError(f"lm_head.weight differs from embed.weight by {diff}")

    embed_qmode = QUANT_FP32 if qmode == QUANT_FP32 else QUANT_Q8
    layer_qmode = qmode

    header = struct.pack(
        "<8s16I3f",
        MAGIC,
        1,
        qmode,
        vocab_size,
        d_model,
        n_layers,
        n_heads,
        n_kv_heads,
        ffn_hidden,
        max_seq_len,
        attnres_block_size,
        canon_k,
        engram_buckets,
        engram_dim,
        use_smear,
        use_val_res,
        use_qk_norm,
        rms_eps,
        rope_theta,
        logit_softcap,
    )
    if len(header) != 84:
        raise RuntimeError(f"Unexpected header size {len(header)}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    with output_path.open("wb") as f:
        f.write(header)
        f.write(_pack_matrix(sd["embed.weight"], embed_qmode))

        if use_smear:
            smear_tanh = torch.tanh(sd["smear.gate"].detach().float().cpu())
            f.write(_pack_f32(smear_tanh))

        if engram_buckets > 0 and engram_dim > 0:
            f.write(_pack_matrix(sd["engram.table.weight"], embed_qmode))
            f.write(_pack_matrix(sd["engram.mem_proj.weight"], embed_qmode))
            f.write(_pack_f32(sd["engram.gate_norm.weight"]))
            f.write(_pack_matrix(sd["engram.gate_proj.weight"], embed_qmode))
            f.write(_pack_f32(sd["engram.gate_proj.bias"]))

        for idx in range(n_layers):
            if attnres_block_size > 0 and idx > 0:
                f.write(_pack_attnres_qw(sd, f"layers.{idx}.attn_res"))
            f.write(_pack_f32(sd[f"layers.{idx}.attn_norm.weight"]))
            if canon_k > 0:
                f.write(_pack_f32(sd[f"layers.{idx}.canon_attn.weight"]))
                f.write(_pack_f32(sd[f"layers.{idx}.canon_attn.bias"]))
            f.write(_pack_matrix(_resolve_qkv(sd, idx), layer_qmode))
            if use_qk_norm:
                f.write(_pack_f32(sd[f"layers.{idx}.attn.q_norm.weight"]))
                f.write(_pack_f32(sd[f"layers.{idx}.attn.k_norm.weight"]))
            if use_val_res and idx > 0:
                lam = torch.sigmoid(sd[f"layers.{idx}.attn.val_res_lambda"].detach().float().cpu()).reshape(1)
                f.write(_pack_f32(lam))
            f.write(_pack_matrix(sd[f"layers.{idx}.attn.o_proj.weight"], layer_qmode))

            if attnres_block_size > 0:
                f.write(_pack_attnres_qw(sd, f"layers.{idx}.mlp_res"))
            f.write(_pack_f32(sd[f"layers.{idx}.mlp_norm.weight"]))
            if canon_k > 0:
                f.write(_pack_f32(sd[f"layers.{idx}.canon_mlp.weight"]))
                f.write(_pack_f32(sd[f"layers.{idx}.canon_mlp.bias"]))
            f.write(_pack_matrix(_resolve_gate_up(sd, idx), layer_qmode))
            f.write(_pack_matrix(sd[f"layers.{idx}.mlp.down_proj.weight"], layer_qmode))

        if attnres_block_size > 0:
            f.write(_pack_attnres_qw(sd, "final_res"))
        f.write(_pack_f32(sd["final_norm.weight"]))

    size_bytes = output_path.stat().st_size
    dt = time.perf_counter() - t0
    return {
        "output": str(output_path),
        "quant": quant,
        "size_mb": round(size_bytes / (1024 * 1024), 2),
        "elapsed_s": round(dt, 2),
        "vocab_size": vocab_size,
        "d_model": d_model,
        "n_layers": n_layers,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--quant", choices=("fp32", "q8", "q4"), default="q4")
    args = parser.parse_args()
    info = export_meiiie_mbin(args.checkpoint, args.output, quant=args.quant)
    print(
        f"Exported {info['output']} ({info['quant']}): {info['size_mb']} MB in {info['elapsed_s']}s "
        f"[V={info['vocab_size']}, D={info['d_model']}, L={info['n_layers']}]"
    )


if __name__ == "__main__":
    main()
