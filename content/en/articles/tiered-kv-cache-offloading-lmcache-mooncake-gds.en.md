---
title: "Tiered KV Cache Pooling & Offloading: LMCache, Mooncake Store, and GPUDirect Storage"
slug: tiered-kv-cache-offloading-lmcache-mooncake-gds
date: 2026-12-15
tag: KV Cache Pooling
tagClass: tag-cyan
category: Inference Systems
series: llm-inference
seriesOrder: 16
description: "First-principles engineering guide to 4-tier KV cache offloading (HBM, Host DRAM, cuFile GPUDirect Storage, RDMA), dissecting vLLM KVConnector V1 layer pipelining, LMCache chunk hashing, and Mooncake Store."
featured: true
featuredStats:
  - label: Storage Hierarchy
    value: HBM/DRAM/GDS/RDMA
  - label: Connector Stack
    value: LMCache & Mooncake
  - label: 100K TTFT Gain
    value: 10x-70x Faster
extraTags:
  - KV Cache Offloading
  - LMCache
  - Mooncake Store
  - GPUDirect Storage
  - vLLM KVConnector
---

> [!NOTE] Executive Summary (TL;DR)
> - **The Single-Node HBM Capacity Cliff**: In 128K–1M multi-turn agent loops and long-document RAG, the usable KV budget on an `8 × H800 80GB` server (`~300–440 GB` after weights and runtime pools) turns over within `10–20 seconds`, evicting active prefixes before the next turn arrives.
> - **Recompute vs. Reload Crossover Math**: Recomputing 100K tokens on a 70B Dense GQA model (`4 × H800` BF16 at 55% MFU) takes **`~12.46 s`**, whereas reloading sharded KV over `50 GB/s` PCIe Gen5 or `45 GB/s` 400Gb/s RDMA takes **`~164–182 ms`** (**`~68×–76×` faster**). DeepSeek-V3 MLA FP8 reloads drop to **`~70–78 ms`**.
> - **Four-Tier Production Stack**: Modern platforms combine **vLLM V1 `KVConnectorBase_V1`** for layer-wise CUDA stream pipelining, **LMCache** `256-token` rolling SHA-256 chunks for I/O coalescing, **Mooncake Store** lease-pinned metadata + multi-rail RDMA for cluster DRAM pooling, and **`cuFile` GPUDirect Storage** for zero-copy NVMe-to-HBM PCIe P2P DMA.

---

## 1. Physical Motivation & The 4-Tier KV Storage-Bandwidth Hierarchy

Early LLM inference breakthroughs focused on maximizing single-node HBM efficiency: [PagedAttention memory virtualization](/en/articles/pagedattention-memory-virtualization/) eliminated external fragmentation, [Prefix Caching and RadixAttention trees](/en/articles/prefix-caching-radix-attention-internals/) enabled in-HBM prefix reuse, and [Prefill/Decode disaggregation](/en/articles/pd-disaggregation-distributed-kv-cache/) isolated compute-bound prompt ingestion from memory-bound decoding. Yet as production traffic shifts to **128K–1M long contexts**, **multi-turn agent tool loops**, **enterprise RAG corpora**, and retry cycles inside [constrained structured decoding FSMs](/en/articles/structured-output-constrained-decoding-xgrammar-fsm/), every purely in-HBM cache hits **the HBM capacity wall**.

### 1.1 Why Single-Node HBM Evicts Active Agent Contexts in Seconds

Take a standard `8 × H800 80GB SXM` server (`640 GB` total HBM3) serving a BF16 `70B Dense GQA` model (`140 GB` weights): under single-instance `TP = 8`, subtracting weights and `~60 GB` of CUDA graphs and activations leaves **`~440 GB`** for KV cache; under dual-replica `2 × TP = 4`, each instance gets only **`~150 GB`**.

With $L = 80$ layers, $H_{kv} = 8$ KV heads, $d_h = 128$, and BF16 precision (2 B/element), each token occupies:

$$B_{\text{kv}} = 2 \times 80 \times 8 \times 128 \times 2\text{ B} = 327,680\text{ B} = 320\text{ KiB/token}$$

- **128K Context (`131,072 tokens`)**: Consumes **`42.95 GB`** (`40.00 GiB`) per session—fitting at most **`10.2` sessions** in `440 GB` HBM (`3.5` per `TP = 4` replica).
- **1M Context (`1,048,576 tokens`)**: Requires **`343.6 GB`** (`320.0 GiB`), barely fitting **1 session** across all 8 GPUs.
- **Seconds-Scale LRU Eviction**: Tool execution and user think time routinely span `15–60 s`. At `2 req/s × 64K` (`21.47 GB` each), `440 GB` HBM flushes completely in **`10.2 s`**; even `0.5 req/s × 128K` turns over in **`20.5 s`**. When an agent returns on Turn 2 with a 2K tool payload, its 100K prefix is long gone—forcing a costly 12-second full Prefill recompute.

### 1.2 Hardware Matrix Across the 4-Tier Storage-Bandwidth Hierarchy

Escaping the HBM cliff requires a virtualized four-tier KV storage hierarchy spanning local memory, flash, and cluster RDMA fabrics:

| Storage Tier | Hardware Profile (8-GPU Node) | Node / Cluster Capacity | Effective Bandwidth (Per GPU / Node) | Setup Latency ($T_0$) | Software Stack & Role |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1: GPU HBM3** | `8 × H800 80GB` SXM | `640 GB` (`~300–440 GB` KV) | `3.35 TB/s` / GPU (`26.8 TB/s` node) | `< 0.01 ms` | **PagedAttention**: Active decode working set & hottest prefixes |
| **L2: Pinned Host DDR5** | Dual-socket 12-ch DDR5 via PCIe Gen5 x16 | `1–2 TB` / node (`512 GB–1.5 TB` pinned) | PCIe Gen5 raw `64 GB/s`, sustained DMA **`~50–55 GB/s`** / GPU; DDR5 **`~460–538 GB/s`** / socket | `~0.1–0.3 ms` | **`cudaHostAlloc` + LMCache**: Low-latency warm tier absorbing turn pauses |
| **L3: Local NVMe + GDS** | `8 × 3.84 TB` or `7.68 TB` PCIe Gen5 NVMe | `30.7–61.4 TB` / node | **`~12–14 GB/s`** seq read / drive; **`~80+ GB/s`** 8-drive PCIe P2P aggregate | `~0.5–1.5 ms` | **GPUDirect Storage (`cuFile`)**: Direct NVMe-to-HBM BAR1 P2P DMA bypassing CPU page cache |
| **L4: Cluster RDMA Pool** | `8 × 400Gb/s` IB NDR / RoCEv2 DRAM pool | Tens of TB to PB cluster-wide | **`~45–48 GB/s`** goodput / NIC; **`~360–380 GB/s`** 8-NIC aggregate ingress | `~0.4–1.0 ms` | **Mooncake Store Transfer Engine**: One-sided zero-copy RDMA global prefix pool |

