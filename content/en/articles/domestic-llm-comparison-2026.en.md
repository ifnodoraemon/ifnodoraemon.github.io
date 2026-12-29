---
title: "December 2026 Domestic & Open-Weight LLMs: Qwen4-Max/35B-A3B, Kimi K3.1/K3.2 Flash, DeepSeek-V4 & MiniMax M3.1 / GLM-5.3"
slug: domestic-llm-comparison-2026
date: 2026-09-07
tag: Domestic LLMs
tagClass: tag-amber
category: Evaluation & Trends
series: llm-post-training
seriesOrder: 11
description: "Late-December 2026 engineering guide comparing Qwen4-Max/35B-A3B, Kimi K3.1 Pro/K3.2 Flash, DeepSeek-V4, MiniMax M3.1 Flash, and GLM-5.3 architectures, benchmarks, and API pricing."
updated: 2026-12-29
---

> [!NOTE] TL;DR
> - **December 2026 Lightweight Breakthroughs**: Building on November's `Qwen4-Max` (`~2.4T / 71B`), `Kimi K3.1 Pro` (`2.8T / 104B`), `DeepSeek-V4-Pro / V4.1-Flash`, and `MiniMax M3.1 Flash`, late December delivered two disruptive efficiency tiers—Moonshot AI's **`Kimi K3.2 Flash`** (Dec 22: `1M` native image/video, `$0.30 / $1.20`, **`$0.006/1M` cache reads — 98% off**), and Alibaba's Apache 2.0 open-weight **`Qwen4-35B-A3B`** (`35B` total / **`3B` active**, `$0.06 / $0.36`, `$0.003/1M` cache reads).
> - **Architecture Split**: Heavy flagships push **Gated DSA + KDA hybrid state** (Kimi), **CSA + HCA / DSA compressed sparse attention** (DeepSeek), and **asymmetric prefill/decode expert activation** (`V4.1-Flash` `8B/16B`), while compact sparse MoEs bring `1M` native multimodality down to single GPUs.
> - **Cross-Links**: Compare against closed flagships in [December 2026 Model Comparison](/en/articles/model-comparison-2026/), explore the [Frontier Models Matrix](/en/models/), or deploy on-prem via [DeepSeek-V4 & Kimi K3 Deployment Guide](/en/articles/deepseek-v4-kimi-k3-deployment-guide/).

## Scope & Verification Discipline

Updated through **December 29, 2026**, this guide maps the five leading Chinese/open-weight model families across sparse architecture specs, self-hosting VRAM floors, same-version public benchmarks, and official API pricing. Public figures are only compared within identical benchmark versions and harnesses.

---

## 1. December 2026 Architecture & Pricing Matrix

| Dimension | Qwen4-Max & Qwen4-35B-A3B | Kimi K3.1 Pro & K3.2 Flash | DeepSeek-V4-Pro & V4.1-Flash-1017 | MiniMax M3.1 Flash | GLM-5.3 *(Zhipu AI)* |
| --- | --- | --- | --- | --- | --- |
| **Release Timeline** | `Max`: 2026-11-16<br>`35B-A3B`: 2026-12 | `K3.2 Flash`: 2026-12-22<br>`K3.1 Pro`: 2026-10/11 | `V4.1-Flash`: 2026-10-17<br>`V4-Pro`: 2026-08/11 | `2026-10/11`<br>*(M2.5/M2.7 sunset Nov 18)* | `2026-09`<br>*(Environment Scaling RL)* |
| **Total / Active Params** | • `Max`: `~2.4T / ~71B`<br>• `35B-A3B`: **`~35B / ~3B`** | • `K3.1 Pro`: `~2.8T / 104B`<br>• `K3.2 Flash`: Fast multimodal MoE | • `V4-Pro`: `1.6T / 49B`<br>• `V4.1-Flash`: `552B / 8B·16B` | `~428B` total / **`23B`** active | `~753B` total (per model card) |
| **Context / Max Output** | `1M` (`Max` `~262K` think; `35B-A3B` `131K–256K`) | `K3.1 Pro`: `1.04M`<br>`K3.2 Flash`: `1M` | `1M` class | `1M` class | `1M` class |
| **Architecture & Modalities** | Native text/image/video; `35B-A3B` adds tool calling & streaming reasoning | `K3.1 Pro` uses **Gated DSA + KDA**; `K3.2 Flash` adds fast native image/video | `V4-Pro` uses **CSA+HCA**; `V4.1-Flash` asymmetric activation + chart/doc vision | Tuned for SWE & GUI Computer-Use | Verifiable sandbox **Environment Scaling** |
| **Weights & License** | `Max` API; **`35B-A3B` Apache 2.0 open weights** | `K3.1 Pro` **open weights**; `K3.2 Flash` fast API | **Open weights** (verify license) + API | **Open weights** + API | **Open weights** + API |
| **Official API Pricing**<br>*(per 1M Tokens, In / Out)* | • `Max`: **`$1.50 / $4.50`** *(`$0.075` cache)*<br>• `35B-A3B`: **`$0.06 / $0.36`** *(`$0.003` cache)* | • `K3.1 Pro`: **`$2.00 / $10.00`** *(`$0.20` cache)*<br>• `K3.2 Flash`: **`$0.30 / $1.20`** *(`$0.006` cache)* | **`$0.30 / $1.20`**<br>*(off-peak `$0.15 / $0.60`)* | **`$0.15 / $0.60`**<br>*(`$0.015` cache)* | **`$0.50 / $2.00`** |

### Architectural Highlights

