---
title: "Multi-LoRA Serving at Scale: S-LoRA, Punica BGMV & SGMV Kernels"
slug: multi-lora-serving-slora-punica-bgmv-sgmv
date: 2026-12-29
tag: Multi-Tenant Serving
tagClass: tag-cyan
category: Inference Systems
series: llm-inference
seriesOrder: 19
description: "Architecture guide to serving hundreds of LoRA adapters on one shared LLM backbone: S-LoRA unified paging, adapter VRAM math, Punica BGMV/SGMV kernels, Triton demo, and thrashing-proof routing."
updated: 2026-12-29
---

## 1. Why Multi-Tenant SaaS Cannot Deploy One Full Replica per Customer

Suppose a platform serves `500` enterprise tenants, each fine-tuning a private LoRA (`rank r = 16`) on top of a `32B` BF16 base model (`~64 GB` weights). Merging and serving 500 standalone copies would demand $500 \times 64\text{ GB} = 32\text{ TB}$ of VRAM—economically dead on arrival.

**Multi-LoRA serving** keeps the shared base weights $W_0$ pinned in HBM and dynamically applies each request's low-rank bypass at runtime:

$$y = x W_0 + \frac{\alpha}{r} (x A_i) B_i$$

where $W_0$ serves the entire batch simultaneously while $A_i \in \mathbb{R}^{d_{\text{in}} \times r}$ and $B_i \in \mathbb{R}^{r \times d_{\text{out}}}$ belong to request $i$'s adapter.

```mermaid
flowchart TB
    subgraph REQ["Heterogeneous Mixed Batch (Single Step)"]
        R1["Req 1 (LoRA-A)"]
        R2["Req 2 (LoRA-B)"]
        R3["Req 3 (LoRA-A)"]
        R4["Req 4 (Base Only)"]
    end
    subgraph BASE["Shared Backbone GEMM"]
        W0["x @ W_0 (Dense Tensor Core GEMM)"]
    end
    subgraph LORA["Punica / S-LoRA Bypass Kernels"]
        SEG["Sort & Index by Adapter ID"]
        SGMV["SGMV (Prefill: Variable-Length Segments)"]
        BGMV["BGMV (Decode: Gather Batched Mat-Vec)"]
    end
    REQ --> W0
    REQ --> SEG
    SEG --> SGMV
    SEG --> BGMV
    W0 --> SUM["Residual Merge: y = y_base + scale * y_lora"]
    SGMV --> SUM
    BGMV --> SUM
```

## 2. VRAM Math: How Much Memory Does One Rank-16 LoRA Consume?

Using a simplified symmetric projection example ($d_{\text{in}} \approx d_{\text{out}} = 5120$, $r = 16$, BF16 `2 Bytes`), a single projection's $A + B$ matrices hold $r(d_{\text{in}} + d_{\text{out}}) = 16 \times 10240 = 163{,}840$ parameters (`~320 KB`). Across all 7 projections (`q/k/v/o/gate/up/down`) and 64 layers of a typical Qwen2.5-32B-class GQA model (exact numbers depend on `num_key_value_heads` in `config.json`), a full rank-16 BF16 adapter lands around **`~250–300 MB`**.

Holding `1,000` inactive adapters in host DDR5 takes **`~250–300 GB` RAM**, while reserving `8–16 GB` of HBM keeps dozens of hot adapters active concurrently.

## 3. S-LoRA Unified Paging

Static split pools waste capacity: long-context traffic starves the KV pool while LoRA slots sit idle, and high-tenant short prompts invert the imbalance. **S-LoRA** extends [PagedAttention](/en/articles/pagedattention-memory-virtualization/) into a **unified memory pool** managing both KV cache blocks and variable-rank LoRA slices ($r = 8, 16, 32, 64$):
- **Eliminates external fragmentation**: evicted adapter pages immediately serve KV blocks and vice versa.
- **Async PCIe prefetching**: overlaps pinned-memory host→device DMA for upcoming adapters with GPU execution of the current batch.

