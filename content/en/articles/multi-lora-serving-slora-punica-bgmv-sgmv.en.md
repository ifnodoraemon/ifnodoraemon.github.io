---
title: "Multi-LoRA Serving: 500 Tenants on One GPU Without 32TB of VRAM"
slug: multi-lora-serving-slora-punica-bgmv-sgmv
date: 2026-12-29
tag: Multi-Tenant Serving
tagClass: tag-cyan
category: Inference Systems
series: llm-inference
seriesOrder: 19
description: "Merging 500 customer LoRAs onto a 32B model costs 32TB of VRAM. Each adapter is really under 300MB. How S-LoRA unified paging, Punica BGMV/SGMV kernels, and sticky routing make multi-tenancy cheap."
updated: 2026-12-29
---

## Do 500 Tenants Really Need 32TB of VRAM?

Suppose 500 enterprise customers each fine-tune a private LoRA on top of a `32B` BF16 model (`~64 GB` weights).

Merge and deploy one full replica per customer and you need $500 \times 64\text{ GB} = 32\text{ TB}$ of HBM—instant bankruptcy.

LoRA was practically built for carpooling: **keep one shared `64 GB` backbone $W_0$ pinned in VRAM, and bolt on each request's tiny $A_i, B_i$ bypass on the fly:**

$$y = x W_0 + \frac{\alpha}{r} (x A_i) B_i$$

```mermaid
flowchart TB
    subgraph REQ["Mixed Batch (One Forward Step)"]
        R1["Req 1 (Tenant A LoRA)"]
        R2["Req 2 (Tenant B LoRA)"]
        R3["Req 3 (Tenant A LoRA)"]
        R4["Req 4 (Base Only)"]
    end
    subgraph BASE["Shared Backbone"]
        W0["x @ W_0 (Computed Once for All)"]
    end
    subgraph LORA["Punica / S-LoRA Bypass"]
        SEG["Index by Adapter ID"]
        SGMV["SGMV (Prefill: Group Same Adapter)"]
        BGMV["BGMV (Decode: Single Gather Launch)"]
    end
    REQ --> W0
    REQ --> SEG
    SEG --> SGMV
    SEG --> BGMV
    W0 --> SUM["Add Together: y = y_base + scale * y_lora"]
    SGMV --> SUM
    BGMV --> SUM
```

---

## 1. Memory Math: How Small Is One Rank-16 Adapter?

On a typical `32B` GQA model (64 layers, `d = 5120`), simplifying a single projection to $d_{\text{in}} \approx d_{\text{out}} = 5120$ at `r = 16` in BF16 (`2 Bytes`) gives $16 \times 10240 = 163{,}840$ params (`~320 KB`). Across 7 projections × 64 layers, one full adapter lands around **`250–300 MB`** (exact size depends on `config.json`).

- Keep `1,000` inactive adapters in host DDR5: **`~250–300 GB` RAM**.
- Reserve `8–16 GB` of HBM: serve dozens of hot tenants at once.

---

## 2. S-LoRA Unified Paging

Static split pools always strand memory: long prompts starve KV while LoRA slots nap, and bursty multi-tenancy flips the waste. **S-LoRA** folds [PagedAttention](/en/articles/pagedattention-memory-virtualization/) into **one shared paged pool** holding both KV blocks and variable-rank LoRA slices (`r = 8, 16, 32, 64`):
- Evicting a cold adapter frees pages immediately for KV cache (and vice versa).
- An async CUDA stream prefetches upcoming adapters from pinned host RAM while layer `t` runs.

---

## 3. Punica Kernels: BGMV vs SGMV

A naive PyTorch `for` loop launches dozens of tiny CUDA kernels per step and dies to launch overhead. **Punica** replaces it with two fused kernels:

| Kernel | Phase | Shape | Bottleneck | What It Does |
|--------|-------|-------|------------|--------------|
| **BGMV** | **Decode** | 1 token per user, scattered adapters | **Memory BW** | Gathers each request's $A/B$ slice inside one launch |
| **SGMV** | **Prefill** | Long chunks sharing one adapter | **Compute + BW** | Packs matching `adapter_id` rows into contiguous segments for Tensor Cores |

Here is a simplified Triton demo showing how **one launch** computes mixed tenant projections (use vLLM/SGLang's tuned Punica kernels in prod):

```python
import torch
import triton
import triton.language as tl

@triton.jit
def bgmv_shrink_demo_kernel(
    x_ptr,          # [B, D_IN]
    a_pool_ptr,     # [NUM_SLOTS, R, D_IN]
    out_ptr,        # [B, R]
    slot_ids_ptr,   # [B], -1 = base pass-through
    stride_xb, stride_xd,
    stride_as, stride_ar, stride_ad,
    stride_ob, stride_or,
    D_IN: tl.constexpr,
    R: tl.constexpr,
    BLOCK_D: tl.constexpr,
):
    bid = tl.program_id(0)
    rid = tl.program_id(1)
    slot = tl.load(slot_ids_ptr + bid)
    if slot < 0:
        tl.store(out_ptr + bid * stride_ob + rid * stride_or, 0.0)
        return

    acc = tl.zeros((BLOCK_D,), dtype=tl.float32)
    for d_start in range(0, D_IN, BLOCK_D):
        offs_d = d_start + tl.arange(0, BLOCK_D)
        mask = offs_d < D_IN
        x = tl.load(x_ptr + bid * stride_xb + offs_d * stride_xd, mask=mask, other=0.0).to(tl.float32)
        a = tl.load(
            a_pool_ptr + slot * stride_as + rid * stride_ar + offs_d * stride_ad,
            mask=mask,
            other=0.0,
        ).to(tl.float32)
        acc += x * a
    tl.store(out_ptr + bid * stride_ob + rid * stride_or, tl.sum(acc, axis=0))
```

---

## 4. The Real Production Killer: PCIe LoRA Thrashing

Set `max_loras = 16`, spray 40 tenants round-robin across replicas, and watch **PCIe (`~32–50 GB/s`) max out** swapping adapters in and out every forward pass—decode latency explodes `5x–10x`.

Four fixes stop it:
1. **Sticky routing by `lora_id`** via consistent hashing at the gateway ([K8s AI Inference Gateway & LWS](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)), spilling over only when a huge tenant saturates one replica.
2. **Favor hot adapters** in admission queues; batch cold requests together before loading.
3. **Tune all four knobs together**: `--enable-lora`, `--max-loras`, `--max-cpu-loras`, `--max-lora-rank`.
4. **Watch eviction metrics before buying GPUs**: alert on `lora_cache_hit_rate`, `lora_swap_latency_ms`, and `lora_eviction_count_per_sec`.

---

## Frequently Asked Questions (FAQ)

### Q1: How much overhead does Multi-LoRA add over merged weights?
At `r = 8–32` with hot HBM hits and fused Punica kernels, overhead is modest—decode is mostly busy streaming $W_0$. Latency only blows up during **PCIe thrashing** or huge ranks (`r = 128+`).

### Q2: Can base requests and different LoRA ranks share one batch?
Yes. Sentinel `-1` skips adapter lookup while unified paging aligns varied ranks; still cap `max_lora_rank` tightly to limit padding waste.

### Q3: Should gateways hash on `lora_id` or prompt prefix first?
Hash on **`lora_id` first**, then apply prefix affinity inside that adapter's replica group. Re-prefilling a cold prompt hurts far less than thrashing hundreds of MB across PCIe.

### Q4: When should a tenant move to a standalone merged deployment?
Once a single customer keeps a full GPU busy, merge offline and quantize the full weights (AWQ/FP8) for peak throughput and isolation.
