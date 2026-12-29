---
title: "别拿“峰值吞吐”去买显卡：用 Goodput、Roofline 和利特尔法则算准 GPU 数量"
slug: llm-inference-slo-goodput-capacity-planning
date: 2026-12-29
tag: 容量规划
tagClass: tag-cyan
category: 推理系统
series: llm-inference
seriesOrder: 20
description: "脱离延迟上限吹吞吐，就像堵成停车场再吹高速上有两万辆车。手把手算一遍 H100 Roofline 拐点、利特尔法则并发 KV 显存、P/D 分离配比，附可运行 GPU 采购计算器。"
updated: 2026-12-29
---

## 拿“单卡 10,000 tok/s”的 PPT 买完卡，上线第一天就被骂翻

不少团队做容量规划，喜欢拿离线压测跑出来的最大输出吞吐去拍板买卡。结果上线第一天用户全在吐槽：“发完消息转圈 5 秒才出第一个字，蹦字还一卡一卡。”

原因特别直白：**脱离了延迟要求谈吞吐，就像把高速路堵成停车场，然后吹嘘“我这条路上同时跑着两万辆车”。**

真能给你赚钱的只有**按时交卷的那部分流量**——行话叫 **Goodput**：

$$\text{Goodput} = \frac{\#\{\text{req} : \text{TTFT} \le S_{\text{TTFT}} \;\land\; \text{TPOT} \le S_{\text{TPOT}}\}}{\Delta T_{\text{window}}}$$

不同业务对延迟的忍耐度差很远：

| 业务类型 | 首字 `TTFT P99` 要求 | 逐字 `TPOT P99` 要求 | 主要卡在哪 |
|------|------|------|------|
| **实时聊天 / IDE 补全** | `<= 500 ms` | `<= 30 ms`（`>33 tok/s`） | 排队延迟、显存带宽 |
| **多步 Agent / RAG 问答** | `<= 1.5 s` | `<= 45 ms`（`>22 tok/s`） | 共享前缀、长 Prompt 首字 |
| **离线批处理（总结/抽字段）** | 没硬限制 | 没硬限制 | 拉满 `Batch` 吃干算力 |

```mermaid
flowchart LR
    A["真实开环流量 (RPS, 长短分布)"] --> B["Prefill 首字 (拼算力)"]
    A --> C["Decode 吐字 (拼显存带宽)"]
    B --> D{"TTFT 达标没?"}
    C --> E{"TPOT 达标没?"}
    D --> F["真正算数的 Goodput"]
    E --> F
    F --> G["利特尔法则 L = λW -> KV 显存 + 总卡数"]
```

---

## 一、算一遍 H100 的 Roofline 拐点：为什么吐字时显卡 99% 时间在干等？

拿 **NVIDIA H100 SXM5（80 GB HBM3）** 公开规格算（不算 2:4 稀疏）：
- BF16 峰值算力：$F_{\text{peak}} = 989\text{ TFLOPS}$
- HBM3 显存带宽：$B_{\text{peak}} = 3.35\text{ TB/s}$

把算力除以带宽，就是著名的**拐点（Ridge Point）**：

$$I_{\text{ridge}} = \frac{989 \times 10^{12}}{3.35 \times 10^{12}} \approx 295.2\text{ FLOPs/Byte}$$

什么意思？每从显存搬 1 个字节进来，你至少得做 **295 次计算**，才对得起这趟搬运。对于 BF16（`2 Bytes/参数`）的稠密模型，一次处理 $N$ 个 Token 时，算力密度大概就是 $N\text{ FLOPs/Byte}$：

- **Prefill（比如一次塞 `2048` 个 Token）**：$2048 \gg 295.2$，算力彻底吃满，这叫**拼算力**；
- **单条 Decode（一次只吐 `1` 个 Token）**：$1 \ll 295.2$，**算力单元闲得发慌，全卡时间都在等显存把权重搬过来**——这叫**拼带宽**。想让 GPU 干活划算，就得靠拼大并发 Batch（逼近几百路，同时别忘了 KV 也在吃带宽）。

> **MoE 的小差异**：像 `Qwen4-35B-A3B` 这种 `35B` 总参 / `3B` 激活模型，单个请求只读 3B 权重；但并发 Batch 一大，不同请求挑中不同专家，实际搬运量会慢慢往全量靠拢。

---

## 二、利特尔法则算显存：并发高峰时到底要留多少 KV Cache？

假设你系统稳态每秒进来 $\lambda = 8$ 条请求，每条平均在卡上待 $W = 4.5$ 秒才吐完。那平均同时在卡上挂着的请求数就是：

$$L = \lambda \cdot W = 8 \times 4.5 = 36\text{ 条}$$

假设平均每条 `4,000` 输入 + `400` 输出（按 `4,400` token 预留安全余量），每 token 的 BF16 KV Cache 占 `128 KB`：
- 平时稳态活跃 KV：$36 \times 4400 \times 128 \times 1024\text{ Bytes} \approx 20.76\text{ GB}$；
- 高峰期要是来个 `2×` 流量毛刺：光 KV 就得预留 **`~41.5 GB`**（这还没算模型权重和激活值缓冲！）。

所以算卡数永远要算两条线，**谁大听谁的**：
1. **吞吐达标要几张卡**：$N_{\text{perf}} = \lceil \lambda_{\text{peak}} / \text{Goodput}_{\text{per-replica}} \rceil$
2. **显存装得下要几张卡**：$N_{\text{mem}} = \lceil (M_{\text{weights}} + M_{\text{overhead}} + M_{\text{KV,peak}}) / M_{\text{usable-per-GPU}} \rceil$

切记：`replica_goodput_rps` 必须用**开环泊松压测**测出来，别拿闭环固定并发数糊弄自己（脚本见 [SGLang 与 vLLM 对比及开环压测](/articles/sglang-vs-vllm-architecture/)）。

---

## 三、Prefill / Decode 分离池怎么配比例？

长输入一多，新进来的 `16K` 提示词会把正在吐字的老请求直接卡顿。**P/D 分离**干脆把干首字（P）和干吐字（D）的卡拆成两个池，中间走高速 RDMA 传 KV（原理看 [RDMA 与 RoCEv2 无损网络](/articles/rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless/)）。

配卡比例很简单：如果单台 P 副本能顶 $G_P$ RPS，单台 D 副本能顶 $G_D$ RPS，两边吞吐要拉齐就是：

$$\frac{N_P}{N_D} \approx \frac{G_D}{G_P}$$

- **RAG / 文档摘要（输入长、输出短）**：P 干活慢 → 多配 P（常见 `2P:1D` 或 `3P:1D`）；
- **深度推理 / 长代码生成（输出极长）**：D 干活慢 → 多配 D（常见 `1P:3D`）。

---

## 四、直接能跑的 GPU 采购估算脚本（含 `N+1` 灾备冗余）

线上排队论有个铁律：利用率越逼近 `100%`，等待延迟涨得越像垂直起飞。所以平时稳态水位留到 **`65%–75%`**，再多加至少 `1` 个冗余副本防单卡突然挂掉：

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
    """同时卡死 Goodput 吞吐线、KV 显存线、排队余量和故障冗余，算出最少几张卡。"""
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

配好卡之后，再搭上 [K8s 推理网关与 LWS 缓存路由](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/) 和 [分级 KV 卸载（LMCache / Mooncake）](/articles/tiered-kv-cache-offloading-lmcache-mooncake-gds/)，偶发冷请求就能溢出到内存/NVMe，不用为了 1% 的长尾白买一堆空显卡。

---

## 常见问题 (FAQ)

### Q1: 推理集群为啥不能像离线训练一样把利用率拉到 95%？
离线训练是自己给自己喂满 batch，不 OOM 就稳赚；在线推理面对的是扎堆来的随机流量，平均利用率一逼近 `100%`，排队时间和首字延迟立马飙到没法看。留出 `65%–75%` 水位是买平安。

### Q2: 同样装得下模型，`TP=2` 和 `TP=4` 怎么选更省钱？
只要 `TP=2` 显存够用且吐字速度达标，**尽量用小 TP（比如 `2 份 TP=2` 代替 `1 份 TP=4`）**。少跨卡同步一次少点通信损耗，而且挂了一张卡也只损失一半容量。

### Q3: 改成 FP8 / INT4 量化后，上面的 Roofline 拐点得重算吗？
得重算。降到 FP8 权重和 KV 带宽压力直接减半，支持的显卡算力还翻倍，算力/带宽比值变了，记得先验证完精度没掉再按新数字砍卡数。

### Q4: 偶尔进来一条 64K 超长请求怕打爆显存，咋办？
别为了 `1%` 的超长请求给全集群留双倍显存。把 `>16K` 的长请求单独路由去专属大显存池（或者开分级 KV 卸载），再加个准入排队限流。
