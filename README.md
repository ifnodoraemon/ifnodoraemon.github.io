# 智算架构志 (LLM Systems Architecture)

[![Live Site](https://img.shields.io/badge/Live_Site-blog.llmgo.top-6366f1?style=flat-square&logo=google-chrome)](https://blog.llmgo.top/)
[![Bilingual Articles](https://img.shields.io/badge/Bilingual_Articles-89_Pairs_(178_Docs)-8b5cf6?style=flat-square)](https://blog.llmgo.top/articles/)
[![Curated Series](https://img.shields.io/badge/Curated_Series-5_Complete_Tracks-06b6d4?style=flat-square)](https://blog.llmgo.top/articles/)
[![Technical SEO](https://img.shields.io/badge/Google_SEO-100%2F100-10b981?style=flat-square&logo=google)](https://blog.llmgo.top/)
[![Robots.txt](https://img.shields.io/badge/Robots.txt-RFC_9309-blue?style=flat-square)](https://blog.llmgo.top/robots.txt)
[![IndexNow](https://img.shields.io/badge/IndexNow-Enabled-0ea5e9?style=flat-square)](https://blog.llmgo.top/sitemap.xml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=flat-square)](https://opensource.org/licenses/MIT)

Welcome to **LLM Systems Architecture (智算架构志)** — a bilingual (ZH/EN) systems engineering publication organizing **all 89 deep-dive technical articles (178 bilingual Markdown documents, 0 orphan standalone posts)** into **5 textbook-grade, end-to-end engineering series**.

🌐 **Live Blog (Chinese):** [blog.llmgo.top](https://blog.llmgo.top/)  
🌐 **English Portal:** [blog.llmgo.top/en/](https://blog.llmgo.top/en/)  
📊 **Dec 2026 Frontier Models Matrix:** [Frontier Models (`GPT-6.3 Astra`, `Claude Opus 5.6`, `Gemini 4 Carbon / Helium`, `Qwen4-Max / 35B-A3B`, `Kimi K3.2 Flash`)](https://blog.llmgo.top/models/)  
🛠️ **LLM Developer Toolbox:** [Interactive Token, VRAM & RAG Chunking Suite](https://blog.llmgo.top/tools/)

---

## 📚 Five Complete Curated Engineering Series (五大全闭环体系专栏 · 共 89 篇)

### 1. ⚡ 《大模型推理系统全栈：从算子内核、压缩加速到超节点部署》 (`llm-inference` · 25 Chapters)
*GPU Driver Stack → Roofline → PagedAttention → Continuous Batching → RadixAttention → **CUDA/Triton Fused Kernels** → FlashAttention/FlashInfer → MLA & KDA/CSA → Quantization (FP8/INT4) → EAGLE-3 Speculative Decoding → **XGrammar Constrained Decoding** → MoE EP → P/D Disaggregation → **LMCache/Mooncake Tiered KV Offloading & GDS** → Engine Internals → vLLM Prod → **Multi-LoRA Serving (S-LoRA / Punica BGMV & SGMV)** → **SLO Goodput & Capacity Planning** → 32-GPU Debugging → DeepInfer Supernodes → **Ascend MindIE & Zhenwu PPU Heterogeneous Serving** → Reasoning Endgame.*

* Start Reading: [Ch 01 · NVIDIA GPU 驱动栈](https://blog.llmgo.top/articles/nvidia-gpu-package-architecture/) · [Ch 19 · vLLM 生产部署](https://blog.llmgo.top/articles/vllm-serving-guide/) · [Ch 20 · 多 LoRA 并发推理 (S-LoRA / Punica)](https://blog.llmgo.top/articles/multi-lora-serving-slora-punica-bgmv-sgmv/) · [Ch 21 · 推理 SLO Goodput 与容量规划](https://blog.llmgo.top/articles/llm-inference-slo-goodput-capacity-planning/)

### 2. 🧬 《大模型分布式训练、强化学习对齐与评估工程手册》 (`llm-post-training` · 15 Chapters)
*Prompting & Multimodal Baselines → Enterprise RAG → LoRA/QLoRA Fine-Tuning → **Data Engineering (MinHash LSH Dedup & Decontamination)** → **4D Distributed Training (`ZeRO/FSDP2`, `TP/SP`, `1F1B/DualPipe`, `ZigZag CP`)** → `GRPO` Critic-Free RL → **RLVR Verifiable Rewards & Sandbox Verifiers** → **`verl` Rollout-Training Colocation & Async Rollouts** → **Async Checkpointing, NCCL Flight Recorder & SDC Fault Tolerance** → Evals → Dec 2026 Frontier Benchmarks.*

* Start Reading: [Ch 04 · 微调全流程](https://blog.llmgo.top/articles/fine-tuning-guide/) · [Ch 05 · 数据工程 MinHash LSH 去重与防污染](https://blog.llmgo.top/articles/llm-data-engineering-minhash-dedup-quality-filtering/) · [Ch 08 · RLVR 可验证奖励与沙箱验证器](https://blog.llmgo.top/articles/rlvr-verifiable-rewards-sandbox-verifier-prm/) · [Ch 09 · 基于 verl 的百卡分布式 RL 训推混部](https://blog.llmgo.top/articles/distributed-rl-post-training-verl-colocation/)

### 3. 🤖 《AI Agent 生产级架构师手册》 (`ai-agent` · 20 Chapters)
*Loop Engineering & FSM Control → MCTS Self-Correction → Context RAM & Hierarchical Memory → MCP & Skills → **Sub-15ms Firecracker MicroVM Sandboxes** → **Indirect Prompt Injection, MCP Poisoning & `CaMeL` Taint Security** → Custom Frameworks & Multi-Agent Concurrency → **CLI Coding Agents & Bubblewrap Governed Agent OS** → Durable Outbox Evals → OpenTelemetry Observability → Environment Scaling.*

* Start Reading: [Ch 01 · 从零搭建 Agent](https://blog.llmgo.top/articles/build-ai-agent/) · [Ch 02 · Loop 工程控制面](https://blog.llmgo.top/articles/loop-engineering/) · [Ch 16 · CLI Coding Agent 与 Bubblewrap 本地受治理 Agent OS](https://blog.llmgo.top/articles/cli-coding-agent-governed-agent-os-architecture/) · [Ch 20 · Environment Scaling](https://blog.llmgo.top/articles/environment-scaling-agent-guide/)

### 4. ☸️ 《从 Docker 到 Kubernetes：云原生容器与 AI 智算编排指南》 (`container-k8s` · 15 Chapters)
*Linux Namespaces/cgroups v2 → veth/Bridge → SwarmKit Raft → K8s Control Plane → Cilium eBPF → CSI/NVMe Fencing → gRPC Zero-Downtime → Custom Gang Scheduler Plugins → NRI/Kata/gVisor → Aggregated APIServers & Operators → GPU Operator MIG → **Kueue Batch Scheduling & DRA (`resource.k8s.io/v1`) GPU Topology** → **`LeaderWorkerSet` & KV-Cache-Aware Inference Gateway**.*

* Start Reading: [Ch 01 · Docker 内核隔离](https://blog.llmgo.top/articles/docker-internals-namespace-cgroups-overlayfs/) · [Ch 14 · Kueue 与 DRA GPU 拓扑感知批调度](https://blog.llmgo.top/articles/k8s-batch-scheduling-kueue-dra-gpu-topology/) · [Ch 15 · K8s LeaderWorkerSet 与 KV 感知推理网关](https://blog.llmgo.top/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)

### 5. 🌐 《深入浅出计算机网络：从以太网原理到万卡 InfiniBand 与超节点实战》 (`computer-networking` · 14 Chapters)
*Physical Layer & MAC/ARP → Bitwise IP/CIDR → VLAN/NAT → DNS/Sockets → TCP & BBR/QUIC → Linux NAPI/sk_buff/XDP → Leaf-Spine EVPN-VXLAN → RDMA Kernel Bypass → **Lossless RoCEv2, PFC Deadlock, DCQCN & UEC** → InfiniBand NDR/XDR Credit Flow & OpenSM → Rail-Optimized Fat-Tree & SHARP → OFED/NCCL Tuning → **GB200 NVL72 & Optical SuperPoD Collectives**.*

* Start Reading: [Ch 01 · 网络物理基石](https://blog.llmgo.top/articles/network-fundamentals-bits-cables-hubs-switches-mac-arp/) · [Ch 10 · RoCEv2 无损以太网、PFC 死锁与 UEC](https://blog.llmgo.top/articles/lossless-ethernet-rocev2-dcqcn-pfc-deadlock-uec/) · [Ch 14 · GB200 NVL72 超节点与 NCCL NVLS](https://blog.llmgo.top/articles/rack-scale-superpod-nvl72-nccl-collectives/)

---

## 🚀 Build, Verification & Multi-Channel SEO Automation

```bash
# 1. Build full bilingual static site (190 URLs) & 1200x630 OpenGraph cards
npm run build

# 2. Run end-to-end smoke suite (Python runnable examples, Node tests, Mermaid, KaTeX, SEO)
npm run test:smoke

# 3. Run Google Search Central Technical SEO Audit (100/100 score)
npm run seo:google

# 4. Multi-channel syndication & IndexNow instant push
npm run export:domestic -- --all
npm run publish:devto --top
npm run indexnow
```

---

## 👨‍💻 Author & License

Built and maintained by **ifnodoraemon** ([blog.llmgo.top](https://blog.llmgo.top) · [@ifnodoraemon](https://github.com/ifnodoraemon) · [X](https://x.com/ifnodoraemon)). Licensed under the MIT License.
