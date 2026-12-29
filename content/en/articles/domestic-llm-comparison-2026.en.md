---
title: "December 2026 Open-Weight & Chinese LLMs: Qwen4-35B-A3B, Kimi K3.2 Flash & DeepSeek-V4"
slug: domestic-llm-comparison-2026
date: 2026-09-07
tag: Domestic LLMs
tagClass: tag-amber
category: Evaluation & Trends
series: llm-post-training
seriesOrder: 11
description: "API vs self-hosting math as of December 29, 2026: Qwen4-Max/35B-A3B, Kimi K3.1 Pro/K3.2 Flash, DeepSeek-V4, MiniMax M3.1 Flash, and GLM-5.3 specs, pricing, and GPU tiers."
updated: 2026-12-29
---

> [!NOTE] Bottom Line First
> - **Two December price crushers**: Moonshot shipped **`Kimi K3.2 Flash`** on Dec 22 (`1M` native image/video, `$0.30 / $1.20`, and **`$0.006 / 1M` cache reads — 98% off**). Alibaba open-sourced **`Qwen4-35B-A3B`** under Apache 2.0 (`35B` total, `3B` active, `$0.06 / $0.36`, **`$0.003 / 1M` cache reads**).
> - **Think twice before buying GPUs to save money**: Unless compliance keeps data on-prem or your GPUs stay above ~70% busy 24/7, cloud APIs now beat self-hosting on raw unit cost.
> - **Companion links**: International closed-weight comparison in [December 2026 LLM Guide](/en/articles/model-comparison-2026/), cluster deployment in [DeepSeek-V4 & Kimi K3 Deployment](/en/articles/deepseek-v4-kimi-k3-deployment-guide/), and live filtering in our [Models Matrix](/en/models/).

## Before You Buy GPUs, Redo the December Math

A year ago, buying an 8-GPU box often paid for itself because API calls were expensive.

By **December 29, 2026**, that math flipped. `Kimi K3.2 Flash` serves cached reads at **`$0.006 / 1M` tokens**, and `Qwen4-35B-A3B` charges **`$0.003 / 1M`**. Even better, `Qwen4-35B-A3B` ships under Apache 2.0—if you genuinely *must* run locally, a single 48GB–80GB card handles it cleanly once quantized.

Here is the plain breakdown across the five major Chinese model families: weights, licenses, prices, honest benchmarks, and hardware requirements.

---

## 1. Quick Spec & Pricing Matrix

| Item | Qwen4-Max & Qwen4-35B-A3B | Kimi K3.1 Pro & K3.2 Flash | DeepSeek-V4-Pro & V4.1-Flash-1017 | MiniMax M3.1 Flash | GLM-5.3 (Zhipu AI) |
| --- | --- | --- | --- | --- | --- |
| **Release Date** | `Max`: 2026-11-16<br>`35B-A3B`: 2026-12 | `K3.2 Flash`: 2026-12-22<br>`K3.1 Pro`: 2026-10/11 | `V4.1-Flash`: 2026-10-17<br>`V4-Pro`: 2026-08/11 | `2026-10/11`<br>(M2.5/M2.7 retired Nov 18) | `2026-09`<br>(environment-scaling RL line) |
| **Total / Active Params** | • `Max`: `~2.4T / ~71B`<br>• `35B-A3B`: **`~35B / ~3B`** | • `K3.1 Pro`: `~2.8T / 104B`<br>• `K3.2 Flash`: fast multimodal MoE | • `V4-Pro`: `1.6T / 49B`<br>• `V4.1-Flash`: `552B / 8B·16B` | `~428B` / **`23B`** active | `~753B` (check model card) |
| **Window / Max Out** | `1M` (`Max` `~262K` think; `35B-A3B` `131K–256K` out) | `K3.1 Pro`: `1.04M`<br>`K3.2 Flash`: `1M` | `1M` class | `1M` class | `1M` class |
| **Key Strength** | Native text/image/video; `35B-A3B` ships native tool calling & streaming | `K3.1 Pro` uses **Gated DSA + KDA**; `K3.2 Flash` adds image/video & ultra-cheap caching | `V4-Pro` uses **CSA + HCA**; `V4.1-Flash` splits prefill/decode activation | Tuned for SWE coding & GUI Computer-Use | Trained heavily on resettable terminal sandboxes |
| **License / Weights** | `Max` API; **`35B-A3B` Apache 2.0** | `K3.1 Pro` **open weights**; `K3.2 Flash` API | **Open weights** (check license) + API | **Open weights** + API | **Open weights** + API |
| **Reference Price**<br>(per 1M, in / out) | • `Max`: **`$1.50 / $4.50`** (`$0.075` cache)<br>• `35B-A3B`: **`$0.06 / $0.36`** (`$0.003` cache) | • `K3.1 Pro`: **`$2.00 / $10.00`** (`$0.20` cache)<br>• `K3.2 Flash`: **`$0.30 / $1.20`** (`$0.006` cache) | **`$0.30 / $1.20`**<br>(off-peak down to `$0.15 / $0.60`) | **`$0.15 / $0.60`**<br>(`$0.015` cache) | **`$0.50 / $2.00`** |