> [!TIP] The L3 vs. L4 Bandwidth Inversion
> A single `400Gb/s` RDMA NIC pulling remote peer DRAM (`45–48 GB/s`) is over **`3.5×` faster** than a single local PCIe Gen5 NVMe drive (`12–14 GB/s`)! Production Mooncake deployments therefore probe **L1 HBM $\rightarrow$ L2 Local DRAM $\rightarrow$ L4 Remote Cluster RDMA DRAM $\rightarrow$ L3 Local NVMe GDS** in latency order, reserving 8-drive striped NVMe GDS (`~80+ GB/s`) for multi-terabyte cold corpora exceeding cluster DRAM.

### 1.3 End-to-End 4-Tier Distributed KV Pooling Topology

At ingress, a [Kubernetes AI Inference Gateway with KV-cache-aware routing](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/) steers repeat-prefix requests to warm replicas, while vLLM V1 coordinates Mooncake Master and local storage tiers on misses:

```mermaid
flowchart TD
    subgraph Ingress["Ingress & Prefix-Aware Routing"]
        GW["K8s Inference Gateway<br/>(Prefix-Hash Affinity Routing)"]
    end

    subgraph ControlPlane["Distributed Metadata Control Plane"]
        MASTER["Mooncake Master Cluster<br/>(Chunk Key -> Node/Tier/rkey/Lease TTL)"]
    end

    subgraph ComputeNode["Local GPU Inference Node (8 x H800 SXM)"]
        SCHED["vLLM V1 EngineCore Scheduler<br/>(KVConnector Lookup & Block Reservation)"]
        L1["L1: GPU HBM3 (640 GB, 3.35 TB/s)<br/>PagedAttention Blocks + Compute Stream"]
        L2["L2: Pinned DDR5 DRAM (1-2 TB)<br/>PCIe Gen5 x16 (~50-55 GB/s per GPU)"]
        L3["L3: Local PCIe Gen5 NVMe (30-60 TB)<br/>nvidia-fs + cuFile P2P BAR1 (~80+ GB/s)"]
    end

    subgraph ClusterPool["Cluster RDMA Memory Pool (L4 Disaggregated Tier)"]
        NIC["8 x 400Gb/s IB NDR / RoCEv2<br/>Transfer Engine (~360-380 GB/s)"]
        REMOTE["Remote Peer Pinned DRAM / NVMe-oF<br/>(Multi-TB Shared Global Prefix Pool)"]
    end

    GW -->|"Dispatch Request"| SCHED
    SCHED <-->|"1. Batch Chunk Lookup & Read Leases"| MASTER
    SCHED -->|"2. Push ConnectorMeta Async Fetch Plan"| L1
    L2 <-->|"PCIe Gen5 Async H2D / D2H"| L1
    L3 <-->|"GPUDirect Storage Zero-Copy P2P DMA"| L1
    REMOTE <-->|"One-Sided RDMA READ/WRITE"| NIC
    NIC <-->|"GPUDirect RDMA Multi-Rail Striping"| L1
```

---

## 2. Recompute vs. I/O Reload Crossover: First-Principles Math

The physical viability of KV offloading reduces to one inequality: **when does reloading $S$ tokens of cached KV state beat recomputing Prefill on GPU Tensor Cores?**

### 2.1 Rigorous Crossover Derivation

Recomputing a prompt prefix of $S$ tokens executes $O(S)$ linear GEMMs over active parameters $P_{\text{active}}$ plus $O(S^2)$ causal self-attention contractions across $L$ layers of effective width $d_{\text{eff}}$ ($d_{\text{model}}$ for standard MHA/GQA). Because causal masking evaluates only the lower triangle, $QK^T$ and $AV$ each require $S^2 d_{\text{eff}}$ FLOPs per layer, totaling $2 L S^2 d_{\text{eff}}$. At effective compute throughput $\eta \cdot F_{\text{peak}}$:

$$T_{\text{recompute}}(S) = \frac{2 P_{\text{active}} S + 2 L S^2 d_{\text{eff}}}{\eta \cdot F_{\text{peak}}}$$

Reloading the same $S$ tokens across $\text{TP}_{\text{unique}}$ GPUs fetching disjoint shards over per-rank link bandwidth $BW_{\text{link}}$ with fixed metadata/launch latency $T_0$ requires:

$$T_{\text{load}}(S) = T_0 + \frac{S \cdot B_{\text{kv\_per\_token}}}{\text{TP}_{\text{unique}} \cdot BW_{\text{link}}}$$

Equating $T_{\text{recompute}}(S) = T_{\text{load}}(S)$ gives a quadratic equation for the exact break-even sequence length $S^*$:

$$\left(\frac{2 L d_{\text{eff}}}{\eta F_{\text{peak}}}\right) S^2 + \left(\frac{2 P_{\text{active}}}{\eta F_{\text{peak}}} - \frac{B_{\text{kv\_per\_token}}}{\text{TP}_{\text{unique}} \cdot BW_{\text{link}}}\right) S - T_0 = 0$$