1. **`Kimi K3.2 Flash` Caching Economics**: Launched December 22, 2026 with `1M` context and native image/video input, `K3.2 Flash` charges `$0.30/$1.20` standard and **`$0.006/1M` on cache reads (98% discount; `$0.30/1M` 5-min write, `$0.60/1M` 1-hr write)**—making repeated repository and policy contexts nearly free.
2. **`Qwen4-35B-A3B` Single-GPU 1M Multimodal**: With only `~3B` active parameters under Apache 2.0, `Qwen4-35B-A3B` pushes API floors to **`$0.06 / $0.36` (`$0.003` cache read)** while fitting comfortably on a single `48GB–80GB` accelerator once quantized (see [Quantization Hands-On Guide](/en/articles/quantization-hands-on-guide/) and [Multi-LoRA Serving Internals](/en/articles/multi-lora-serving-slora-punica-bgmv-sgmv/)).
3. **Trillion-Scale Open Pillars**: [Kimi K3](https://huggingface.co/moonshotai/Kimi-K3) / `K3.1 Pro` (`2.8T / 104B`) and [DeepSeek-V4-Pro](https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro) (`1.6T / 49B`) remain the core pillars for air-gapped sovereign serving atop `DeepInfer`, `vLLM`, and `SGLang`.

---

## 2. Same-Version Public Benchmark Discipline

Using the subset reported inside the same [GLM-5.3 official model card](https://huggingface.co/zai-org/GLM-5.3#benchmark) framework:

| Same-Harness Benchmark | Kimi K3 | GLM-5.3 | DeepSeek-V4 Pro-0813 | Takeaway |
| --- | --- | --- | --- | --- |
| **Terminal-Bench 2.1** | `88.3` | `88.2` | `87.9` | Plateaued within noise around `88%` |
| **Terminal-Bench 3.0** | `17.4` | `28.3` | *not listed* | Harder long-horizon suite (`avg@3`, Claude Code harness) |
| **DeepSWE v1.1** | `67.5` | `66.9` | `62.7` | Sensitive to turn caps & context compaction |

Always evaluate December arrivals (`Kimi K3.2 Flash`, `Qwen4-35B-A3B`) inside an identical [LLM evaluation pipeline](/en/articles/llm-evaluation-guide/) and sandbox budget.

---

## 3. Production Scenarios & On-Premise VRAM Tiers

1. **Million-Token Financial/Engineering Multimodal Extraction**: Pair `Qwen4-Max` for heavy cross-page reconciliation with `Kimi K3.2 Flash` or `DeepSeek-V4.1-Flash-1017` for low-cost cached ingestion.
2. **Terminal Ops & GUI Computer-Use**: Compare `GLM-5.3`, `Kimi K3.1 Pro`, and `MiniMax M3.1 Flash` inside resettable [Firecracker MicroVM sandboxes](/en/articles/agent-sandbox-firecracker-microvm-snapshot-isolation/) verified by deterministic probes.
3. **Self-Hosting Hardware Tiers**:
   - **Trillion-Class (`K3.1 Pro 2.8T` / `DeepSeek-V4-Pro 1.6T`)**: Multi-node RDMA/NVLink clusters with native FP4/FP8 (see [DeepSeek-V4 & Kimi K3 Deployment](/en/articles/deepseek-v4-kimi-k3-deployment-guide/) and [NVL72 SuperPoDs](/en/articles/rack-scale-superpod-nvl72-nccl-collectives/)).
   - **Single 8-GPU Node (`V4.1-Flash 552B` / `M3.1 Flash 428B` / `GLM-5.3 753B`)**: Fits within a single 8×H200/B200 NVSwitch domain in FP8/FP4.
   - **Single GPU / Edge (`Qwen4-35B-A3B`)**: `~70 GB` in BF16, `~35 GB` in FP8/INT8, or `~19 GB` in INT4—running standalone on `L40S 48GB`, `A800/H800 80GB`, or `Ascend 910B 64GB` (see [Ascend MindIE & PPU Migration](/en/articles/heterogeneous-npu-llm-serving-ascend-mindie-migration/)).

## Frequently Asked Questions (FAQ)

### Q1: How do teams actually capture `Kimi K3.2 Flash`'s `$0.006/1M` cache-read rate?
Keep prefixes byte-for-byte deterministic (see [Context Engineering Guide](/en/articles/context-engineering-guide/)): place system prompts, tool schemas, and static docs first, dynamic timestamps and user turns last, and match session gaps against the `5`-minute (`$0.30/1M` write) vs. `1`-hour (`$0.60/1M` write) TTL tiers.

### Q2: How should teams migrate off sunset `MiniMax M2.5 / M2.7` endpoints?
MiniMax retired M2 endpoints on November 18, 2026. Switch to **`MiniMax M3.1 Flash`** (`428B / 23B` active, `$0.15 / $0.60`, `$0.015/1M` cache reads) and re-run regression tests covering tool-call JSON escaping and multi-turn stop tokens.

### Q3: Which production workloads best fit `Qwen4-35B-A3B`'s `3B` active parameters?
High-concurrency intent routing, strict JSON extraction, lightweight RAG reranking, log triage, and swarm sub-agent workers—especially when paired with curated [data pipelines](/en/articles/llm-data-engineering-minhash-dedup-quality-filtering/) or dynamic Multi-LoRA adapters.

### Q4: When does self-hosting still beat ultra-cheap domestic APIs?
With `$0.06/$0.36` (`Qwen4-35B-A3B`) and `$0.006/1M` cache reads (`Kimi K3.2 Flash`), self-hosting usually achieves positive ROI only under strict air-gapped compliance or sustained high cluster utilization (`>70%`). Model off-peak idle depreciation carefully in our [VRAM & Token Calculator](/en/tools/).