---

## 2. Where Each Family Actually Fits

### 1. `Kimi K3.2 Flash`: Cheap Re-Reads for Long System Prompts

Multi-turn agents used to bleed cash re-sending a 50K-token repo guide on every step. `Kimi K3.2 Flash` changes that economics curve:

- Uncached input: `$0.30 / 1M`;
- Output: `$1.20 / 1M`;
- **Cached read: `$0.006 / 1M` (98% off)**;
- Cache write: `$0.30 / 1M` (5-min TTL) or `$0.60 / 1M` (1-hr TTL).

Keep timestamps out of the top of your system prompt (see [Context Engineering](/en/articles/context-engineering-guide/)) and reading that same 50K guide 100 times in an hour costs pennies.

### 2. `Qwen4-35B-A3B`: One-GPU Apache 2.0 Workhorse

It stays fast because it activates only **`~3B`** parameters per token—you store 35B in VRAM, yet compute and bandwidth act closer to a tiny 3B model.

- Via API: `$0.06 / $0.36` (`$0.003` cache read), ideal for routing, JSON extraction, log triage, and worker sub-agents.
- Self-hosted: `~70 GB` in BF16, `~35 GB` in FP8/INT8, `~19 GB` in INT4. One `L40S 48GB`, `A800/H800 80GB`, or `Ascend 910B 64GB` runs it solo. Hosting dozens of customer adapters? Stack them with [Multi-LoRA Serving (S-LoRA / Punica)](/en/articles/multi-lora-serving-slora-punica-bgmv-sgmv/).

### 3. `Kimi K3.1 Pro` & `DeepSeek-V4-Pro`: Trillion-Scale Self-Hosted Anchors

