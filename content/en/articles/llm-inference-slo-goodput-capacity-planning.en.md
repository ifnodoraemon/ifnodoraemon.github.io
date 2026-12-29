---
title: "Stop Buying GPUs Off Peak tok/s: Size Fleets with Goodput, Roofline & Little's Law"
slug: llm-inference-slo-goodput-capacity-planning
date: 2026-12-29
tag: Capacity Planning
tagClass: tag-cyan
category: Inference Systems
series: llm-inference
seriesOrder: 20
description: "Bragging about peak throughput while users wait 5 seconds is like calling a traffic jam efficient because 20,000 cars are on the highway. Walk through H100 Roofline math, Little's Law KV memory, P/D ratios, and a Python fleet planner."
updated: 2026-12-29
---

## Peak tok/s Looks Great on Slides—Until Launch Day

Capacity decks love showing offline peak output throughput. Then day one hits and users complain about 5-second freezes and stuttering text.

**Measuring throughput without a latency limit is like pointing at a gridlocked highway and bragging how many cars fit on it.**

Only requests that beat both latency promises pay the bills—that metric is **Goodput**:

$$\text{Goodput} = \frac{\#\{\text{req} : \text{TTFT} \le S_{\text{TTFT}} \;\land\; \text{TPOT} \le S_{\text{TPOT}}\}}{\Delta T_{\text{window}}}$$

| Workload | `TTFT P99` | `TPOT P99` | What Hurts First |
|----------|------------|------------|------------------|
| **Live chat / IDE** | `<= 500 ms` | `<= 30 ms` (`>33 tok/s`) | Queues & HBM bandwidth |
| **Agents / RAG** | `<= 1.5 s` | `<= 45 ms` (`>22 tok/s`) | Prefill spikes & cache misses |
| **Offline batch ETL** | Relaxed | Relaxed | Filling Tensor Cores |

```mermaid
flowchart LR
    A["Open-Loop Arrivals (RPS, Lengths)"] --> B["Prefill (Compute-Bound)"]
    A --> C["Decode (Memory-BW-Bound)"]
    B --> D{"TTFT OK?"}
    C --> E{"TPOT OK?"}
    D --> F["Qualified Goodput"]
    E --> F
    F --> G["Little's Law L = λW -> KV Pool & GPU Count"]
```

---

## 1. H100 Roofline Math: Why Decode Spends Its Life Waiting on Memory

Take published **NVIDIA H100 SXM5 (80 GB HBM3)** specs (dense BF16, no sparsity):
- Peak compute: $F_{\text{peak}} = 989\text{ TFLOPS}$
- Peak HBM3 bandwidth: $B_{\text{peak}} = 3.35\text{ TB/s}$

Divide them to get the **ridge point**:

$$I_{\text{ridge}} = \frac{989 \times 10^{12}}{3.35 \times 10^{12}} \approx 295.2\text{ FLOPs/Byte}$$

For a dense BF16 model (`2 Bytes/param`), feeding $N$ tokens in one step hits roughly $N\text{ FLOPs/Byte}$:
- **Prefill (`N = 2048`)**: $2048 \gg 295.2$ — **compute-bound**.
- **Single-user decode (`N = 1`)**: $1 \ll 295.2$ — **starving on memory bandwidth**. You need big concurrent batches just to keep Tensor Cores fed (plus KV reads add even more bytes).

---

## 2. Little's Law: How Much KV Cache Do You Actually Need?

At steady arrival rate $\lambda = 8$ req/s and mean time-in-system $W = 4.5$ s:

$$L = \lambda \cdot W = 8 \times 4.5 = 36\text{ active requests}$$

At `4,000` prompt + `400` output tokens (`4,400` peak-safe slots) and `128 KB/token` BF16 KV cache:
- Steady KV cache: $36 \times 4400 \times 128 \times 1024\text{ Bytes} \approx 20.76\text{ GB}$;
- Under a `2x` traffic burst: **`~41.5 GB` KV alone** (before weights and runtime buffers).

Size **both** ceilings and take the max:
1. **Goodput replicas**: $N_{\text{perf}} = \lceil \lambda_{\text{peak}} / \text{Goodput}_{\text{per-replica}} \rceil$
2. **Memory replicas**: $N_{\text{mem}} = \lceil (M_{\text{weights}} + M_{\text{overhead}} + M_{\text{KV,peak}}) / M_{\text{usable-per-GPU}} \rceil$

Measure `replica_goodput_rps` strictly with an open-loop Poisson benchmark ([SGLang vs vLLM](/en/articles/sglang-vs-vllm-architecture/)).

---

## 3. Prefill / Decode Pool Ratios

When long prefills stall active decoders, split Prefill and Decode pools across fast RDMA/NVLink ([RDMA & RoCEv2](/en/articles/rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless/)). Match pool rates via:

$$\frac{N_P}{N_D} \approx \frac{G_D}{G_P}$$

Long-input RAG/summarization runs **P-heavy** (`2P:1D`–`3P:1D`); long reasoning/coding runs **D-heavy** (`1P:3D`).

---

## 4. Runnable Python GPU Fleet Planner

Keep steady utilization near **`65%–75%`** (queues explode near `100%`) and add `N+1` redundancy:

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
    """Size minimum replicas and GPUs from Goodput, Little's Law, headroom, and redundancy."""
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

Pair with [K8s AI Inference Gateway & LWS](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/) and [Tiered KV Offloading (LMCache / Mooncake)](/en/articles/tiered-kv-cache-offloading-lmcache-mooncake-gds/) so cold spikes spill to RAM/NVMe instead of forcing idle GPUs.

---

## Frequently Asked Questions (FAQ)

### Q1: Why can't live LLM serving run at 95% utilization like offline training?
Training controls its own batch flow. Online traffic bursts randomly; push utilization toward `100%` and queues plus `TTFT P99` shoot straight up. Stay near `65%–75%`.

### Q2: `TP=2` vs `TP=4`—which buys more Goodput per dollar?
If `TP=2` fits memory and meets `TPOT`, **prefer smaller TP (`2 × TP=2` over `1 × TP=4`)**: less collective sync overhead and smaller failure blast radius.

### Q3: Does FP8 or INT4 shift the Roofline ridge point?
Yes—weight and KV byte traffic drops while supported Tensor Core peak doubles. Recompute for your target precision and re-check quality before shrinking the fleet.

### Q4: How do you survive rare 64K-token prompts without doubling HBM everywhere?
Route `>16K` prompts to a dedicated long-context pool (or turn on tiered KV offloading) with strict admission queuing.
