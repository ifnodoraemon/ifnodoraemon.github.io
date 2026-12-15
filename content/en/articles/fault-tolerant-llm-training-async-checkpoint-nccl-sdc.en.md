---
title: "Hyperscale LLM Training Fault Tolerance: Async Checkpointing, NCCL Flight Recorder, and SDC Defense"
slug: fault-tolerant-llm-training-async-checkpoint-nccl-sdc
date: 2026-12-13
tag: Fault Tolerance
tagClass: tag-amber
category: Model Engineering
series: llm-post-training
seriesOrder: 8
description: "First-principles reliability engineering for multi-thousand-GPU training: Young-Daly MTBF math, PyTorch DCP two-stage async in-memory checkpointing, NCCL Flight Recorder deadlock forensics, Xid faults, and Silent Data Corruption."
featured: true
featuredStats:
  - label: Snapshot Stall
    value: < 1.5s D2H Copy
  - label: Hang Forensics
    value: Flight Recorder
  - label: Hardware Defense
    value: Xid & SDC Canary
extraTags:
  - Fault Tolerance
  - Async Checkpointing
  - NCCL Flight Recorder
  - Silent Data Corruption
  - Xid Troubleshooting
---

> [!NOTE] Executive Summary (TL;DR)
> - **Reliability Physics & Young-Daly Math**: At an effective per-GPU operational $\text{MTBF}_{\text{gpu}} = 50,000\text{ h}$, a 16,384-GPU synchronous run collapses to $\text{MTBF}_{\text{cluster}} = \mathbf{3.05\text{ h}}$ (matching Meta's empirical Llama 3 cadence of roughly one interruption every 3 hours). From $\tau^* \approx \sqrt{2CM}$, cutting synchronous snapshot stall $C$ from a `180 s` Lustre flush to a **`1.5 s`** two-stage async D2H copy slashes checkpoint plus rollback waste from **`18.26%`** to **`1.67%`**, reclaiming **> `16.5%` of cluster GPU-hours**.
> - **PyTorch `DCP` Two-Stage Async Snapshots & Peer-RAM Replication**: Under `FSDP2 / ZeRO-3`, a `72B` model across `64` GPUs holds **`18 GB/rank`** (`0.36 s` D2H DMA over `50 GB/s` PCIe Gen5 x16), while a `671B` MoE across `512` GPUs holds **`~21 GB/rank`** (`0.42 s`). Pairing `dcp.async_save` with a mandatory `future.result()` barrier, a dedicated CPU **`gloo` process group**, and cross-rack RDMA Peer-RAM ring replication enables `< 10 s` diskless warm recovery.
> - **NCCL Flight Recorder & Xid / SDC Three-Layer Defense**: Enabling lock-free `TORCH_NCCL_TRACE_BUFFER_SIZE=2000` with timeout dumping deterministically separates **Pre-Enqueue Hangs**, **All-Started Transport Stalls**, and **Collective Desynchronization**. At the bare-metal layer, automated `Xid 48/63/64/74/79/119/120` remediation plus deterministic `~100 ms` FP8/BF16 GEMM SHA-256 canaries, pre-`AllReduce` gradient $L_2$ norm isolation, and Kubernetes `NPD`/DCGM hot-spare auto-restart close the zero-log **Silent Data Corruption (`SDC`)** gap.

## Introduction: Failure as a Normal Operating Mode at 10,000-GPU Scale

Scaling LLM training from 8 GPUs to 16,384 accelerators confronts engineers with an obstacle even harsher than the memory and interconnect walls analyzed in [Distributed LLM Training: ZeRO/FSDP2, TP, Pipeline & Context Parallelism](/en/articles/distributed-llm-training-4d-parallelism-zero-fsdp2-pp-cp/): the **Law of Large Numbers Reliability Cliff**. In a Bulk-Synchronous Parallel (`BSP`) job, one uncorrectable HBM double-bit error, one flapping optical transceiver, or one hung kernel mount stalls all 16,384 GPUs at the next global `AllReduce` barrier.

Frontier training clusters therefore optimize **Effective MFU**—raw hardware utilization multiplied by cluster **Goodput** (Effective Training Time Ratio, `ETTR`):

$$\text{Effective MFU} = \text{Raw MFU} \times \text{Goodput}$$

Even if custom kernels and [Rack-Scale SuperPOD NVL72 and NCCL Collective Architecture](/en/articles/rack-scale-superpod-nvl72-nccl-collectives/) drive `Raw MFU` to `52%`, letting blocking storage flushes, manual hang triage, and frequent rollbacks drag `Goodput` to `65%` halves effective output to `33.8%`. Below we build a production hyperscale fault-tolerance and closed-loop self-healing stack from first principles.

---

## 1. Cluster Reliability Physics & Young-Daly Optimal Checkpoint Math

### 1.1 Series-System Poisson Failure Model and MTBF Collapse

Participating GPUs in synchronous training form a **reliability series system**: any fatal fault on any of the $N$ accelerators (including its amortized share of host CPU, DDR5, NVSwitch, NIC, optics, and power shelf) interrupts the job. Modeling each GPU's operational failures as an independent Poisson process with rate $\lambda_{\text{gpu}} = 1 / \text{MTBF}_{\text{gpu}}$, superposition yields linear hazard scaling:

$$\lambda_{\text{cluster}} = \sum_{i=1}^{N} \lambda_{\text{gpu}} = \frac{N}{\text{MTBF}_{\text{gpu}}} \implies \text{MTBF}_{\text{cluster}} = \frac{\text{MTBF}_{\text{gpu}}}{N}$$

The probability of surviving duration $t$ without interruption decays as $S(t) = \exp(-t / M)$, where $M \equiv \text{MTBF}_{\text{cluster}}$. Using the realistic effective operational $\text{MTBF}_{\text{gpu}} = 50,000\text{ h}$—which matches Meta's 54-day Llama 3 run on 16,384 H100s (419 unexpected interruptions, or ~1 every `3.09 h`)—reliability collapses dramatically with scale:

| Cluster Scale $N$ (GPUs) | $\text{MTBF}_{\text{cluster}}$ (Hours) | $\text{MTBF}_{\text{cluster}}$ (Seconds) | Interruptions / Day | 24h Survival $S(24\text{ h})$ | Operational Regime |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **`64`** (8 nodes) | **`781.3 h`** (`32.6 d`) | `2,812,500 s` | `0.03 / day` | **`96.97%`** | Manual restarts sustain high Goodput |
| **`512`** (64 nodes) | **`97.7 h`** (`4.1 d`) | `351,563 s` | `0.25 / day` | **`78.21%`** | Weekly faults; auto-relaunch scripts needed |
| **`2,048`** (256 nodes) | **`24.4 h`** (`1.0 d`) | `87,891 s` | `0.98 / day` | **`37.42%`** | Daily crashes; sync flushes erode Goodput |
| **`8,192`** (1,024 nodes) | **`6.1 h`** | `21,973 s` | `3.93 / day` | **`1.96%`** | Overnight survival rare; async ckpt mandatory |
| **`16,384`** (2,048 nodes) | **`3.05 h`** | `10,986 s` | `7.86 / day` | **`0.04%`** | Failures are continuous; full auto-healing mandatory |

### 1.2 Deriving the Young-Daly Optimal Checkpoint Equation

Let $M$ denote cluster MTBF, $\tau$ the useful compute interval between checkpoints, $C$ the **synchronous training stall per checkpoint**, and $R$ the **end-to-end recovery time per failure** (detection, teardown, node swap, NCCL re-init, and reload), all in seconds. For $\tau, C, R \ll M$, total wall-clock waste fraction $W(\tau)$ decomposes into three additive terms:
1. **Checkpoint Stall Waste**: $W_{\text{ckpt}} = \frac{C}{\tau + C} \approx \frac{C}{\tau}$;
2. **Rollback Rework Waste**: Poisson interruptions strike uniformly inside a period, discarding $\frac{\tau}{2}$ on average at rate $1/M$, costing $W_{\text{rework}} \approx \frac{\tau}{2M}$;
3. **Recovery Waste**: Fixed downtime $R$ per interruption costs $W_{\text{restart}} \approx \frac{R}{M}$.

Minimizing $W(\tau) \approx \frac{C}{\tau} + \frac{\tau}{2M} + \frac{R}{M}$ via $\frac{dW}{d\tau} = 0$ yields the **Young-Daly Optimal Checkpoint Interval**:

$$\frac{dW}{d\tau} = -\frac{C}{\tau^2} + \frac{1}{2M} = 0 \implies \tau^* \approx \sqrt{2 C M}$$

When $C$ is non-trivial ($C < 2M$), Daly (2006) provides the second-order refinement $\tau_{\text{Daly}}^* = \sqrt{2CM}\left(1 + \frac{1}{3}\sqrt{\frac{C}{2M}} + \frac{1}{9}\frac{C}{2M}\right) - C$. By Renewal-Reward Theory, the exact expected wall time per committed work block $\tau$ is $E[T_{\text{wall}}] = (M + R)(e^{(\tau + C)/M} - 1)$, giving exact Goodput $\tau / E[T_{\text{wall}}]$. Substituting $\tau^* = \sqrt{2CM}$ back into $W(\tau)$ equalizes checkpoint and rollback waste at $\sqrt{C/(2M)}$ each, giving the **first-principles Goodput equation**:

$$\text{Goodput}(\tau^*) \approx 1 - \sqrt{\frac{2C}{M}} - \frac{R}{M}$$

### 1.3 Quantitative Comparison at M = 10,800s (3.0 Hours)

Evaluating $M = 10,800\text{ s}$ across three checkpointing architectures (verified by the Python simulator in Section 3.4):

| Architecture | Stall $C$ | Recovery $R$ | Young $\tau^*$ | Daly $\tau_{\text{Daly}}^*$ | Ckpt+Rework $\sqrt{2C/M}$ | Restart $R/M$ | 1st-Order Goodput | Exact Goodput |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **A. Sync Lustre/GPFS Flush** | `180 s` | `600 s` | **`1,971.8 s`** (`32.9 min`) | `1,853.6 s` | **`18.26%`** | `5.56%` | `76.19%` | `78.48%` |
| **B. Async DCP + Cold Reload** | **`1.5 s`** | `600 s` | **`180.0 s`** (`3.0 min`) | `179.0 s` | **`1.67%`** | `5.56%` | `92.78%` | `93.17%` |
| **C. Async DCP + Peer-RAM Warm** | **`1.5 s`** | **`60 s`** | **`180.0 s`** (`3.0 min`) | `179.0 s` | **`1.67%`** | **`0.56%`** | **`97.78%`** | **`97.80%`** |

Cutting synchronous stall $C$ from `180 s` to **`1.5 s`** shrinks $\tau^*$ from `32.9 min` to **`180 s` (`3.0 min`)** and slashes checkpoint plus rollback waste from **`18.26%`** to **`1.67%`**—reclaiming **`16.59%` (`> 16.5%`) of total cluster GPU-hours** (over **`1.95 million`** GPU-hours saved on a 30-day 16,384-GPU run). Pairing this with Peer-RAM warm recovery ($R = 60\text{ s}$) lifts total Goodput to **`97.78%`**.

---

## 2. Two-Stage Async Distributed Checkpointing (`PyTorch DCP` & Peer-RAM Ring Replication)

Driving $C < 1.5\text{ s}$ decouples GPU step progression from parallel storage I/O by staging shards into pinned DDR5 host DRAM—mirroring the memory-hierarchy offloading pattern in [Tiered KV Cache Offloading with LMCache, Mooncake, and GDS](/en/articles/tiered-kv-cache-offloading-lmcache-mooncake-gds/).

### 2.1 Per-Rank Shard Ledger under `FSDP2 / ZeRO-3` and NUMA Bandwidth Physics

Under BF16 compute + FP32 AdamW, total mixed-precision model state is bounded by **$16\Psi\text{ Bytes}$** ($2\Psi$ BF16 weights, $2\Psi$ gradients, $4\Psi$ FP32 master weights, $8\Psi$ Adam moments; durable snapshots store $12\Psi\text{--}14\Psi$, so $16\Psi$ provides conservative DMA headroom). Under `FSDP2 / ZeRO-3` sharding, each GPU's local snapshot payload stays remarkably small:

- **`72B` Dense Model across `64` GPUs**: Global $16\Psi = 1,152\text{ GB}$ $\to$ **`18.0 GB/rank`**. At `50 GB/s` sustained PCIe Gen5 x16 DMA throughput (64 GB/s theoretical), pure D2H transfer takes:

$$T_{\text{D2H, 72B}} = \frac{18.0\text{ GB}}{50\text{ GB/s}} = \mathbf{0.36\text{ s}}$$

- **`671B` MoE Model across `512` GPUs**: Global $16\Psi = 10,736\text{ GB} \approx 10.74\text{ TB}$ $\to$ **`20.97 GB/rank` (`~21 GB/rank`)**. Pure D2H DMA takes:

$$T_{\text{D2H, 671B}} = \frac{21.0\text{ GB}}{50\text{ GB/s}} = \mathbf{0.42\text{ s}}$$

**8-GPU Host NUMA Check**: Dual-socket 8× H100/H200 nodes attach 4 GPUs per socket, backed by `300–400 GB/s` per-socket DDR5 write bandwidth and `2 TB` DRAM. Four GPUs writing `4 × 50 = 200 GB/s < 300 GB/s` avoid memory-controller saturation, and a full node snapshot uses `8 × 21 = 168 GB` (`8.4%` of host RAM). Including `state_dict` collation and CUDA event sync, **Stage 1 finishes reliably in `< 1.5 s`**.

### 2.2 Dissecting `torch.distributed.checkpoint.async_save` and Peer-RAM Ring Replication

PyTorch **`torch.distributed.checkpoint` (`DCP`)** writes sharded `.distcp` files natively in parallel and supports topology-agnostic resharding upon elastic restarts:

```mermaid
flowchart LR
    subgraph MainLoop["Main Training Loop (GPU Compute Stream)"]
        StepT["Step t: Forward + Backward + Optimizer"]
        Stage1["Stage 1: Synchronous D2H Copy<br/>GPU Shards to Pinned Host RAM<br/>Stall Duration sub-1.5s"]
        StepT1["Step t+1: Unblocked Execution<br/>Forward + Backward + Optimizer"]
        Barrier["Pre-Snapshot Gate<br/>Await prev_future.result()"]
        StepT --> Stage1
        Stage1 -->|"Returns Future"| StepT1
        StepT1 --> Barrier
    end

    subgraph AsyncBG["Stage 2: Background Thread/Process (CPU gloo PG)"]
        Plan["DCP Plan & Metadata Sync<br/>Over gloo_pg, Zero NCCL Contention"]
        DiskWrite["Parallel Sharded .distcp Flush<br/>Lustre / GPFS / Object Storage"]
        PeerRDMA["Cross-Rack RDMA Peer-RAM Ring<br/>Node r Writes Node r+1 Host DRAM<br/>sub-0.5s Copy, sub-10s Warm Recovery"]
        Commit["Atomic .metadata & LATEST Commit<br/>Promote Snapshot Generation k"]
        Plan --> DiskWrite
        Plan --> PeerRDMA
        DiskWrite --> Commit
        PeerRDMA --> Commit
    end

    Stage1 -.->|"Handoff Pinned Host Buffer"| Plan
    Commit -.->|"Future Ready"| Barrier
```

- **Stage 1 (Synchronous Pinned Host Staging)**: After `optimizer.step()` on Iteration $t$, `dcp.async_save` copies local `FSDP2` `DTensor` shards into pre-allocated pinned host RAM over a dedicated CUDA copy stream. Once D2H completes (`< 1.5 s`), it returns a `Future` and immediately unblocks Iteration $t+1$.
- **Stage 2 (Background Persistence & RDMA Peer-RAM Ring)**: A background worker thread or spawned process (`AsyncCheckpointerType.PROCESS` in PyTorch 2.5+ eliminates GIL contention) coordinates `.metadata` via `gloo` and flushes `.distcp` shards. Because flushing `10.74 TB` to shared Lustre (`50–200 GB/s`) takes `60–200 s` and cold reloads take 5–10 minutes, hyperscale systems (Gemini, TorchFT, ByteCheckpoint) add **Peer-RAM Ring Replication**: each node $r$ RDMA-writes (`IBV_WR_RDMA_WRITE`) its `168 GB` host snapshot over 8× `400Gb/s` IB/RoCE NICs (`400 GB/s` node egress) to a peer node $(r + k) \bmod M$ in a **distinct rack/ToR failure domain** in **`< 0.5 s`**. Upon single-node failure, a hot-spare hydrates weights over RDMA in **`< 10 s`**, while cold flushes to S3/Lustre run on a relaxed 15–30 minute cadence.

### 2.3 Production `FSDP2` Wrapper and Three Concurrency Invariants

```python
from concurrent.futures import Future
from datetime import timedelta
import os
from typing import Any
import torch
import torch.distributed as dist
import torch.distributed.checkpoint as dcp
from torch.distributed.checkpoint.state_dict import StateDictOptions, get_state_dict, set_state_dict
from torch.distributed.checkpoint.stateful import Stateful


class TrainingAppState(Stateful):
    """Unified FSDP2 state bundle: sharded weights, Adam states, cursor, and RNGs."""

    def __init__(self, model: torch.nn.Module, optimizer: torch.optim.Optimizer,
                 step: int, cursor: dict[str, int]) -> None:
        self.model, self.optimizer, self.step, self.cursor = model, optimizer, step, cursor

    def state_dict(self) -> dict[str, Any]:
        model_sd, optim_sd = get_state_dict(
            self.model, self.optimizer,
            options=StateDictOptions(full_state_dict=False, cpu_offload=False),
        )
        return {
            "model": model_sd, "optimizer": optim_sd, "step": self.step,
            "cursor": self.cursor, "rng_cpu": torch.get_rng_state(),
            "rng_cuda": torch.cuda.get_rng_state(),
        }

    def load_state_dict(self, state_dict: dict[str, Any]) -> None:
        set_state_dict(
            self.model, self.optimizer,
            model_state_dict=state_dict["model"], optim_state_dict=state_dict["optimizer"],
            options=StateDictOptions(full_state_dict=False),
        )
        self.step = int(state_dict["step"])
        self.cursor.update(state_dict["cursor"])
        torch.set_rng_state(state_dict["rng_cpu"])
        torch.cuda.set_rng_state(state_dict["rng_cuda"])


class AsyncCheckpointManager:
    def __init__(self, ckpt_root: str) -> None:
        self.ckpt_root = ckpt_root
        # Invariant 2: Dedicated CPU gloo PG; NEVER share the training NCCL group!
        self.gloo_pg = dist.new_group(backend="gloo", timeout=timedelta(minutes=15))
        self._pending_future: Future[Any] | None = None
        self._pending_step: int | None = None

    def wait_for_pending(self) -> None:
        """Invariant 1: Always await prior Future before starting the next async_save."""
        if self._pending_future is None:
            return
        self._pending_future.result()  # Propagate background I/O exceptions
        dist.barrier(group=self.gloo_pg)
        if dist.get_rank() == 0:
            tmp = os.path.join(self.ckpt_root, "LATEST.tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(f"step_{self._pending_step:08d}\n")
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, os.path.join(self.ckpt_root, "LATEST"))  # Invariant 3: Atomic commit
        dist.barrier(group=self.gloo_pg)
        self._pending_future, self._pending_step = None, None

    def save_async(self, app_state: TrainingAppState, step: int) -> None:
        self.wait_for_pending()
        writer = dcp.FileSystemWriter(path=os.path.join(self.ckpt_root, f"step_{step:08d}"), thread_count=8)
        self._pending_future = dcp.async_save(
            state_dict={"app": app_state}, storage_writer=writer, process_group=self.gloo_pg
        )
        self._pending_step = step
```

Enforce these three non-negotiable invariants in production:
1. **Mandatory `future.result()` Backpressure Barrier**: Overlapping two `async_save` calls either races on the reused pinned host buffer (silent checkpoint corruption) or doubles host pinned RAM (`336 GB/node`), invoking the Linux `OOM Killer`.
2. **Dedicated CPU `gloo` Process Group**: DCP Stage 2 runs collective metadata barriers (`all_gather_object`, `barrier`). Passing the active GPU `NCCL` communicator interleaves background barriers with Step $t+1$ `AllReduce` kernels, triggering cross-rank order inversions and instant NCCL deadlocks.
3. **Atomic Generation Commit & RNG Continuity**: Switch `LATEST` via POSIX `os.replace` only after all ranks clear `future.result()`, and include DataLoader cursors plus CPU/CUDA RNG states to guarantee smooth post-recovery loss curves.

---

## 3. 10,000-GPU Hang Forensics: Inside `NCCL Flight Recorder`

### 3.1 Why `WorkNCCL` Timeout Errors Blame 99.99% Innocent Victims

When Rank 4,173 stalls inside a hung NFS DataLoader `read()` or local `Xid` *before* entering `AllReduce` #8,421, the other **16,383 healthy ranks** enqueue `WorkNCCL(SeqNum=8421)` on time and block waiting. Ten minutes later, all 16,383 healthy nodes throw `RuntimeError: Watchdog caught collective operation timeout`, whereas Rank 4,173—having never entered NCCL—emits no timeout error at all. Cordoning whichever node logged first quarantines healthy hardware while leaving the real culprit running.

### 3.2 Enabling `NCCL Flight Recorder` in Production

PyTorch 2.4+ embeds **`NCCL Flight Recorder`** inside `c10d::ProcessGroupNCCL`: a lock-free host-RAM ring buffer (`< 1 MB`, zero steady-state disk or network overhead) logging recent collective and P2P metadata, automatically dumped on watchdog timeout or heartbeat failure:

```bash
export TORCH_NCCL_TRACE_BUFFER_SIZE=2000          # Retain last 2,000 collective/P2P ops per rank (0 = off)
export TORCH_NCCL_DUMP_ON_TIMEOUT=1               # Auto-dump ring buffer to disk upon Watchdog timeout
export TORCH_NCCL_TRACE_CPP_STACK=1               # Capture C++/Python enqueue stacks (toggle for desync debug)
export TORCH_NCCL_HEARTBEAT_TIMEOUT_SEC=300       # Watchdog heartbeat monitor (default 480s) for wedged driver calls
export TORCH_NCCL_DEBUG_INFO_TEMP_FILE="/var/log/nccl_flight_recorder/nccl_trace_rank_"
```

Each ring-buffer entry captures `pg_name` (`dp_shard`/`tp`/`pp`/`cp`/`ep`), monotonic `collective_seq_id`, `op_type`, `dtype`, `input_sizes`, and CUDA-event-tracked `state` (`scheduled` $\to$ `started` $\to$ `completed`).

### 3.3 The Three Canonical Hang Archetypes and Triage Matrix

Comparing all ranks in a `pg_name` at `max_seq_id = K` deterministically classifies every hang into one of three archetypes:

| Hang Archetype | Flight Recorder Multi-Rank Fingerprint | Root Cause | Remediation |
| :--- | :--- | :--- | :--- |
| **1. Missing Rank Entry<br/>(Pre-Enqueue Hang)** | Majority reached `seq_id = K` (`started`), while culprit rank(s) $r^*$ stopped at `K-1` (`completed`), never enqueuing `K` | **Exact culprit isolated to** Rank $r^*$: blocked on CPU/DataLoader I/O, Python lock, slow local kernel, or local GPU `Xid` | **Ignore healthy timeout victims.** Grab `py-spy`, `/proc/<pid>/stack`, and `dmesg` exclusively on $r^*$'s host; cordon single bad node |
| **2. All-Started Transport Stall** | Every rank enqueued identical `(op_type, dtype, input_sizes)` at `seq_id = K`, all stuck in `started` | Mid-flight fabric/kernel stall: IB/RoCE link flap, optical BER spike, PFC pause storm, NVLink `Xid 74`, or GPU hang | Correlate Ring/Tree neighbors with `perfquery`, RoCE PFC counters, and `Xid`s per [InfiniBand Deployment & NCCL Tuning](/en/articles/infiniband-production-deployment-opensm-ofed-nccl-tuning/) and [NVL72 Collectives](/en/articles/rack-scale-superpod-nvl72-nccl-collectives/) |
| **3. Collective Desynchronization** | All ranks reached `seq_id = K`, but `(op_type, dtype, input_sizes)` diverge across ranks | **Deterministic software bug**: dynamic rollout mismatch in [Distributed RL Post-Training with verl](/en/articles/distributed-rl-post-training-verl-colocation/), uneven MoE branch, or uncoordinated `NaN` step skip | **NEVER cordon hardware.** Diff `TORCH_NCCL_TRACE_CPP_STACK=1` stacks between majority and outlier groups to patch branching logic |

### 3.4 Complete Runnable Python Toolkit: Young-Daly Simulator & Flight Recorder Analyzer

This standalone standard-library script reproduces Section 1.3's Goodput math, classifies all three Flight Recorder hang archetypes, and executes Section 4.3's robust MAD gradient outlier isolation:

```python
#!/usr/bin/env python3
"""Young-Daly Simulator + NCCL Flight Recorder Triage + SDC MAD Detector (stdlib only)."""

from __future__ import annotations
from collections import Counter, defaultdict
from dataclasses import dataclass
import math
import statistics
from typing import Any


@dataclass(frozen=True)
class CheckpointProfile:
    name: str
    stall_sec: float      # C: synchronous stall per checkpoint (s)
    recovery_sec: float   # R: end-to-end failure recovery latency (s)


def young_daly_analysis(mtbf_sec: float, p: CheckpointProfile) -> dict[str, float]:
    c, r = p.stall_sec, p.recovery_sec
    tau_y = math.sqrt(2.0 * c * mtbf_sec)
    ratio = c / (2.0 * mtbf_sec)
    tau_d = tau_y * (1.0 + (1.0 / 3.0) * math.sqrt(ratio) + (1.0 / 9.0) * ratio) - c
    ckpt_rework = math.sqrt(2.0 * c / mtbf_sec)
    restart = r / mtbf_sec
    exact_gp = tau_d / ((mtbf_sec + r) * (math.exp((tau_d + c) / mtbf_sec) - 1.0))
    return {
        "tau_young": tau_y, "tau_daly": tau_d,
        "ckpt_rework_pct": ckpt_rework * 100.0,
        "goodput_1st_pct": (1.0 - ckpt_rework - restart) * 100.0,
        "goodput_exact_pct": exact_gp * 100.0,
    }


@dataclass
class TriageVerdict:
    archetype: str
    max_seq_id: int
    culprit_ranks: list[int]
    summary: str


def triage_flight_recorder(rank_traces: dict[int, list[dict[str, Any]]], pg_name: str) -> TriageVerdict:
    latest: dict[int, dict[str, Any] | None] = {}
    for rank, entries in sorted(rank_traces.items()):
        pg_e = [e for e in entries if e.get("pg_name") == pg_name]
        latest[rank] = max(pg_e, key=lambda e: e["collective_seq_id"]) if pg_e else None

    seqs = [e["collective_seq_id"] for e in latest.values() if e is not None]
    if not seqs:
        return TriageVerdict("NO_DATA", -1, [], "No records for target PG.")
    max_seq = max(seqs)
    at_max = {r: e for r, e in latest.items() if e is not None and e["collective_seq_id"] == max_seq}
    lagging = [r for r in latest if r not in at_max]

    # Archetype 1: Missing Rank Entry (Pre-Enqueue Hang)
    if lagging:
        return TriageVerdict(
            "MISSING_RANK_PRE_ENQUEUE", max_seq, lagging,
            f"{len(at_max)} ranks at seq={max_seq}; lagging culprit(s): {lagging}"
        )
    if all(e.get("state") == "completed" for e in at_max.values()):
        return TriageVerdict("HEALTHY_NO_HANG", max_seq, [], "All ranks completed max seq.")

    # Archetype 3: Collective Desynchronization (op_type / dtype / shape split)
    sigs: dict[tuple[Any, ...], list[int]] = defaultdict(list)
    for r, e in at_max.items():
        sig = (e.get("op_type"), e.get("dtype", "bf16"), tuple(tuple(s) for s in e.get("input_sizes", [])))
        sigs[sig].append(r)
    if len(sigs) > 1:
        maj = max(sigs.items(), key=lambda kv: len(kv[1]))[0]
        outliers = sorted(r for s, rs in sigs.items() if s != maj for r in rs)
        return TriageVerdict("COLLECTIVE_DESYNC", max_seq, outliers, f"Signature split: {dict(sigs)}")

    # Archetype 2: All-Started Transport Stall
    states = Counter(e.get("state") for e in at_max.values())
    return TriageVerdict(
        "ALL_STARTED_TRANSPORT_STALL", max_seq, [],
        f"All {len(at_max)} ranks matched at seq={max_seq}, states={dict(states)}"
    )


def detect_sdc_outliers(grad_norms: dict[int, float], z_thresh: float = 10.0) -> list[tuple[int, float, float]]:
    vals = list(grad_norms.values())
    med = statistics.median(vals)
    mad = statistics.median([abs(v - med) for v in vals])
    scale = 1.4826 * mad if mad > 1e-12 else 1e-12
    out = []
    for r, v in sorted(grad_norms.items()):
        z = float("inf") if not math.isfinite(v) else abs(v - med) / scale
        if z > z_thresh:
            out.append((r, v, z))
    return out


if __name__ == "__main__":
    for p in [
        CheckpointProfile("Sync Lustre (C=180s, R=600s)", 180.0, 600.0),
        CheckpointProfile("Async DCP + Cold (C=1.5s, R=600s)", 1.5, 600.0),
        CheckpointProfile("Async DCP + Peer-RAM (C=1.5s, R=60s)", 1.5, 60.0),
    ]:
        res = young_daly_analysis(10_800.0, p)
        print(f"{p.name:37s} | tau*={res['tau_young']:6.1f}s | Waste={res['ckpt_rework_pct']:5.2f}% | GP={res['goodput_1st_pct']:5.2f}%")

    mk = lambda seq, st="started", sh=(4096, 8192): {
        "pg_name": "dp_shard", "collective_seq_id": seq, "op_type": "ALLREDUCE", "input_sizes": [list(sh)], "state": st
    }
    t1 = {r: [mk(8420, "completed"), mk(8421)] for r in range(8)}; t1[5] = [mk(8420, "completed")]
    t2 = {r: [mk(8421)] for r in range(8)}
    t3 = {r: [mk(8421)] for r in range(8)}; t3[7] = [mk(8421, sh=(2048, 8192))]
    for idx, t in enumerate([t1, t2, t3], 1):
        print(f"[Case {idx}]", triage_flight_recorder(t, "dp_shard"))

    norms = {r: 1.15 + (r % 5) * 0.02 for r in range(64)}; norms[42] = 47.8
    print("[SDC]", detect_sdc_outliers(norms))
```

---

## 4. NVIDIA Bare-Metal Hardware Fault Taxonomy (`Xid`) & Silent Data Corruption (`SDC`) Defense

### 4.1 Production NVIDIA `Xid` Diagnostic & Automated Remediation Matrix

Kernel `dmesg` (`NVRM: Xid (PCI:0000:xx:00): <Code>`) and DCGM telemetry require differentiated control-plane actions aligned with [NVIDIA GPU Package Architecture](/en/articles/nvidia-gpu-package-architecture/):

| `Xid` | Official Event | Physical Root Cause | Automated Remediation |
| :---: | :--- | :--- | :--- |
| **`Xid 48`** | Double-Bit ECC Error (`DBE`) | Uncorrectable multi-bit flip in HBM3/SRAM; active CUDA contexts invalidated | Kill job immediately; `DCGM_FI_DEV_ROW_REMAP_PENDING == 1`; reset GPU / reboot to activate row remapping, pass DCGM Level-3 diag, return to pool |
| **`Xid 63`** | ECC Page Retirement / Row Remapping Event | Bad HBM page/row successfully recorded into InfoROM (after `Xid 48` or heavy SBEs) | Gracefully drain node at next checkpoint boundary, reset GPU to activate remapping, audit cumulative remapped rows |
| **`Xid 64`** | ECC Page Retirement / Row Remapping **Failure** | **Permanent hardware failure**: InfoROM row-remapping table full or write failed (`DCGM_FI_DEV_ROW_REMAP_FAILURE == 1`) | **Immediate permanent cordon + taint (`gpu-health=rma:NoSchedule`)**; block auto-return and file automated **RMA** ticket |
| **`Xid 74`** | NVLink Error | NVLink training failure, replay/CRC threshold exceeded, or NVSwitch port drop; wedges intra-node `TP/FSDP2` | Kill job and cordon node; inspect `nvidia-smi nvlink -e` and `nvidia-fabricmanager`; attempt link/node reset; RMA on recurrence |
| **`Xid 79`** | GPU Has Fallen Off the Bus | PCIe link lost completely (voltage transient, thermal trip, slot fault, or firmware wedge); `nvidia-smi` hangs | **Immediate cordon** (soft reset useless); trigger out-of-band **BMC / IPMI / Redfish cold power cycle**; require DCGM Level-3/4 burn-in; RMA on repeat |
| **`Xid 119` / `120`** | GSP RPC Timeout (`119`) / GSP Firmware Error (`120`) | Hopper/Blackwell on-die RISC-V **GSP** firmware timeout or crash breaking control path | Cordon node, collect `nvidia-bug-report.sh` (with GSP dump), reboot, audit driver/GSP errata; RMA if persistent on single GPU |

> [!WARNING] Critical SRE Red Line: Never Auto-Cordon Blindly on `Xid 13` or `Xid 31`
> `Xid 13` (Graphics Engine Exception) and `Xid 31` (MMU Page Fault) are predominantly triggered by **user-space Triton/CUDA out-of-bounds memory accesses**. Auto-cordoning on `Xid 31` lets one buggy job taint and drain an entire 10,000-GPU fleet in 20 minutes! Suspect hardware only when a single physical GPU triggers them repeatedly across unrelated healthy jobs.

### 4.2 Silent Data Corruption (`SDC`): The Zero-Log Training Poison

While HBM3 and L2 SRAM use SECDED ECC (raising `Xid 48`), **SM combinatorial compute datapaths**—FP8/BF16 Tensor Core MAC arrays, pipeline latches under marginal low-voltage (`Vmin`) timing during steep $dI/dt$ current transients, and internal muxes—lack end-to-end ECC. Roughly one in several thousand accelerators develops intermittent "mercurial core" bit-flips with **zero `Xid` logs, zero ECC errors, and 100% healthy `nvidia-smi` status**. Through `AllReduce`, one corrupted exponent or mantissa bit poisons all 16,384 replicas within a millisecond, causing inexplicable loss spikes or silent convergence drift.

### 4.3 Three-Layer SDC Defense & Kubernetes Closed-Loop Self-Healing

```mermaid
flowchart TD
    subgraph L1["Layer 1: Deterministic Tensor Core Canary (Every 15-30 min, ~100 ms)"]
        Canary["Fixed-Seed Deterministic FP8 / BF16 GEMM Battery<br/>Includes Idle-to-Full-TDP dI/dt Voltage Droop Stress"]
        Hash["Raw Output SHA-256 Digest<br/>AllGather 32B Fleet Majority Consensus Vote"]
        Canary --> Hash
    end

    subgraph L2["Layer 2: Pre-AllReduce Per-Rank Gradient Isolation (16B/rank/step)"]
        GradStat["Before AllReduce: Local L2 Norm, Max Abs,<br/>NaN/Inf Flag, and Excess Kurtosis"]
        MAD["Cross-DP Robust MAD Z-Score Filter<br/>Abort Optimizer Step Before Poisoning Weights"]
        GradStat --> MAD
    end

    subgraph L3["Layer 3: Kubernetes Control-Plane Closed-Loop Self-Healing"]
        NPD["Node Problem Detector (dmesg Xid)<br/>+ DCGM Exporter (ROW_REMAP / NVLink CRC)"]
        Ctrl["Cluster Health Controller State Machine<br/>Xid 64 -> Permanent RMA; Xid 48/74/79 -> Drain & Reset"]
        HotSpare["2%-5% Pre-Warmed Hot-Spare Node Pool<br/>Pre-Certified by SDC Canary & NCCL Test"]
        Gang["Gang Scheduling + Elastic Job Controller<br/>Hydrate Weights via Peer-RAM RDMA in sub-10s"]
        NPD --> Ctrl
        Ctrl -->|"Quarantine Faulty Node & Swap Spare"| HotSpare
        HotSpare --> Gang
    end

    Hash -->|"Digest Deviates from Consensus -> Quarantine"| Ctrl
    MAD -->|"Single-Rank Outlier Exceeds 10x MAD -> Targeted Canary"| Canary
```

1. **Layer 1: Deterministic Fixed-Seed FP8/BF16 GEMM SHA-256 Canary (`~100 ms`)**
   Run at node pre-flight and every 15–30 minutes between checkpoints (`< 0.01%` amortized overhead). Under `torch.use_deterministic_algorithms(True)`, every GPU executes identical fixed-seed GEMM bursts (inducing idle-to-full-TDP $dI/dt$ stress) and `AllGather`s its 32-byte `SHA-256` digest; any deviation from cluster majority immediately quarantines the node:

```python
import hashlib
import torch
import torch.distributed as dist


@torch.no_grad()
def run_sdc_gemm_canary(device: torch.device, dim: int = 4096) -> str:
    """~100 ms deterministic BF16 Tensor Core GEMM SHA-256 canary micro-test."""
    prev = torch.are_deterministic_algorithms_enabled()
    torch.use_deterministic_algorithms(True)
    try:
        gen = torch.Generator(device=device).manual_seed(20261213)
        a = torch.randn((dim, dim), generator=gen, device=device, dtype=torch.bfloat16)
        b = torch.randn((dim, dim), generator=gen, device=device, dtype=torch.bfloat16)
        acc = torch.zeros((dim, dim), device=device, dtype=torch.float32)
        for _ in range(8):  # Steep dI/dt current droop stress
            acc.add_(torch.matmul(a, b).float())
        torch.cuda.synchronize(device)
        return hashlib.sha256(acc.cpu().numpy().tobytes()).hexdigest()
    finally:
        torch.use_deterministic_algorithms(prev)


def find_canary_outliers(pg: dist.ProcessGroup, digest: str) -> list[int]:
    gathered: list[str] = [""] * dist.get_world_size(pg)
    dist.all_gather_object(gathered, digest, group=pg)
    majority = max(set(gathered), key=gathered.count)
    return [r for r, d in enumerate(gathered) if d != majority]
```

2. **Layer 2: Pre-`AllReduce` Per-Rank Gradient $L_2$ Norm & Kurtosis Isolation**
   Before gradient synchronization, every rank gathers a 16-byte tuple ($\lVert g_r \rVert_2$, $\max(\lvert g_r \rvert)$, `NaN/Inf` flag, excess kurtosis—only `256 KB` across 16,384 GPUs). If a single rank $r^*$ exceeds **$10\sigma_{\text{MAD}}$** while $N-1$ peers remain smooth, abort `optimizer.step()` before poisoning global weights, run a targeted Layer-1 canary on $r^*$, and roll back to Peer-RAM upon confirmation.
3. **Layer 3: Kubernetes `NPD` + `DCGM` + Hot-Spare Elastic Auto-Restart**
   DaemonSets run `NPD` (`dmesg` `Xid` / IB `LinkDown`) and `DCGM Exporter` (`DCGM_FI_DEV_ROW_REMAP_PENDING`, `DCGM_FI_DEV_ROW_REMAP_FAILURE`, `DCGM_FI_DEV_XID_ERRORS`), driving automated taints, GPU resets, or Redfish power cycles. A **`2%–5%`** pre-warmed Hot-Spare Pool paired with [Kubernetes Scheduling Framework Custom Plugins & Gang Scheduling](/en/articles/k8s-scheduling-framework-custom-plugin-gang-scheduling/) and `torchrun` / elastic job controllers swaps in certified nodes and hydrates Peer-RAM shards automatically within a minute.

---

## Frequently Asked Questions (FAQ)

### Q1: Why shouldn't `TORCH_NCCL_TRACE_CPP_STACK=1` stay enabled 24/7 across 16,384 GPUs?
**A:** `TORCH_NCCL_TRACE_BUFFER_SIZE=2000` logs compact metadata in lock-free host memory at `< 0.1%` overhead and should stay enabled **24/7**. By contrast, `TORCH_NCCL_TRACE_CPP_STACK=1` unwinds C++/Python stacks on the host CPU on *every* collective enqueue. In high-frequency `TP` jobs issuing thousands of `AllGather`/`ReduceScatter` calls per step, continuous unwinding inflates host dispatch latency and creates GPU bubbles that cut `Raw MFU`. Enable `TRACE_BUFFER_SIZE=2000` + `DUMP_ON_TIMEOUT=1` permanently, and turn on `TRACE_CPP_STACK=1` selectively when triage flags `COLLECTIVE_DESYNC`.

### Q2: What happens if Stage 2 storage persistence exceeds Young-Daly τ* = 180s, and how do we decouple tiers?
**A:** Because Invariant 1 awaits `prev_future.result()` before the next `async_save`, a `240 s` Lustre write at a `180 s` cadence stalls the training loop for an extra `60 s`—degrading effective stall $C$ back to `61.5 s`. Solve this via **two-tier cadence decoupling**: run 3-minute snapshots strictly into **pinned host RAM + cross-rack RDMA Peer-RAM rings** (Stage 1 `< 1.5 s`, Stage 2 `< 0.5 s`, zero backpressure), while flushing durable `.distcp` snapshots to Lustre/S3 every `15–30 min` for datacenter-level durability.

### Q3: How can we distinguish a dirty data outlier or FP8 overflow from hardware SDC during a sudden loss spike?
**A:** Never quarantine a GPU on a single spike. First, inspect Pre-`AllReduce` local stats to identify the outlier rank and microbatch ID. Second, perform **cross-rank deterministic replay** on a healthy spare GPU with identical weights—if the spare reproduces the spike or `NaN`, it is dirty data or FP8 scaling overflow (skip the batch). Third, if the spare is smooth and `run_sdc_gemm_canary` fails consensus on the suspect GPU, hardware SDC is proven conclusively; cordon and replace immediately.

### Q4: In Peer-RAM ring replication, what if an entire rack ToR switch or power shelf fails simultaneously?
**A:** Never map replicas to logical neighbors (`Node r -> Node r+1`), which usually share a physical rack or NVL72 cabinet. Production controllers read physical failure-domain topology (`topology.kubernetes.io/rack`, IB Leaf LID, PDU circuit) and RDMA-mirror shards across Spine switches to a partner on a **distinct rack, ToR switch, and power bus**. Clusters needing dual-rack fault tolerance layer lightweight cross-rack erasure coding (`RS(4, 2)`) atop the 15–30 minute object-store archival floor.