The linear slope term $b = t_{\text{linear}} - t_{\text{io}}$ separates two distinct operating regimes:
1. **Bandwidth-Limited Regime ($t_{\text{io}} > t_{\text{linear}}$)**: On slow shared TCP links, transferring one token's KV exceeds linear projection compute; offloading wins only when quadratic $O(S^2)$ attention grows large enough ($S^*$ in tens to hundreds of thousands of tokens).
2. **Latency-Limited Regime ($t_{\text{io}} < t_{\text{linear}}$)**: Over PCIe Gen5, 400Gb/s RDMA, or NVMe GDS, per-token I/O already beats linear compute by `6×–39×`, collapsing $S^*$ below `< 100 tokens`—smaller than one `256-token` chunk.

### 2.2 Worked Example A: 70B Dense GQA (`TP = 4` on `4 × H800`)

For `Llama-3-70B` ($P_{\text{active}}=70\text{B}, L=80, H_{kv}=8, d_h=128, d_{\text{model}}=8192$, BF16):
- **KV Volume**: `320 KiB/token` total (`327,680 B`), or **`80 KiB/token`** (`81,920 B`) per `TP = 4` shard ($\text{TP}_{\text{unique}} = 4$).
- **Recompute at $S = 100,000$**: Linear $1.40 \times 10^{16}$ + causal attention $1.31 \times 10^{16}$ = $2.71 \times 10^{16}\text{ FLOPs}$. On `4 × H800` BF16 (`3,956 TFLOPS` peak) at `55% MFU` (`2,175.8 TFLOPS` effective), $T_{\text{recompute}} \approx \mathbf{12.46\text{ s}}$.
- **PCIe Gen5 Reload**: Exact decimal `100,000` tokens transfer `8.19 GB/rank` in `163.8 ms` at `50 GB/s` (or **`~168 ms`** including `~4 ms` scheduling/launch overhead; binary $100\text{K} = 102,400$ tokens = **`8.39 GB/rank`** = **`167.8 ms ≈ 168 ms`** pure DMA)—delivering a **`~74×–76×` speedup**! Over `400Gb/s` RDMA (`45 GB/s`), reload takes **`182.5 ms`** (**`68.2×`** faster).

### 2.3 Worked Example B: DeepSeek-V3 MLA (BF16 vs. FP8)

As analyzed in [our Kimi KDA and DeepSeek MLA architecture guide](/en/articles/kimi-kda-deepseek-mla-architecture/), DeepSeek-V3 ($L = 61$, $P_{\text{active}} = 37\text{B}$) compresses KV states into a shared latent $c_t^{KV}$ ($d_c = 512$) plus decoupled RoPE key $k_t^R$ ($d_R = 64$)—only **`576` scalars/layer/token**:
- **Unsharded KV Size**: **`70,272 B`** (`68.625 KiB/token`) in BF16 and **`35,136 B`** (`34.3125 KiB/token`) in FP8.

> [!IMPORTANT] MLA's $\text{TP}_{\text{unique}} = 1$ Nuance and DP Attention
> Because all 128 attention heads share the same latent $c_t^{KV}$, pure `TP = 8` forces every rank to replicate the full latent ($\text{TP}_{\text{unique}} = 1$). Production DeepSeek-V3 clusters therefore deploy **DP Attention + Expert Parallelism**, dedicating each GPU's PCIe lane or `400Gb/s` NIC to fetch one full latent stream for its own requests.

On `8 × H800 FP8` at `45% MFU` (`7,124.4 TFLOPS` effective; decompressed MLA Prefill with $d_{qk}=192, d_v=128 \Rightarrow d_{\text{eff}}=20,480$), recomputing $S=100,000$ ($3.24 \times 10^{16}\text{ FLOPs}$) takes **`4.55 s`**. Reloading **`7.03 GB` (BF16)** or **`3.51 GB` (FP8)** over `400Gb/s` RDMA or PCIe Gen5 takes only **`~70–157 ms`** (**`29×–64×` speedup**).

### 2.4 Break-Even Sequence Length S* Across Interconnects

Comparing exact $S^*$ and 100K reload gains across four links (`100GbE TCP` assumes a single legacy kernel-TCP NIC shared across 4–8 GPUs at `1.0 GB/s/rank`, `T_0 = 5.0 ms`):

| Model & Compute Profile | Link (Per-Rank BW / $T_0$) | 100K Per-Rank Payload | 100K Reload Time | Gain vs. Recompute | Break-Even $S^*$ |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Llama-3-70B GQA** (`TP=4`, BF16, `12.46 s`) | Shared `100GbE TCP` (`1.0 GB/s`, `5.0 ms`) | `8.19 GB` | `8,197.0 ms` | `1.5×` | **`29,458 tokens`** |
| **Llama-3-70B GQA** (`TP=4`, BF16, `12.46 s`) | Single NVMe GDS (`12.0 GB/s`, `0.8 ms`) | `8.19 GB` | `683.5 ms` | `18.2×` | **`14 tokens`** |
| **Llama-3-70B GQA** (`TP=4`, BF16, `12.46 s`) | `400Gb/s` RDMA (`45.0 GB/s`, `0.5 ms`) | `8.19 GB` | `182.5 ms` | `68.2×` | **`8 tokens`** |
| **Llama-3-70B GQA** (`TP=4`, BF16, `12.46 s`) | PCIe Gen5 DRAM (`50.0 GB/s`, `0.15 ms`) | `8.19 GB` | `164.0 ms` | `76.0×` | **`2 tokens`** |
| **DeepSeek-V3 MLA** (BF16 KV, `4.55 s`) | Shared `100GbE TCP` (`1.0 GB/s`, `5.0 ms`) | `7.03 GB` | `7,032.2 ms` | **`0.6×` (Slower)** | **`170,840 tokens`** |
| **DeepSeek-V3 MLA** (BF16 KV, `4.55 s`) | `400Gb/s` RDMA (`45.0 GB/s`, `0.5 ms`) | `7.03 GB` | `156.7 ms` | `29.0×` | **`57 tokens`** |
| **DeepSeek-V3 MLA** (FP8 KV, `4.55 s`) | `400Gb/s` RDMA (`45.0 GB/s`, `0.5 ms`) | `3.51 GB` | `78.6 ms` | `57.8×` | **`52 tokens`** |
| **DeepSeek-V3 MLA** (FP8 KV, `4.55 s`) | PCIe Gen5 DRAM (`50.0 GB/s`, `0.15 ms`) | `3.51 GB` | `70.4 ms` | `64.5×` | **`15 tokens`** |

