---
title: "SGLang vs vLLM: Prefix Caching, Structured Outputs, and Reproducible Evaluation"
slug: sglang-vs-vllm-architecture
date: 2026-09-18
tag: Engine Architecture
tagClass: tag-cyan
category: Inference Systems
series: llm-inference
seriesOrder: 18
description: "Deep technical comparison of vLLM V1 (EngineCore, unified token budget, Piecewise CUDA Graph) and SGLang (RadixCache, zero-overhead overlap scheduler, Jump-Forward) with an open-loop Poisson benchmark script."
featured: true
featuredStats:
  - label: Engines
    value: 2
  - label: Cache Mechanisms
    value: APC / Radix
  - label: Evaluation
    value: Reproducible
updated: 2026-12-29
---

## 1. Core Architectural Paths

Both **vLLM (V1 architecture)** and **SGLang** support continuous batching, chunked prefill, prefix caching, speculative decoding, and constrained outputs, yet they optimize around subtly different scheduling philosophies:

- **vLLM V1**: prioritizes **broad ecosystem portability and clean execution isolation**. It decouples API servers from `EngineCore`, replaces separate prefill/decode queues with a **unified flat token-budget scheduler**, indexes KV blocks via **chained-hash APC (Automatic Prefix Caching)**, and compiles **Piecewise CUDA Graphs** around dynamic attention kernels.
- **SGLang**: prioritizes **heavy prefix reuse and minimal CPU dispatch overhead**. It pairs **RadixAttention (compressed radix tree KV reuse)** with cache-aware `sglang-router`, a **Zero-Overhead Overlap Scheduler** (overlapping CPU batching with GPU execution), and **Jump-Forward decoding** inside constrained generation.

```mermaid
flowchart TB
    subgraph VLLM["vLLM V1 Architecture"]
        VA["API Server (Tokenizer / Detokenizer)"] --> VB["EngineCore (Isolated Process / ZMQ)"]
        VB --> VC["Unified Token-Budget Scheduler"]
        VC --> VD["Chained-Hash Block Table (APC)"]
        VD --> VE["Piecewise CUDA Graph Execution"]
    end
    subgraph SGLANG["SGLang Architecture"]
        SA["sglang-router (Cache-Aware Tree Router)"] --> SB["Overlap Scheduler (CPU Lookahead)"]
        SB --> SC["RadixCache (LRU Prefix Trie)"]
        SC --> SD["XGrammar / Jump-Forward Decoding"]
        SD --> SE["CudaGraphRunner + FlashInfer"]
    end
```

## 2. Prefix Reuse Internals: Chained-Hash APC vs RadixCache

Both engines manage non-contiguous physical **paged KV blocks**, yet diverge in index topology and eviction behavior:

| Dimension | vLLM V1 APC (Chained-Hash Table) | SGLang RadixCache (Compressed Trie) |
|-----------|----------------------------------|-------------------------------------|
| **Index structure** | Fixed-size block (`e.g., 16 tokens`) hash chain: `hash(parent_hash, block_tokens)` | Compressed radix trie with variable-length edges split/merged dynamically on shared prefixes |
| **Match granularity** | Block-aligned boundaries; partial trailing blocks are not shared | Arbitrary token-prefix matching (backed by paged KV slots); agile for short branching prompts |
| **Eviction policy** | Reference-counted LRU queue of free blocks | LRU eviction starting from **zero-ref leaves**, naturally preserving high-fanout root prefixes |
| **Multi-replica routing** | Relies on upstream gateway (e.g., prefix-aware router) | Ships native `sglang-router` with approximate trie affinity and load fallback |
| **Lookup profile** | $O(L / B)$ hash lookups, trivially parallelized | Depth scales with branch points; requires careful locking under extreme fork churn |

> **Operational reminder**: Regardless of engine choice, placing dynamic timestamps, random `request_id` values, or reshuffled tool schemas at the top of a system prompt drops prefix hit rates from `80%+` straight to `0%`. See [vLLM Production Serving Guide](/en/articles/vllm-serving-guide/) and [PagedAttention Internals](/en/articles/pagedattention-memory-virtualization/).

## 3. Scheduler Overhead: `EngineCore` Isolation vs Overlap Scheduling

