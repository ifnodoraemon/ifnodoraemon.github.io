---
title: "LLM Inference SLO, Goodput & Capacity Planning: From Roofline to Fleet Sizing"
slug: llm-inference-slo-goodput-capacity-planning
date: 2026-12-29
tag: Capacity Planning
tagClass: tag-cyan
category: Inference Systems
series: llm-inference
seriesOrder: 20
description: "Move beyond vanity peak tok/s: model TTFT/TPOT Goodput, H100 Roofline ridge points, Little's Law KV memory ceilings, P/D disaggregation ratios, and a runnable Python GPU fleet planner."
updated: 2026-12-29
---

## 1. Why "10,000 Peak tok/s" Misleads GPU Procurement

Capacity decks love showing offline peak output throughput, only for live users to complain about 5-second pauses on launch day. Revenue only comes from requests meeting latency contracts—**Goodput**:

$$\text{Goodput} = \frac{\#\{\text{req} : \text{TTFT} \le S_{\text{TTFT}} \;\land\; \text{TPOT} \le S_{\text{TPOT}}\}}{\Delta T_{\text{window}}}$$

| Workload Profile | `TTFT P99` SLO | `TPOT P99` SLO | Primary Bottleneck |
|------------------|----------------|----------------|--------------------|
| **Live chat / IDE autocomplete** | `<= 500 ms` | `<= 30 ms` (`>33 tok/s`) | Queuing latency & decode bandwidth |
| **Multi-step agents / RAG** | `<= 1.5 s` | `<= 45 ms` (`>22 tok/s`) | Shared prefixes & long prefill bursts |
| **Offline batch ETL / extraction** | Relaxed | Relaxed | Maximum batch size & Tensor Core util |

```mermaid
flowchart LR
    A["Open-Loop Arrivals (RPS, Prompt/Out Dist)"] --> B["Prefill Phase (Compute-Bound)"]
    A --> C["Decode Phase (Memory-BW-Bound)"]
    B --> D{"TTFT <= SLO?"}
    C --> E{"TPOT <= SLO?"}
    D --> F["Qualified Goodput (RPS)"]
    E --> F
    F --> G["Little's Law L = λW + Headroom -> KV Pool & GPU Count"]
```

## 2. Roofline Ridge Point: Prefill vs Decode Physics

Using published **NVIDIA H100 SXM5 (80 GB HBM3)** specs (dense BF16, excluding 2:4 sparsity):
- Dense BF16 Tensor Core peak: $F_{\text{peak}} = 989\text{ TFLOPS}$
- HBM3 peak bandwidth: $B_{\text{peak}} = 3.35\text{ TB/s}$
- **Roofline ridge point**:

$$I_{\text{ridge}} = \frac{989 \times 10^{12}}{3.35 \times 10^{12}} \approx 295.2\text{ FLOPs/Byte}$$

For a dense BF16 model (`2 Bytes/param`) of size $P$ processing $N$ tokens in one step, linear-layer arithmetic intensity approximates:

$$I(N) \approx \frac{2 P N}{2 P} = N\text{ FLOPs/Byte}$$

- **Prefill ($N = 2048$)**: $I \gg 295.2$, firmly **compute-bound**.
- **Single-request decode ($N = 1$)**: $I \approx 1 \ll 295.2$, severely **memory-bandwidth-bound**—forcing high concurrent batch sizes to amortize weight reads (while also paying KV read bandwidth).

## 3. Little's Law & KV Cache Memory Ceilings

Under steady open-loop arrival rate $\lambda$ (req/s) and mean sojourn time $W$ (s), average concurrent requests equal:

$$L = \lambda \cdot W$$

With `4,000` input + `400` output tokens (`4,400` peak-safe slots), `128 KB/token` BF16 KV cache, $\lambda = 8$ req/s, and $W = 4.5$ s:
- Mean concurrency $L = 8 \times 4.5 = 36$
- Mean active KV memory: $36 \times 4400 \times 128 \times 1024\text{ Bytes} \approx 20.76\text{ GB}$
- With a `2.0x` burst factor for P99 spikes: **`~41.5 GB` physical KV memory** (before model weights, activations, and CUDA Graph pools).

Always size **both** ceilings and take the max:
1. **Compute/Goodput replicas**: $N_{\text{perf}} = \lceil \lambda_{\text{peak}} / \text{Goodput}_{\text{per-replica}} \rceil$
2. **Memory replicas**: $N_{\text{mem}} = \lceil (M_{\text{weights}} + M_{\text{overhead}} + M_{\text{KV,peak}}) / M_{\text{usable-per-GPU}} \rceil$

Measure `replica_goodput_rps` strictly via open-loop Poisson load testing (see [SGLang vs vLLM Benchmarking](/en/articles/sglang-vs-vllm-architecture/)).

## 4. Prefill / Decode Disaggregation Ratio

When long incoming prefills interrupt active decode streams, **P/D disaggregation** splits Prefill and Decode pools connected over RDMA/NVLink (see [RDMA & RoCEv2 Lossless Networking](/en/articles/rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless/)).

Given per-replica Goodput $G_P$ (req/s) on Prefill and $G_D$ (req/s) on Decode, match pool capacities via:

$$\frac{N_P}{N_D} \approx \frac{G_D}{G_P}$$

Long-context RAG/summarization yields **P-heavy** ratios (`2P:1D`–`3P:1D`); heavy reasoning/long generation yields **D-heavy** ratios (`1P:3D`).

## 5. Runnable Python GPU Fleet Planner (with `N+1` Redundancy)

Keep steady-state utilization around **`65%–75%`** (queuing delays explode near `100%`) and always add explicit fault redundancy:

```python
import math

def plan_gpu_fleet(
    peak_rps: float,
    replica_goodput_rps: float,
    gpus_per_replica: int,
    mean_sojourn_s: float,
    avg_seq_tokens: int,
    kv_bytes_per_token: int,
    weight_gb_per_replica: float,
    usable_hbm_gb_per_gpu: float = 72.0,
    target_util: float = 0.70,
    burst_factor: float = 1.6,
    redundancy_replicas: int = 1,
) -> dict[str, float | int]:
    """Estimate minimum replicas and total GPUs from Goodput, Little's Law, and redundancy."""
    replicas_for_perf = math.ceil(peak_rps / (replica_goodput_rps * target_util))

    peak_concurrency = peak_rps * mean_sojourn_s * burst_factor
    total_kv_gb = (peak_concurrency * avg_seq_tokens * kv_bytes_per_token) / 1e9
    replica_hbm_gb = gpus_per_replica * usable_hbm_gb_per_gpu
    kv_gb_per_replica = max(1.0, replica_hbm_gb - weight_gb_per_replica)
    replicas_for_mem = math.ceil(total_kv_gb / kv_gb_per_replica)

    active_replicas = max(replicas_for_perf, replicas_for_mem)
    total_replicas = active_replicas + redundancy_replicas
    return {
        "replicas_for_perf": replicas_for_perf,
        "replicas_for_mem": replicas_for_mem,
        "peak_concurrency_est": round(peak_concurrency, 1),
        "total_kv_gb_est": round(total_kv_gb, 1),
        "active_replicas": active_replicas,
        "total_replicas_with_redundancy": total_replicas,
        "total_gpus": total_replicas * gpus_per_replica,
    }

if __name__ == "__main__":
    print(plan_gpu_fleet(
        peak_rps=12.0,
        replica_goodput_rps=3.2,
        gpus_per_replica=2,
        mean_sojourn_s=4.5,
        avg_seq_tokens=4400,
        kv_bytes_per_token=128 * 1024,
        weight_gb_per_replica=64.0,
    ))
```

Combine right-sized pools with [K8s AI Inference Gateway & KV-Cache Routing](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/) and [Tiered KV Cache Offloading (LMCache / Mooncake)](/en/articles/tiered-kv-cache-offloading-lmcache-mooncake-gds/) to absorb cold bursts without stranding HBM.

---

## Frequently Asked Questions (FAQ)

### Q1: Why can't online LLM serving run at 95% utilization like offline training?
Training runs closed-loop steady batches; online serving absorbs stochastic bursty arrivals. As utilization approaches `100%`, queue lengths and `TTFT P99` diverge rapidly. Target `65%–75%` steady-state utilization to preserve burst headroom.

### Q2: When choosing between `TP=2` and `TP=4`, which gives better Goodput per dollar?
As long as `TP=2` fits weights plus required KV pool and clears the `TPOT` SLO, **smaller TP degrees (`2 × TP=2` instead of `1 × TP=4`) usually deliver higher Goodput/$** by cutting collective synchronization overhead and shrinking failure domains.

### Q3: Does switching from BF16 to FP8 change the Roofline ridge point?
Yes. Lower precision cuts weight/KV byte traffic while doubling Tensor Core peak throughput on supported GPUs—recompute the ridge point for your exact kernel precision and re-validate output quality before downsizing capacity.

### Q4: How should you stop rare 64K-context prompts from blowing out the KV pool?
Avoid over-provisioning the entire fleet for `1%` outliers. Isolate `>16K` contexts onto a dedicated long-context pool (or enable tiered DRAM/NVMe KV offloading) paired with explicit admission control.