Offloading fast FP8 MoE models over congested `100GbE` TCP actually **degrades** 100K latency (`7.03 s > 4.55 s`); stepping up to PCIe Gen5, GDS, or `400Gb/s` RDMA collapses $S^*$ below a single chunk.

---

## 3. vLLM V1 `KVConnectorBase_V1` & Layer-Wise Asynchronous CUDA Stream Pipelining

Synchronous "load all 80 layers, then start Layer 0" designs expose full transfer latency on the critical path. **vLLM V1 `KVConnectorBase_V1`** decouples scheduler metadata planning from worker-side **layer-wise CUDA stream pipelining**, overlapping Layer $l+1$'s I/O directly beneath Layer $l$'s suffix compute.

### 3.1 Production `--kv-transfer-config` Blueprints

Tiered cache pooling uses `"kv_role": "kv_both"` so each worker both hydrates cached prefixes and persists new chunks (and can compose local offloading with P/D transfer via `MultiConnector`):

```bash
# Option A: LMCacheConnectorV1 (L2 Pinned DRAM + L3 cuFile GDS)
export LMCACHE_CONFIG_FILE=/etc/lmcache/lmcache_config.yaml
vllm serve meta-llama/Llama-3.3-70B-Instruct \
  --tensor-parallel-size 4 --enable-prefix-caching --enable-chunked-prefill \
  --kv-transfer-config '{"kv_connector":"LMCacheConnectorV1","kv_role":"kv_both"}'
```

```yaml
# /etc/lmcache/lmcache_config.yaml
chunk_size: 256                      # Coalesces 16 PagedAttention blocks
local_cpu: true                      # Enable L2 pinned DDR5 tier
max_local_cpu_size: 512.0            # Cap pinned host budget (GB)
gds_path: "/mnt/nvme_raid0/kvcache"  # Enable L3 cuFile GDS mount
gds_buffer_size: 8192                # GPU staging pool for cuFile (MB)
enable_async_loading: true           # Overlap Layer l+1 I/O with Layer l compute
```

```bash
# Option B: MooncakeStoreConnector (L4 Multi-Rail RDMA Global Pool)
vllm serve deepseek-ai/DeepSeek-V3 \
  --tensor-parallel-size 8 --enable-prefix-caching \
  --kv-transfer-config '{
    "kv_connector": "MooncakeStoreConnector",
    "kv_role": "kv_both",
    "kv_connector_extra_config": {
      "mooncake_master_server_address": "10.240.0.10:50051",
      "mooncake_metadata_server": "etcd://10.240.0.11:2379",
      "protocol": "rdma",
      "device_name": "mlx5_0,mlx5_1,mlx5_2,mlx5_3,mlx5_4,mlx5_5,mlx5_6,mlx5_7",
      "local_buffer_size_gb": 256,
      "global_segment_size_gb": 512
    }
  }'
```

### 3.2 Scheduler-Side and Worker-Side Execution Lifecycle

1. **Scheduler Side (`EngineCore` Process — Zero GPU Touch)**:
   - **`get_num_new_matched_tokens(request, num_computed_tokens)`**: After local HBM [Prefix Caching](/en/articles/prefix-caching-radix-attention-internals/) matches in-GPU blocks, hashes unmatched suffix chunks, queries external tiers, and returns `(num_external_tokens, load_kv_async)`.
   - **`update_state_after_alloc(request, blocks, num_external_tokens)`**: Records exact physical PagedAttention `block_ids` reserved by `KVCacheManager` for incoming external tokens.
   - **`build_connector_meta(scheduler_output)`**: Packs layer block maps, remote RDMA addresses/rkeys, and save targets into `KVConnectorMetadata` broadcast over ZeroMQ IPC.
2. **Worker Side (`GPUModelRunner` — Dual CUDA Stream Overlap)**:
   - **`start_load_kv(forward_context)`**: Before Layer 0 executes, enqueues sequential Layer `0..L-1` fetches (`cudaMemcpyAsync` / `cuFileBatchIOSubmit` / `ibv_post_send`) onto a **dedicated Copy / RDMA CUDA Stream**, appending **`cudaEventRecord(layer_ready_evt[l], copy_stream)`** after each layer.
   - **`wait_for_layer_load(layer_name)`**: Immediately before Layer $l$ Attention, the compute stream issues a lightweight device-side **`cudaStreamWaitEvent(compute_stream, layer_ready_evt[l], 0)`**—zero CPU spin-waiting! Layer $l$ Attention + FFN execute immediately while the copy stream prefetches Layers $l+1$ and $l+2$.
   - **`save_kv_layer(layer_name, kv_layer, attn_metadata)`**: Right after Layer $l$ Attention writes newly computed suffix KV, asynchronously offloads complete chunks to L2/L3/L4 overlapped with Layer $l$ FFN and Layer $l+1$.
   - **`wait_for_save()` and `get_finished()`**: Drains staging copies at step end and notifies the scheduler to recycle blocks and release remote read leases.

### 3.3 Layer-Wise CUDA Stream Pipelining Sequence Diagram