At high concurrency with short generations, **Python-side scheduling, metadata packing, and sampling prep easily outlast the GPU decode kernel**, creating utilization bubbles.

1. **vLLM V1 approach**:
   - **Process isolation**: keeps HTTP parsing, tokenization, and SSE streaming out of `EngineCore` to avoid GIL contention inside the hot loop.
   - **Flat token budget**: schedules prefill and decode tokens together under `max_num_batched_tokens`, preventing long incoming prompts from spiking decode TPOT across existing users.
   - **Piecewise CUDA Graphs**: captures norms, projections, RoPE, and MLP/MoE blocks while leaving variable-length attention eager—retaining dynamic batching without sacrificing graph launch savings.
2. **SGLang approach**:
   - **Zero-Overhead Overlap Scheduler**: prepares batch metadata, radix lookups, and host-to-device copies for step $t+1$ on the CPU while the GPU executes step $t$.
   - **Cache-aware ordering**: prioritizes waiting requests with the longest matched prefix (LPM heuristic) to cut redundant prefill compute during traffic bursts—paired with anti-starvation guards for cold requests.

## 4. Structured Outputs & Jump-Forward Acceleration

Both engines integrate **XGrammar** (compiled pushdown/FSM bitmasks masking illegal tokens to $-\infty$ before sampling; see [Structured Output & Constrained Decoding with XGrammar](/en/articles/structured-output-constrained-decoding-xgrammar-fsm/)).

SGLang additionally emphasizes **Jump-Forward decoding**: when a JSON schema dictates deterministic boilerplate spans such as `{"status": "` or `", "score": `, the engine skips single-token autoregressive steps and injects the deterministic segment in one prefill step. Always verify tokenizer boundary alignment when benchmarking verbose schemas.

## 5. Minimal Serving Baselines

Always verify CLI flags against the exact release tag in production rather than copying older minor-version scripts:

```bash
# vLLM (V1 baseline)
python3 -m vllm.entrypoints.openai.api_server \
  --model Qwen/Qwen4-35B-A3B \
  --enable-prefix-caching \
  --enable-chunked-prefill \
  --max-num-batched-tokens 8192 \
  --port 8000

# SGLang (RadixAttention + FlashInfer baseline)
python3 -m sglang.launch_server \
  --model-path Qwen/Qwen4-35B-A3B \
  --attention-backend flashinfer \
  --port 30000
```

For multi-replica routing across nodes, pair either engine with a KV-aware gateway as detailed in [K8s AI Inference Gateway, LWS & KV-Cache Routing](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/).

## 6. Reproducible Benchmarking: Why Closed-Loop Loops Lie

Running fixed concurrency (`concurrency=64`) in a tight loop creates a **closed-loop illusion**: whenever the server slows down, client request rate slows down automatically, masking real queuing collapse and `TTFT P99` spikes.

Production selection requires an **open-loop Poisson arrival generator** at fixed arrival rate $\lambda$ (req/s) across three isolated scenarios:
1. **Cold cache**: unique prompt prefixes measuring raw prefill compute and memory bandwidth;
2. **Warm shared prefix**: realistic multi-turn agent traffic (`8K` shared system prompt + growing suffix);
3. **Structured JSON load**: realistic grammar constraints capturing both compilation overhead and steady-state `TPOT`.

Here is a self-contained `aiohttp` open-loop harness reporting `TTFT`, `TPOT`, and **SLO Goodput**:

```python
import asyncio
import json
import random
import time
import aiohttp

async def send_one(session, url, model, prompt, max_tokens, req_timeout):
    t0 = time.perf_counter()
    first_tok_t = None
    chunks = 0
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens,
        "temperature": 0.0,
        "stream": True,
    }
    try:
        async with session.post(url, json=payload, timeout=req_timeout) as resp:
            resp.raise_for_status()
            async for raw in resp.content:
                line = raw.decode("utf-8", errors="ignore").strip()
                if not line.startswith("data: "):
                    continue
                body = line[6:]
                if body == "[DONE]":
                    break
                data = json.loads(body)
                delta = data["choices"][0]["delta"].get("content")
                if delta:
                    if first_tok_t is None:
                        first_tok_t = time.perf_counter()
                    chunks += 1
        end_t = time.perf_counter()
        ttft = (first_tok_t - t0) if first_tok_t else (end_t - t0)
        tpot = ((end_t - first_tok_t) / max(1, chunks - 1)) if first_tok_t and chunks > 1 else 0.0
        return {"ok": True, "ttft_ms": ttft * 1000, "tpot_ms": tpot * 1000, "chunks": chunks}
    except Exception as exc:
        return {"ok": False, "err": str(exc)}

def pct(values, p):
    if not values:
        return 0.0
    s = sorted(values)
    idx = min(len(s) - 1, int(round((p / 100.0) * (len(s) - 1))))
    return s[idx]

async def run_open_loop(url, model, rps=4.0, total_reqs=80, warm_prefix=True, max_tokens=128, seed=42):
    rng = random.Random(seed)
    shared = "SYSTEM SPEC: " + ("deterministic policy clause; " * 200)
    timeout = aiohttp.ClientTimeout(total=120)
    tasks = []
    async with aiohttp.ClientSession(timeout=timeout) as session:
        t_next = time.perf_counter()
        for i in range(total_reqs):
            prefix = shared if warm_prefix else f"UNIQUE-{seed}-{i}: " + ("nonce " * 200)
            prompt = f"{prefix}\nSummarize ticket #{i} in JSON with fields id, priority, action."
            tasks.append(asyncio.create_task(send_one(session, url, model, prompt, max_tokens, timeout)))
            # Exponential inter-arrival gaps model Poisson open-loop traffic
            t_next += rng.expovariate(rps)
            sleep_s = t_next - time.perf_counter()
            if sleep_s > 0:
                await asyncio.sleep(sleep_s)
        results = await asyncio.gather(*tasks)

    ok = [r for r in results if r["ok"]]
    ttfts = [r["ttft_ms"] for r in ok]
    tpots = [r["tpot_ms"] for r in ok]
    good = [r for r in ok if r["ttft_ms"] <= 1000 and r["tpot_ms"] <= 40]
    print(f"ok={len(ok)}/{total_reqs} | TTFT p50={pct(ttfts,50):.1f}ms p99={pct(ttfts,99):.1f}ms | "
          f"TPOT p50={pct(tpots,50):.1f}ms p99={pct(tpots,99):.1f}ms | "
          f"Goodput(<=1s,<=40ms)={len(good)/total_reqs*100:.1f}%")

if __name__ == "__main__":
    # Point at vLLM (:8000) vs SGLang (:30000) on identical hardware, weights, and seed
    asyncio.run(run_open_loop("http://127.0.0.1:8000/v1/chat/completions", "Qwen/Qwen4-35B-A3B"))
```

To translate measured Goodput curves into GPU fleet sizing and SLO headroom, read our companion chapter [LLM Inference SLO, Goodput & Capacity Planning](/en/articles/llm-inference-slo-goodput-capacity-planning/).

---

## Frequently Asked Questions (FAQ)

### Q1: Is SGLang always faster than vLLM?
No. Heavy shared prefixes, branching multi-turn agent trees, and verbose JSON schemas often favor SGLang's RadixCache and Jump-Forward decoding. Conversely, heterogeneous model coverage, broad hardware support, and mature platform integrations frequently favor vLLM V1. Always benchmark both on identical GPUs, quantization, and open-loop traces.

### Q2: Why report cold cache, warm cache, and `TTFT P99` together?
Reporting only average throughput or best-case warm cache hides queuing collapse. Cold runs expose pure prefill limits, warm runs quantify prefix reuse, and `TTFT P99` / Goodput reflect whether live users hit unacceptable latency tails.

### Q3: Why do closed-loop fixed-concurrency benchmarks overestimate capacity?
Because clients wait for completions before issuing new requests, slowing servers silently throttle incoming load. Real traffic arrives independently (open-loop); once arrival rate exceeds service capacity $\mu$, queues grow unboundedly and shatter SLOs.

### Q4: Why can prefix caching stay near 0% hit rate even after enabling the flag?
Common culprits include dynamic timestamps, UUIDs, or randomized tool ordering placed at the top of system prompts, or stateless round-robin load balancers scattering consecutive turns across different replicas with separate local KV caches.
