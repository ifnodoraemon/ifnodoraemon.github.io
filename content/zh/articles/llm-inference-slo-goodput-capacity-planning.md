---
title: "LLM 推理 SLO、Goodput 与容量规划：从 Roofline 到多卡冗余计算"
slug: llm-inference-slo-goodput-capacity-planning
date: 2026-12-29
tag: 容量规划
tagClass: tag-cyan
category: 推理系统
series: llm-inference
seriesOrder: 20
description: "拒绝只看峰值 tok/s：拆解 TTFT/TPOT 与 SLO Goodput、Prefill/Decode Roofline 拐点、利特尔法则并发 KV 显存核算、P/D 分离配比公式与可运行 Python GPU 容量规划器。"
updated: 2026-12-29
---

## 一、为什么“峰值吞吐 10,000 tok/s”会误导 GPU 采购？

很多容量评估 PPT 只列出离线压测的最大总输出吞吐（`Throughput`），却在上线第一天就被业务投诉“打字卡顿、首字转圈 5 秒”。原因在于 **LLM 服务的商业价值只来自满足延迟契约（SLO）的那部分流量——即 Goodput**（参考 DistServe 定义）：

$$\text{Goodput} = \frac{\#\{\text{req} : \text{TTFT} \le S_{\text{TTFT}} \;\land\; \text{TPOT} \le S_{\text{TPOT}}\}}{\Delta T_{\text{window}}}$$

| 典型业务场景 | `TTFT P99` 契约 | `TPOT P99` 契约 | 核心瓶颈特征 |
|------|------|------|------|
| **实时交互对话 / IDE 补全** | `<= 500 ms` | `<= 30 ms`（`>33 tok/s`） | 低排队延迟、重 Decode 带宽 |
| **多步 Agent / RAG 问答** | `<= 1.5 s` | `<= 45 ms`（`>22 tok/s`） | 高共享前缀、长 Prompt Prefill |
| **离线批处理（摘要/抽取/标注）** | 无严格上限 | 无严格上限 | 最大化 `Batch` 与 Tensor Core 利用率 |

```mermaid
flowchart LR
    A["开环到达流量 (RPS, Prompt/Out 分布)"] --> B["Prefill 阶段 (Compute-Bound)"]
    A --> C["Decode 阶段 (Memory-BW-Bound)"]
    B --> D{"TTFT <= SLO?"}
    C --> E{"TPOT <= SLO?"}
    D --> F["Goodput 合格吞吐 (RPS)"]
    E --> F
    F --> G["利特尔法则 L = λW + 峰值缓冲 -> KV 显存 & GPU 卡数"]
```

## 二、Roofline 拐点：Prefill 与 Decode 的物理上限

以 **NVIDIA H100 SXM5（80 GB HBM3）** 公开规格为例（不计 2:4 稀疏）：
- BF16 Dense Tensor Core 峰值算力：$F_{\text{peak}} = 989\text{ TFLOPS}$
- HBM3 峰值显存带宽：$B_{\text{peak}} = 3.35\text{ TB/s}$
- **Roofline 计算密度拐点（Ridge Point）**：

$$I_{\text{ridge}} = \frac{989 \times 10^{12}}{3.35 \times 10^{12}} \approx 295.2\text{ FLOPs/Byte}$$

对于参数量为 $P$、BF16（`2 Bytes/param`）的稠密模型，单步前向处理 $N$ 个 Token 时，线性层估算算力密度约：

$$I(N) \approx \frac{2 P N}{2 P} = N\text{ FLOPs/Byte}$$

- **Prefill（如 $N = 2048$）**：$I \gg 295.2$，完全落在**算力受限区（Compute-Bound）**，加 Batch 几乎不再提高总算力利用率；
- **单请求 Decode（$N = 1$）**：$I \approx 1 \ll 295.2$，严重落在**显存带宽受限区（Memory-Bandwidth-Bound）**，GPU 算力利用率不到 `1%`，必须靠增大并发 Batch（逼近 `~295` 活跃请求，且要考虑 KV 读取带宽）才能打满计算单元！

> **MoE 模型差异**：稀疏 MoE（例如 `35B` 总参 / `3B` 激活的 `Qwen4-35B-A3B`）单 token 仅读激活专家权重，但跨 Batch 不同请求会同时触发更多专家，实际有效带宽随 Batch 上升逐渐向全专家权重靠拢。

## 三、利特尔法则与 KV Cache 显存天花板

在开环稳态到达率 $\lambda$（req/s）、平均单请求总驻留时间 $W$（秒）下，集群平均并发活跃请求数为：

$$L = \lambda \cdot W$$

以 **平均输入 `4,000` tokens + 平均输出 `400` tokens** 为例，假设单条请求平均占用 KV 长度为 $4000 + 200 = 4200$ tokens（或按峰值安全估算 $4400$），每 token KV Cache 为 `128 KB`（BF16），且稳态到达率 $\lambda = 8$ req/s、平均驻留时间 $W = 4.5$ s：
- 平均并发数 $L = 8 \times 4.5 = 36$
- 平均活跃 KV 显存：$36 \times 4400 \times 128 \times 1024\text{ Bytes} \approx 20.76\text{ GB}$
- 若流量存在 `2.0×` 突发尖峰（P99 Burst Factor），需预留约 **`41.5 GB` 物理 KV 显存**（这还没算模型权重本身与 CUDA Graph / 激活值缓冲！）。

因此在容量规划中必须**同时校验两条红线并取较大卡数**：
1. **算力/带宽卡数**：$N_{\text{perf}} = \lceil \lambda_{\text{peak}} / \text{Goodput}_{\text{per-replica}} \rceil$
2. **显存容量卡数**：$N_{\text{mem}} = \lceil (M_{\text{weights}} + M_{\text{overhead}} + M_{\text{KV,peak}}) / M_{\text{usable-per-GPU}} \rceil$

> 提醒：线上务必使用**开环泊松压测**测得单副本在满足 `TTFT P99 / TPOT P99` 下的最大安全到达率 $\text{Goodput}_{\text{per-replica}}$，切忌用闭环固定并发数替代，压测脚本见 [SGLang 与 vLLM 架构对比与评测方法](/articles/sglang-vs-vllm-architecture/)。

## 四、Prefill / Decode 分离集群（P/D Disaggregation）配比公式

长输入重负载场景下，新到达的 `16K` Prompt Prefill 会打断同卡正在运行的 Decode 流，推高全批 `TPOT`。**P/D 分离**把 Prefill 实例与 Decode 实例拆成两池并通过 RDMA / NVLink 传递 KV Cache（原理参见 [RDMA 与 RoCEv2 无损网络](/articles/rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless/)）：

假设单 Prefill 实例最大达标吞吐为 $G_P$（req/s）、单 Decode 实例在 `TPOT` SLO 下最大达标吞吐为 $G_D$（req/s），则最优集群副本配比近似为：

$$\frac{N_P}{N_D} \approx \frac{G_D}{G_P}$$

- 典型 **RAG / 摘要（输入长、输出短）**：$G_P$ 较低 → **重 P 轻 D**（如 `2P : 1D` 或 `3P : 1D`）；
- 典型 **深度推理 / 长代码生成（输出极长）**：$G_D$ 较低 → **轻 P 重 D**（如 `1P : 3D`）。

## 五、可运行 Python 容量规划器（含 `N+1` 故障冗余与利用率安全水位）

在实际采购中，建议把稳态目标利用率控制在 **`65% ~ 75%`**（利用排队论 $M/M/1$ 的直觉：利用率逼近 `100%` 时等待延迟趋近无穷大），并强制追加 **`+1`（或跨机架 `N+k`）** 节点冗余防止单卡故障雪崩：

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
    """根据开环 Goodput、利特尔法则与冗余水位估算最小 GPU 副本与总卡数。"""
    # 1. Goodput 吞吐约束（留出排队安全水位）
    replicas_for_perf = math.ceil(peak_rps / (replica_goodput_rps * target_util))

    # 2. 利特尔法则估算突发期 KV 显存总量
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

对于跨多副本弹性伸缩与队列级调度，结合 [K8s AI 推理网关与 LWS KV 缓存路由](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/) 与 [分级 KV Cache 卸载（LMCache / Mooncake）](/articles/tiered-kv-cache-offloading-lmcache-mooncake-gds/) 可以进一步把冷前缀溢出到主机 DRAM 或 NVMe，显著抬高单卡有效并发上限。

---

## 常见问题 (FAQ)

### Q1: 为什么 LLM 推理集群利用率不能像离线训练一样跑到 95%？
离线训练是封闭批量计算，只要不 OOM 越高越省钱；在线推理面临随机突发到达（近似泊松/超指数重尾分布）。根据排队论，当平均利用率逼近 `100%` 时排队长度与 `TTFT P99` 急剧发散，通常需将稳态利用率控制在 `65%–75%` 以保留抗突发缓冲。

### Q2: 同一个模型在 `TP=2` 和 `TP=4` 下如何选择更省卡的副本规格？
先看显存能否装下权重与目标并发 KV，再看通信开销：只要单副本能满足 `TPOT` SLO，**更小的 TP 度（例如 `2 × TP=2` 替代 `1 × TP=4`）通常拥有更高的总 Goodput/$**，因为规避了跨卡 AllReduce 同步开销并提高了单故障域弹性。

### Q3: 启用 FP8 / INT4 量化后，容量规划里的 Roofline 拐点会变吗？
会。权重与 KV 从 BF16 降到 FP8 时显存带宽压力减半（Decode 速度大幅提升），同时部分硬件 FP8 Tensor Core 算力翻倍，因此 **算力/带宽比值需按实际目标精度重新查表**，且应先复测模型质量与精度回退。

### Q4: 遇到长尾 64K 上下文请求偶发打爆 KV 池怎么办？
不要为 `1%` 的超长请求给全集群留双倍空闲 HBM。正确做法是**分级池隔离**（把 `>16K` 超长上下文路由至专属大显存池或开启分级 KV 卸载），并设置显式 Admission Control 与流式排队降级。