```mermaid
sequenceDiagram
    participant Sched as "EngineCore Scheduler"
    participant Comp as "GPU Compute Stream"
    participant Copy as "Async Copy / RDMA Stream"
    participant Tier as "External Pool (DRAM / GDS / RDMA)"

    Sched->>Sched: "1. get_num_new_matched_tokens()<br/>Match 96K Prefix & Reserve HBM Blocks"
    Sched->>Comp: "2. build_connector_meta()<br/>Dispatch Block Maps & Remote Keys"
    Comp->>Copy: "3. start_load_kv()<br/>Enqueue Async Loads for Layers 0..L-1"

    par Layer 0 Fetch & Layer 1 Prefetch
        Copy->>Tier: "Async Read Layer 0 KV Slabs"
        Tier-->>Copy: "DMA/RDMA Write into HBM"
        Copy->>Copy: "cudaEventRecord(evt_L0)"
    and Prefetch Pipeline Active
        Copy->>Tier: "Prefetch Layer 1 KV Slabs"
    end

    Comp->>Comp: "4. wait_for_layer_load(L0)<br/>cudaStreamWaitEvent(evt_L0)"

    par Layer 0 Compute Overlapped with Layer 1 I/O
        Comp->>Comp: "Run Layer 0 Attention (4K Suffix)"
        Comp->>Copy: "5. save_kv_layer(L0) Async Offload Suffix"
        Comp->>Comp: "Run Layer 0 FFN GEMMs"
    and Copy Stream Saturated
        Tier-->>Copy: "Layer 1 KV Arrives in HBM"
        Copy->>Copy: "cudaEventRecord(evt_L1)"
        Copy->>Tier: "Prefetch Layer 2 KV Slabs"
    end

    Comp->>Comp: "6. wait_for_layer_load(L1) Zero Stall into Layer 1"
    Comp->>Copy: "7. wait_for_save() Sync & Release Leases"
```

On a **`96K cached prefix + 4K new suffix`** request over `45 GB/s` RDMA: Llama-3-70B fetches each layer in `2.18 ms` while suffix compute takes `9.12 ms/layer`, hiding **`172.6 ms`** of network latency (dropping TTFT from `904.9 ms` sync to **`732.3 ms`**, **`17.0×`** faster than `12.46 s` recompute). DeepSeek-V3 MLA similarly hides **`147.5 ms`**, compressing TTFT to **`319.5 ms`**.

---

## 4. Core Storage & Transport Engines: LMCache, Mooncake Store & `cuFile` GDS

### 4.1 LMCache: Why `block_size = 16` Kills I/O and How `chunk_size = 256` Fixes It

While `block_size = 16 tokens` minimizes HBM tail waste, it devastates external I/O. On `Llama-3-70B` (`TP = 4`), one token per layer per rank is `2 × 2 × 128 × 2 = 1 KiB`, making a 16-token block just **`16 KiB`** scattered across 80 non-contiguous HBM layer tensors! Spraying thousands of `16 KiB` transfers starves RDMA HCA WQE queues (`30%–40%` wire efficiency) and traps PCIe Gen5 NVMe SSDs in random IOPS limits.

**LMCache solves this via three mechanisms**:
1. **`chunk_size = 256 tokens` Coalescing**: Fused CUDA gather/scatter kernels repack 16 PagedAttention blocks into contiguous aligned slabs—**`256 KiB` per layer per rank** (`20 MiB` across 80 layers per rank; `80 MiB` unsharded), saturating PCIe Gen5, NVMe, and 400Gb/s RDMA.
2. **Rolling Prefix SHA-256 Hash Chain**: Because causal attention binds Chunk $k$ to all prior chunks $0 \dots k-1$, LMCache computes chained prefix keys:

$$H_k = \text{SHA256}\left(H_{k-1},\; \text{tokens}_k,\; \text{meta}\right), \quad H_0 = \text{SHA256}\left(\text{model\_id},\; \text{tp\_world},\; \text{kv\_dtype},\; \text{lora\_id}\right)$$

Binding checkpoint ID, TP topology, KV dtype, and LoRA ID into $H_0$ prevents silent cross-version collisions; trailing `< 256` tokens fold into suffix prefill.
3. **CacheGen & Compression Trade-Offs**: Over bandwidth-starved `10–100GbE` cross-AZ links, CacheGen applies layer-sensitive quantization (e.g., INT8 early layers, INT6/INT4 deep layers) plus GPU arithmetic coding to shrink payloads **`3×–4×`**, at the cost of **`~5–15 ms`** codec overhead. On `400Gb/s` RDMA or PCIe Gen5, raw zero-copy BF16/FP8 wins on TTFT—disable heavy entropy coding there.

### 4.2 Mooncake Store: Decoupled Metadata Control Plane & Zero-Copy RDMA Engine

Built for Moonshot AI's Kimi fleet (FAST '25 Best Paper) atop [kernel-bypass RDMA Queue Pairs and lossless RoCEv2](/en/articles/rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless/), **Mooncake Store** federates cluster Host DRAM via a strict control/data split:

- **Control Plane (Mooncake Master)**: Indexes `chunk_key -> [(segment_id, tier, vaddr, rkey, lease_ttl)]` with zero tensor data touching Master. To prevent a remote LRU evictor from overwriting a slab mid-`IBV_WR_RDMA_READ`, Master enforces lock-free **lease-based soft pinning**: readers receive short TTL leases (`500 ms–2 s`), and remote evictors simply skip lease-pinned entries—eliminating distributed locks without risking silent corruption.
- **Data Plane (Transfer Engine)**: Pre-registers pinned HugePage slab pools via `ibv_reg_mr()` (`IBV_ACCESS_REMOTE_READ | IBV_ACCESS_REMOTE_WRITE`) at startup, applies **multi-NIC rail striping** across all `8 × 400Gb/s` HCAs to achieve **`~360–380 GB/s`** aggregate node ingress, and abstracts `RDMA`, `NVMe-oF`, `cuFile`, and `TCP` under one API.

### 4.3 GPUDirect Storage (`cuFile`): Eliminating the POSIX Triple-Copy Bottleneck

Standard POSIX `pread()` bounces every NVMe byte across **NVMe $\rightarrow$ Linux Page Cache $\rightarrow$ Userspace Buffer $\rightarrow$ CUDA Pinned Staging $\rightarrow$ GPU HBM**, polluting OS memory and doubling DDR5 traffic.

**NVIDIA GPUDirect Storage (`nvidia-fs.ko` + `cuFile`)** maps GPU HBM buffers into the **PCIe BAR1 aperture** via `cuFileBufRegister()` (`nvidia_p2p_get_pages()`), opens NVMe files with `O_DIRECT`, and submits `cuFileRead()` / `cuFileBatchIOSubmit()` so the NVMe controller executes **direct PCIe P2P DMA** straight into HBM—bypassing CPU cores and Host DDR5 entirely. Production deployments must strictly enforce **`4 KiB` offset/size/buffer alignment** (`256 KiB` chunks align naturally), **`O_DIRECT` on `ext4`/`XFS`/Lustre/WekaFS** (never `overlayfs`/`tmpfs`), and **same PCIe switch / NUMA affinity** with restrictive ACS bits disabled.