For finance, government, and private R&D clusters, [Kimi K3](https://huggingface.co/moonshotai/Kimi-K3) / `K3.1 Pro` (`2.8T / 104B`) and [DeepSeek-V4-Pro](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro) (`1.6T / 49B`)—plus `V4.1-Flash` (`552B / 8B·16B`)—remain the two pillars backed by mature `vLLM` and `SGLang` support.

### 4. `MiniMax M3.1 Flash` & `GLM-5.3`: Terminal and GUI Workers

- **`MiniMax M3.1 Flash`** (`428B / 23B`, `$0.15 / $0.60`) focuses on coding and desktop automation. Note that legacy `M2.5 / M2.7` endpoints shut down on **November 18, 2026**—upgrade and re-test tool JSON escaping.
- **`GLM-5.3`** shines on multi-step terminal debugging trained inside resettable sandboxes.

---

## 3. Reading Benchmarks Without Getting Fooled

Never compare numbers scraped from different harness versions. Here is the clean side-by-side subset reported under matching conditions in the [GLM-5.3 model card](https://huggingface.co/zai-org/GLM-5.3#benchmark):

| Matching Benchmark | Kimi K3 | GLM-5.3 | DeepSeek-V4 Pro-0813 | Plain Read |
| --- | --- | --- | --- | --- |
| **Terminal-Bench 2.1** | `88.3` | `88.2` | `87.9` | Basically tied inside statistical noise |
| **Terminal-Bench 3.0** | `17.4` | `28.3` | *Not listed* | Much harder long-horizon setup (Claude Code harness, `avg@3`) |
| **DeepSWE v1.1** | `67.5` | `66.9` | `62.7` | Real repo patches swing sharply with turn budgets |

Neither `Kimi K3.2 Flash` nor `Qwen4-35B-A3B` appears in that older table—benchmark them on your own fixed task suite using our [LLM Evaluation Guide](/en/articles/llm-evaluation-guide/).

---

## 4. Hardware Tiers for Self-Hosting

- **Single GPU / Edge**: `Qwen4-35B-A3B` quantized to FP8/INT8 (`~35 GB` weights). For domestic NPUs, see [Ascend MindIE & Heterogeneous Serving](/en/articles/heterogeneous-npu-llm-serving-ascend-mindie-migration/).
- **Single 8-GPU Node (`8×H200/B200`)**: Quantized `MiniMax M3.1 Flash` (`428B`), `DeepSeek-V4.1-Flash` (`552B`), or `GLM-5.3` (`753B`) fit inside one NVSwitch domain—skipping multi-node network tuning.
- **Multi-Node Cluster (`K3.1 Pro 2.8T` / `DeepSeek-V4-Pro 1.6T`)**: Requires RDMA/InfiniBand fabrics and distributed serving; see [DeepSeek-V4 & Kimi K3 Deployment](/en/articles/deepseek-v4-kimi-k3-deployment-guide/) and [GB200 NVL72 SuperPoD Architecture](/en/articles/rack-scale-superpod-nvl72-nccl-collectives/).

Whenever you run terminal or browser agents against real machines, isolate them inside [Firecracker MicroVM sandboxes](/en/articles/agent-sandbox-firecracker-microvm-snapshot-isolation/).

## Frequently Asked Questions (FAQ)

### Q1: How do we actually get `Kimi K3.2 Flash`'s `$0.006/1M` cache rate?
Keep your prefix byte-identical: system rules, tool schemas, and fixed docs first; timestamps, request IDs, and the latest user turn last. Pick the 5-min TTL (`$0.30/1M` write) for bursty traffic or 1-hr TTL (`$0.60/1M` write) for steady sessions.

### Q2: We still call `MiniMax M2.5 / M2.7`—how should we migrate?
Both retired on **November 18, 2026**. Point traffic to **`MiniMax M3.1 Flash`** (`$0.15 / $0.60`, `$0.015/1M` cache reads), then re-run regression tests on tool-call JSON escaping and stop tokens.

### Q3: With only `3B` active parameters, can `Qwen4-35B-A3B` handle serious work?
Don't ask it to replace a 2T flagship on hard research proofs. Use it where it dominates: routing, structured extraction, RAG reranking, and parallel sub-agent workers—especially after cleaning domain data ([MinHash LSH Dedup](/en/articles/llm-data-engineering-minhash-dedup-quality-filtering/)), fine-tuning ([Fine-Tuning Guide](/en/articles/fine-tuning-guide/)), or quantizing to 4-bit ([Quantization Guide](/en/articles/quantization-hands-on-guide/)).

### Q4: How do you answer a manager asking "buy GPUs or keep calling APIs?"
Run both numbers in our [VRAM & Token Calculator](/en/tools/). If data doesn't have to stay on-prem and traffic dips heavily overnight (under ~50% average utilization), APIs win because you stop paying for idle depreciation and pager duty.