## 4. Punica Kernels: BGMV vs SGMV

Running a naive Python `for` loop across mixed adapters triggers dozens of tiny CUDA kernel launches. **Punica** replaces them with two fused kernels matched to each phase:

| Kernel | Phase | Input Geometry | Bottleneck | Key Mechanism |
|--------|-------|----------------|------------|---------------|
| **BGMV** (Batched Gather Mat-Vec) | **Decode** | `1` token per request; arbitrary adapter IDs | **Memory-bandwidth bound** | Gathers $A_{id}$ / $B_{id}$ directly from the paged pool inside one kernel launch |
| **SGMV** (Segmented Gather Mat-Vec) | **Prefill / Chunked Prefill** | Contiguous runs sharing one adapter across hundreds/thousands of tokens | **Compute + memory hybrid** | Packs requests by `adapter_id` using `seg_indptr` offsets to exploit Tensor Core tiling |

### Simplified Triton Intuition for BGMV Shrink

(Production deployments should rely on the tuned CUDA/Triton Punica kernels bundled inside vLLM or SGLang; the snippet below illustrates single-launch indexed gather semantics.)

```python
import torch
import triton
import triton.language as tl

@triton.jit
def bgmv_shrink_demo_kernel(
    x_ptr,          # [B, D_IN]
    a_pool_ptr,     # [NUM_SLOTS, R, D_IN]
    out_ptr,        # [B, R]
    slot_ids_ptr,   # [B], -1 means base model pass-through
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

## 5. Preventing LoRA Thrashing in Production

If `max_loras = 16` per GPU while stateless round-robin sprays `40` distinct customer adapters evenly across every replica, **PCIe DMA saturates (~32–50 GB/s)** evicting and reloading adapters every step, spiking decode `TPOT` by `5x–10x`.

Deploy four defenses together:
1. **Adapter-aware consistent hashing** at the gateway (see [K8s AI Inference Gateway, LWS & KV-Cache Routing](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)) with bounded spillover when a whale tenant exceeds one replica.
2. **LoRA-aware admission control**: favor queued requests whose adapters are already resident in HBM and micro-batch cold adapters together.
3. **Explicit memory caps**: tune `--enable-lora`, `--max-loras`, `--max-cpu-loras`, and `--max-lora-rank` together.
4. **Thrashing telemetry**: alert on `lora_cache_hit_rate`, `lora_swap_latency_ms`, and `lora_eviction_count_per_sec` *before* buying extra GPUs.

---

## Frequently Asked Questions (FAQ)

### Q1: How much latency overhead does Multi-LoRA add versus merged weights?
With tuned Punica/S-LoRA fused kernels and hot HBM cache hits at ranks `8–32`, extra latency is small—especially during memory-bound decode dominated by reading $W_0$. Overhead spikes sharply only during PCIe **LoRA thrashing** or when mixing very high ranks (`r = 128+`).

### Q2: Can one forward batch mix base-model requests and different LoRA ranks?
Yes. Sentinel slot IDs (`-1` for base pass-through) and unified paged pools handle mixed traffic in one pass, though capping `max_lora_rank` tightly reduces alignment padding and wasted memory.

### Q3: Should gateways route primarily by prefix hash or by `lora_id`?
Route primarily by **`lora_id`** so hot weights stay resident, then apply **prefix-hash affinity** inside the replica group assigned to that adapter. Reloading hundreds of MB across PCIe hurts tail latency far worse than re-prefilling a cold prompt.

### Q4: When should a tenant graduate from Multi-LoRA to a dedicated merged deployment?
Once a single tenant saturates one or more GPUs on its own, offline-merging the adapter unlocks standalone quantization (AWQ/FP8 over full merged weights), higher batch homogeneity, and stronger fault isolation.