---

## 5. Runnable 4-Tier KV Cache Pooling & Layer-Pipelining Simulator

The standalone Python 3 script below (standard library only) reproduces exact crossover $S^*$ roots, `KVConnectorBase_V1` layer-wise overlap, rolling SHA-256 `256-token` hashing, and lease-protected cascading eviction across `HBM -> DRAM -> GDS -> RDMA`:

```python
#!/usr/bin/env python3
"""4-tier KV cache pool (HBM/DRAM/GDS/RDMA), crossover S*, and layer-pipelining simulator."""
from __future__ import annotations
import hashlib, math, struct
from collections import OrderedDict
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple


@dataclass(frozen=True)
class ModelSpec:
    name: str
    layers: int
    d_model: int
    active_params: float
    kv_bytes_tok: int
    tp_unique: int
    eff_tflops: float
    mla_attn_dim: Optional[int] = None

    @property
    def kv_rank_tok(self) -> float:
        return self.kv_bytes_tok / self.tp_unique

    def recompute_s(self, seq_len: int) -> float:
        d = self.mla_attn_dim or self.d_model
        flops = 2.0 * self.active_params * seq_len + 2.0 * self.layers * (seq_len ** 2) * d
        return flops / (self.eff_tflops * 1e12)

    def suffix_s(self, prefix: int, suffix: int) -> float:
        d = self.mla_attn_dim or self.d_model
        flops = 2.0 * self.active_params * suffix + 4.0 * self.layers * suffix * (prefix + 0.5 * suffix) * d
        return flops / (self.eff_tflops * 1e12)


@dataclass(frozen=True)
class TierSpec:
    name: str
    cap_gb: float
    bw_gbps: float
    t0_ms: float


LLAMA3_70B = ModelSpec("Llama-3-70B GQA (BF16, TP=4)", 80, 8192, 70e9, 327_680, 4, 4 * 989.0 * 0.55)
DS_V3_BF16 = ModelSpec("DeepSeek-V3 MLA (BF16 KV)",    61, 7168, 37e9,  70_272, 1, 8 * 1979.0 * 0.45, 20_480)
DS_V3_FP8  = ModelSpec("DeepSeek-V3 MLA (FP8 KV)",     61, 7168, 37e9,  35_136, 1, 8 * 1979.0 * 0.45, 20_480)


class RollingChunkHasher:
    def __init__(self, chunk_size: int = 256, ns: str = "llama3-70b:tp4:bf16") -> None:
        self.chunk_size = chunk_size
        self.seed = hashlib.sha256(ns.encode()).digest()

    def hash_tokens(self, tokens: List[int]) -> List[Tuple[str, int]]:
        out, prev = [], self.seed
        for i in range(len(tokens) // self.chunk_size):
            blk = tokens[i * self.chunk_size : (i + 1) * self.chunk_size]
            prev = hashlib.sha256(prev + struct.pack(f"<{self.chunk_size}I", *blk)).digest()
            out.append((prev.hex()[:20], self.chunk_size))
        return out


@dataclass
class Chunk:
    key: str
    size_gb: float
    leases: int = 0


class TierBucket:
    def __init__(self, spec: TierSpec) -> None:
        self.spec = spec
        self.items: OrderedDict[str, Chunk] = OrderedDict()
        self.used_gb = 0.0

    def insert(self, ch: Chunk) -> List[Chunk]:
        evicted: List[Chunk] = []
        if ch.key in self.items:
            self.items.move_to_end(ch.key)
            return evicted
        while self.used_gb + ch.size_gb > self.spec.cap_gb:
            victim_k = next((k for k, v in self.items.items() if v.leases == 0), None)
            if victim_k is None:
                raise MemoryError(f"{self.spec.name}: all chunks lease-pinned")
            v = self.items.pop(victim_k)
            self.used_gb -= v.size_gb
            evicted.append(v)
        self.items[ch.key] = ch
        self.used_gb += ch.size_gb
        return evicted


class TieredKVPool:
    def __init__(self, tiers: List[TierSpec], model: ModelSpec, chunk_size: int = 256) -> None:
        self.tiers = [TierBucket(t) for t in tiers]
        self.model = model
        self.chunk_gb = (chunk_size * model.kv_bytes_tok) / 1e9

    def _demote(self, idx: int, chunks: List[Chunk]) -> None:
        while chunks and idx < len(self.tiers):
            nxt: List[Chunk] = []
            for ch in chunks:
                nxt.extend(self.tiers[idx].insert(ch))
            chunks, idx = nxt, idx + 1

    def recall_and_promote(self, keys: List[Tuple[str, int]]) -> Dict[str, object]:
        matched, leases = 0, []
        bytes_rank = {t.spec.name: 0.0 for t in self.tiers}
        hits = {t.spec.name: 0 for t in self.tiers}
        for key, n_tok in keys:
            t_idx = next((i for i, b in enumerate(self.tiers) if key in b.items), None)
            if t_idx is None:
                break
            b = self.tiers[t_idx]
            b.items.move_to_end(key)
            hits[b.spec.name] += 1
            matched += n_tok
            if t_idx > 0:
                b.items[key].leases += 1
                leases.append((t_idx, key))
                bytes_rank[b.spec.name] += n_tok * self.model.kv_rank_tok

        xfer_ms = sum(
            b.spec.t0_ms + (bytes_rank[b.spec.name] / (b.spec.bw_gbps * 1e9)) * 1000.0
            for b in self.tiers[1:] if bytes_rank[b.spec.name] > 0
        )
        for key, _ in keys:
            if key not in self.tiers[0].items:
                self._demote(1, self.tiers[0].insert(Chunk(key, self.chunk_gb)))
        for t_idx, key in leases:
            if key in self.tiers[t_idx].items:
                self.tiers[t_idx].items[key].leases -= 1
        return {"matched": matched, "xfer_ms": xfer_ms, "hits": hits}


def breakeven_tokens(m: ModelSpec, bw_gbps: float, t0_ms: float) -> float:
    f_eff = m.eff_tflops * 1e12
    d = m.mla_attn_dim or m.d_model
    a = (2.0 * m.layers * d) / f_eff
    b = (2.0 * m.active_params) / f_eff - m.kv_rank_tok / (bw_gbps * 1e9)
    c = -(t0_ms / 1000.0)
    return (-b + math.sqrt(b * b - 4.0 * a * c)) / (2.0 * a)


def sim_layer_pipeline(m: ModelSpec, prefix: int, suffix: int, bw: float, t0: float) -> Dict[str, float]:
    full_ms = m.recompute_s(prefix + suffix) * 1000.0
    comp_ms = m.suffix_s(prefix, suffix) * 1000.0
    dma_ms = (prefix * m.kv_rank_tok / (bw * 1e9)) * 1000.0
    t_dma, t_comp = dma_ms / m.layers, comp_ms / m.layers
    comp_done = 0.0
    for l in range(m.layers):
        comp_done = max(t0 + (l + 1) * t_dma, comp_done) + t_comp
    sync_ms = t0 + dma_ms + comp_ms
    return {"full": full_ms, "sync": sync_ms, "pipe": comp_done, "saved": sync_ms - comp_done}


def main() -> None:
    links = [("100GbE TCP (1 GB/s/rank)", 1.0, 5.0), ("NVMe GDS (12 GB/s)", 12.0, 0.8),
             ("400Gb RDMA (45 GB/s)", 45.0, 0.5), ("PCIe Gen5 (50 GB/s)", 50.0, 0.15)]
    print("=== 1. Recompute vs. Reload Crossover (S = 100,000) ===")
    for m in (LLAMA3_70B, DS_V3_BF16, DS_V3_FP8):
        rec, vol = m.recompute_s(100_000), (100_000 * m.kv_rank_tok) / 1e9
        print(f"{m.name}: {vol:.2f} GB/rank | Recompute={rec:.2f}s")
        for lbl, bw, t0 in links:
            ld = t0 + (vol / bw) * 1000.0
            print(f"  {lbl:25s} | Load={ld:7.1f}ms | Gain={rec*1000/ld:5.1f}x | S*={breakeven_tokens(m, bw, t0):7,.0f}")

    print("\n=== 2. Layer-Wise Pipelining (96K Prefix + 4K Suffix @ 45 GB/s RDMA) ===")
    for m in (LLAMA3_70B, DS_V3_BF16):
        r = sim_layer_pipeline(m, 96_000, 4_000, 45.0, 0.5)
        print(f"  {m.name:28s} | Full={r['full']:7.1f}ms | Sync={r['sync']:5.1f}ms | Pipe={r['pipe']:5.1f}ms | Saved={r['saved']:5.1f}ms")

    print("\n=== 3. 4-Tier Cascade (L1 HBM -> L2 DRAM -> L3 GDS -> L4 RDMA) ===")
    tiers = [TierSpec("HBM", 150.0, 3350.0, 0.01), TierSpec("DRAM", 200.0, 50.0, 0.15),
             TierSpec("GDS", 200.0, 12.0, 0.80), TierSpec("RDMA", 4096.0, 45.0, 0.50)]
    hasher, pool = RollingChunkHasher(256), TieredKVPool(tiers, LLAMA3_70B, 256)
    sessions = {s: [s * 1_000_000 + i for i in range(100_000)] for s in range(1, 21)}
    for toks in sessions.values():
        pool.recall_and_promote(hasher.hash_tokens(toks))
    for lbl, sid in [("Warm DRAM", 13), ("Cold NVMe GDS", 7), ("Remote RDMA", 1)]:
        r = pool.recall_and_promote(hasher.hash_tokens(sessions[sid] + [9_000_000 + i for i in range(2_048)]))
        print(f"  Session {sid:2d} [{lbl:13s}] matched={r['matched']:,} tok | hits={r['hits']} | reload={r['xfer_ms']:.1f}ms")


if __name__ == "__main__":
    main()
```

