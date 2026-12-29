---
title: "SGLang vs vLLM: Prefix Caching, JSON Jump-Forward & Honest Benchmarking"
slug: sglang-vs-vllm-architecture
date: 2026-09-18
tag: Engine Architecture
tagClass: tag-cyan
category: Inference Systems
series: llm-inference
seriesOrder: 18
description: "Before arguing which engine is 2x faster, check whether the benchmark ran a closed loop. Plain comparison of vLLM V1 vs SGLang internals plus a runnable open-loop Poisson script."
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

## Check the Benchmark Script Before Starting a Flame War

Every two weeks someone posts *"SGLang crushes vLLM by 2x."* Open the script and it is usually a fixed-concurrency loop (`concurrency=64`) waiting for each reply before sending the next.

That hides the exact failure that kills production: **when a server slows down, a closed-loop client politely slows down too**, masking runaway queues and exploding `TTFT P99`.

Here is how vLLM V1 and SGLang actually differ under the hood, followed by a clean open-loop Poisson script you can run on your own GPUs.

---

## 1. Two Engines, Two Different Bets

Both **vLLM V1** and **SGLang** ship continuous batching, chunked prefill, prefix caching, speculative decoding, and constrained outputs. They differ in what they optimize first:

- **vLLM V1**: built for **broad hardware/model coverage and clean isolation**. It moves HTTP and tokenization out of `EngineCore`, merges prefill and decode under one flat token budget, tracks prefix hits via chained-hash block tables (APC), and records Piecewise CUDA Graphs around dynamic attention.
- **SGLang**: built for **heavy prefix sharing and low CPU dispatch overhead**. It pairs a compressed radix trie (`RadixCache`) with cache-aware `sglang-router`, hides Python prep inside an overlap scheduler, and fast-forwards predictable JSON boilerplate with **Jump-Forward**.

```mermaid
flowchart TB
    subgraph VLLM["vLLM V1"]
        VA["API Process (Tokenize / SSE)"] --> VB["EngineCore (Isolated / ZMQ)"]
        VB --> VC["Flat Token-Budget Scheduler"]
        VC --> VD["Chained-Hash Block Table (APC)"]
        VD --> VE["Piecewise CUDA Graph"]
    end
    subgraph SGLANG["SGLang"]
        SA["sglang-router (Prefix-Aware)"] --> SB["Overlap Scheduler (CPU Lookahead)"]
        SB --> SC["RadixCache (Prefix Trie)"]
        SC --> SD["XGrammar + Jump-Forward"]
        SD --> SE["CudaGraphRunner + FlashInfer"]
    end
```

---

## 2. Prefix Reuse: Hash Table vs Radix Trie

Both store non-contiguous paged KV blocks ([PagedAttention Internals](/en/articles/pagedattention-memory-virtualization/)). They differ in lookup and eviction:

| Area | vLLM V1 APC (Chained Hash) | SGLang RadixCache (Trie) |
|------|----------------------------|--------------------------|
| **Index** | Fixed blocks (e.g. `16` tokens): `hash(prev_hash, tokens)` | Compressed trie split/merged on shared prefixes |
| **Granularity** | Block-aligned; partial tail stays unshared | Arbitrary prefix matches (paged underneath) |
| **Eviction** | Ref-counted LRU queue of free blocks | Evicts **zero-ref leaves** first, keeping hot roots alive |
| **Multi-replica routing** | Needs upstream prefix-aware gateway | Ships `sglang-router` out of the box |
| **Lookup cost** | Simple $O(L/B)$ hash lookups | Scales with branch depth; watch lock contention |

> Put a timestamp or random `request_id` on line 1 of your system prompt and *both* engines drop to `0%` hit rate ([vLLM Serving Guide](/en/articles/vllm-serving-guide/)).

---

## 3. At High Short-Request QPS, Python Becomes the Bottleneck

When one GPU serves 100+ short requests per second, Python batch prep easily takes longer than the decode kernel itself—leaving GPU bubbles.

- **vLLM V1** isolates `EngineCore` away from HTTP GIL contention, chunks new prefills inside `max_num_batched_tokens` so they stop stalling active decoders, and uses Piecewise CUDA Graphs to cut launch overhead.
- **SGLang** overlaps CPU batch building for step `t+1` while the GPU executes step `t`, and orders waiting queues by longest prefix match first (with starvation guards for cold prompts).

---

## 4. Structured Outputs & Jump-Forward

Both plug in **XGrammar** to mask illegal tokens to $-\infty$ before sampling ([XGrammar Constrained Decoding](/en/articles/structured-output-constrained-decoding-xgrammar-fsm/)).

SGLang adds **Jump-Forward**: predictable boilerplate like `{"status": "` or `", "score": ` skips single-token decode steps and runs through one prefill pass instead. Double-check tokenizer boundaries on verbose schemas.

---

## 5. Minimal Starting Commands

Check `--help` against your installed release tag before pinning prod flags:

```bash
# vLLM V1
python3 -m vllm.entrypoints.openai.api_server \
  --model Qwen/Qwen4-35B-A3B \
  --enable-prefix-caching \
  --enable-chunked-prefill \
  --max-num-batched-tokens 8192 \
  --port 8000

# SGLang
python3 -m sglang.launch_server \
  --model-path Qwen/Qwen4-35B-A3B \
  --attention-backend flashinfer \
  --port 30000
```

In multi-replica setups, front either with a KV-aware gateway ([K8s AI Inference Gateway & LWS](/en/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)).

---

## 6. Runnable Open-Loop Poisson Benchmark

Real users never slow down politely because your queue grew. Run three separate open-loop passes: **cold cache**, **warm shared prefix**, and **JSON schema output**. This script needs only `aiohttp`:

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
            # Exponential gaps model open-loop Poisson arrivals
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
    # Point at :8000 (vLLM) vs :30000 (SGLang) with identical GPUs, weights, and seed
    asyncio.run(run_open_loop("http://127.0.0.1:8000/v1/chat/completions", "Qwen/Qwen4-35B-A3B"))
```

Convert that Goodput curve into exact GPU counts with [LLM Inference SLO & Capacity Planning](/en/articles/llm-inference-slo-goodput-capacity-planning/).

---

## Frequently Asked Questions (FAQ)

### Q1: Is SGLang always faster than vLLM?
No. Heavy shared prefixes, branching agents, and verbose JSON schemas favor SGLang; broad hardware support and platform integrations often favor vLLM V1. Measure both on identical hardware with open-loop traces.

### Q2: Why report cold cache, warm cache, and `TTFT P99` together?
Best-case averages hide queueing pain. Cold runs expose raw prefill capacity, warm runs quantify reuse, and `TTFT P99` shows whether peak-hour users actually stall.

### Q3: Why do fixed-concurrency loops overstate serving capacity?
Slowing servers automatically slow down closed-loop clients. Real arrivals keep coming until queues blow past your latency SLO.

### Q4: Why can prefix caching stay near 0% even when enabled?
Check for timestamps, user IDs, or shuffled tools at the top of system prompts—or round-robin load balancers splitting one conversation across different GPUs.