Verified execution excerpt confirming exact 390-chunk (`99,840-token`) prefix recall across tiers and the `3.7×` speed advantage of remote `400Gb/s` RDMA (`182.3 ms`) over single-drive NVMe GDS (`682.4 ms`):

```text
=== 2. Layer-Wise Pipelining (96K Prefix + 4K Suffix @ 45 GB/s RDMA) ===
  Llama-3-70B GQA (BF16, TP=4) | Full=12458.5ms | Sync=904.9ms | Pipe=732.3ms | Saved=172.6ms
  DeepSeek-V3 MLA (BF16 KV)    | Full= 4545.7ms | Sync=466.9ms | Pipe=319.5ms | Saved=147.5ms

=== 3. 4-Tier Cascade (L1 HBM -> L2 DRAM -> L3 GDS -> L4 RDMA) ===
  Session 13 [Warm DRAM    ] matched=99,840 tok | hits={'HBM': 0, 'DRAM': 390, 'GDS': 0, 'RDMA': 0} | reload=163.7ms
  Session  7 [Cold NVMe GDS] matched=99,840 tok | hits={'HBM': 0, 'DRAM': 0, 'GDS': 390, 'RDMA': 0} | reload=682.4ms
  Session  1 [Remote RDMA  ] matched=99,840 tok | hits={'HBM': 0, 'DRAM': 0, 'GDS': 0, 'RDMA': 390} | reload=182.3ms
```

---

## 6. Production Troubleshooting Playbook: Four High-Frequency Failure Modes

### 6.1 Cross-NUMA / Cross-UPI PCIe Hairpinning

On dual-socket hosts (`GPU/NIC/NVMe 0–3` on NUMA 0; `4–7` on NUMA 1), launching workers without NUMA affinity forces H2D and RDMA transfers across the narrow **Intel UPI / AMD xGMI inter-socket link**, slashing PCIe Gen5 throughput from `50 GB/s` to `18–25 GB/s`.

> [!WARNING] Catching Cross-NUMA Bandwidth Collapse
> Check `nvidia-smi topo -m` to confirm `PIX` or `PXB` affinity (never `SYS`) between each GPU and its paired NIC/NVMe. Launch half-node `TP = 4` workers under `numactl --cpunodebind=0 --membind=0` (and node `1` for ranks `4–7`) and bind explicit `mlx5_*` rails per GPU in Mooncake.

### 6.2 Pinned Memory (`cudaHostAlloc`) Exhaustion & `RLIMIT_MEMLOCK` / OOM Killer

Both LMCache's L2 host pool and Mooncake's `ibv_reg_mr()` slabs lock physical pages permanently against `kswapd` reclamation. Leaving container `RLIMIT_MEMLOCK` at Linux's `64 KiB` default breaks RDMA registration immediately; sizing pinned buffers to 80% of host RAM triggers sudden Linux OOM Killer terminations hours later.

> [!TIP] Hardening Host Pinned Memory & Kernel Limits
> Set `LimitMEMLOCK=infinity` in systemd / Kubernetes and `sysctl -w vm.max_map_count=1048576`. Cap total pinned KV pools across all co-located workers at **`60%–65%`** of physical host DDR5 to protect kernel slabs and PyTorch host tensors.

### 6.3 `cuFile` `CUFILE_DIO_NOT_SUPPORTED` Silent Fallback to POSIX

By default, `/etc/cufile.json` ships with `"allow_compat_mode": true`, silently swallowing `CUFILE_DIO_NOT_SUPPORTED` errors caused by container `overlayfs`, missing `O_DIRECT`, unloaded `nvidia-fs.ko`, or unaligned `< 4 KiB` I/O and falling back to POSIX CPU bounce copies—collapsing throughput from `80+ GB/s` to `< 15 GB/s` while maxing `%sys` CPU.

> [!WARNING] Three-Step Zero-Copy GDS Verification
> Run `/usr/local/cuda/gds/tools/gdscheck -p` to confirm `NVMe: Supported`, set `"allow_compat_mode": false` during staging benchmarks so broken paths fail loud, and verify that `P2P` read counters in `/proc/driver/nvidia-fs/stats` climb monotonically under traffic.

### 6.4 Hot-Prefix Cache Stampede & RDMA Incast Microbursts

When 200 enterprise RAG agents submit the exact same `100K` system prompt simultaneously, cold misses trigger 200 duplicate Prefill recomputations, while single-replica warm hits trigger 200 simultaneous `IBV_WR_RDMA_READ` bursts against one source NIC—causing switch egress Incast congestion and RoCEv2 PFC pause storms.

> [!TIP] Three-Layer Stampede & Incast Mitigation
> Funnel identical prefixes at ingress via a [KV-cache-aware Kubernetes Inference Gateway](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/), register `IN_PROGRESS` placeholders on Mooncake Master for single-flight deduplication, and trigger automatic multi-replica fanout once concurrent read leases exceed a threshold (e.g., `> 4`) alongside calibrated RoCEv2 ECN/DCQCN marking.

---

## Frequently Asked Questions (FAQ)

### Q1: Does tiered KV cache pooling replace Prefill/Decode (P/D) disaggregation, or do they compose?

They are strictly orthogonal and deeply synergistic. P/D disaggregation removes intra-step compute-vs-memory interference between Prefill and Decode, whereas tiered KV pooling solves multi-minute and multi-hour temporal retention after HBM eviction. In mature vLLM V1 (`MultiConnector`) and Mooncake fleets, Prefill workers hydrate historical prefix chunks asynchronously layer-by-layer from L2/L4/L3, run a brief suffix Prefill, stream combined KV to Decode nodes via RDMA, and asynchronously persist newly generated chunks back to the global pool.

### Q2: Does FP8 or INT4 KV quantization during offloading harm long-context NIAH or reasoning accuracy?

Fine-grained **FP8 (E4M3) KV caching** (per-tile or head-group scaled) incurs minimal degradation (typically `< 0.3%` across 128K NIAH and reasoning benchmarks) on both GQA and DeepSeek-V3 MLA while doubling four-tier capacity and halving RDMA load latency (e.g., `156 ms` down to `78 ms` on DeepSeek-V3). Coarse **INT4/INT2** quantization—especially without protecting RoPE-sensitive Key channels—often causes subtle multi-hop hallucinations and should be reserved for narrow WAN links.

### Q3: Why not use Linux `mmap` over NVMe or CUDA Unified Virtual Memory (`cudaMallocManaged`) instead of LMCache and `cuFile`?

Demand paging destroys LLM throughput: CUDA UVM triggers reactive `4–64 KiB` GPU page faults mid-kernel that stall SMs for hundreds of microseconds and break deterministic layer-ahead prefetching; `mmap` forces reads through Linux Page Cache, disabling `cuFile` PCIe BAR1 P2P DMA and doubling DDR5 consumption; and OS page evictors ignore causal prefix chains, invalidating entire downstream histories if a single middle page is evicted.

### Q4: How should we size L2 DRAM, L3 NVMe, and L4 RDMA budgets for an `8 × H800 80GB` cluster running 128K agent workloads?

Size bandwidth first, retention second. Pair every 8-GPU node with **`8 × 400Gb/s` IB NDR or lossless RoCEv2 NICs** (1:1 rail parity matching `~50 GB/s` PCIe Gen5 per GPU, `~360–380 GB/s` aggregate) and **`8 × 3.84 TB` or `7.68 TB` PCIe Gen5 NVMe SSDs** striped per PCIe switch on GDS-capable `XFS`/`ext4` (`~80+ GB/s` aggregate). Provision **`1–2 TB` DDR5 per node** (`512 GB–1.2 TB` pinned to hold 15–30 minutes of active sessions), federate `16–64` nodes via Mooncake into a **`10–50 TB`** sub-millisecond global DRAM tier, and reserve L3 NVMe GDS for multi-hour codebases and cold enterprise RAG repositories.
