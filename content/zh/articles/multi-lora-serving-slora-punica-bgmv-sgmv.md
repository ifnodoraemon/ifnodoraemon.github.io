---
title: "多 LoRA 并发推理架构：S-LoRA、Punica BGMV 与 SGMV 内核实战"
slug: multi-lora-serving-slora-punica-bgmv-sgmv
date: 2026-12-29
tag: 多租户推理
tagClass: tag-cyan
category: 推理系统
series: llm-inference
seriesOrder: 19
description: "深入拆解单基座多租户 LoRA 并发推理引擎：S-LoRA 统一分页显存池、适配器显存计算、Punica BGMV/SGMV 分组矩阵乘核设计、LRU 换入换出与防抖动路由策略。"
updated: 2026-12-29
---

## 一、为什么多租户 SaaS 不能为每个客户部署一个完整副本？

假设平台服务 `500` 个企业客户，每个客户基于 `32B`（BF16 权重约 `64 GB`）开源基座微调了一套私有风格或域知识 LoRA（秩 $r = 16$）。如果傻瓜式地把每个 LoRA 合并进基座独立部署，需要 $500 \times 64\text{ GB} = 32\text{ TB}$ 显存——商业上完全不可行。

**多 LoRA 并发服务（Multi-LoRA Serving）**把共享基座权重常驻显存，仅在运行时为不同请求动态挂载各自的低秩旁路矩阵：

$$y = x W_0 + \frac{\alpha}{r} (x A_i) B_i$$

其中 $W_0 \in \mathbb{R}^{d_{\text{in}} \times d_{\text{out}}}$ 由全部请求共享，而 $A_i \in \mathbb{R}^{d_{\text{in}} \times r}$、$B_i \in \mathbb{R}^{r \times d_{\text{out}}}$ 属于第 $i$ 个请求指定的适配器。

```mermaid
flowchart TB
    subgraph REQ["混合异构 Batch (同一前向步)"]
        R1["Req 1 (LoRA-A)"]
        R2["Req 2 (LoRA-B)"]
        R3["Req 3 (LoRA-A)"]
        R4["Req 4 (Base Only)"]
    end
    subgraph BASE["共享基座算子"]
        W0["x @ W_0 (标准稠密 GEMM, Tensor Core 高效)"]
    end
    subgraph LORA["Punica / S-LoRA 旁路算子"]
        SEG["按 Adapter ID 排序 / 索引映射"]
        SGMV["SGMV (Prefill: 连续变长矩阵乘)"]
        BGMV["BGMV (Decode: 逐 Token 聚合访存)"]
    end
    REQ --> W0
    REQ --> SEG
    SEG --> SGMV
    SEG --> BGMV
    W0 --> SUM["元素级残差相加: y = y_base + scale * y_lora"]
    SGMV --> SUM
    BGMV --> SUM
```

## 二、显存账本：一个 Rank-16 LoRA 到底占多少字节？

严格核算显存（以标准 LLaMA/Qwen 风格 `32B`、`64` 层、隐藏维度 `d = 5120`、FFN `17408`、`7` 个线性投影全挂 `q/k/v/o/gate/up/down` 的近似估算为例；实际按具体模型 `config.json` 的 `num_attention_heads` / `num_key_value_heads` 计算）：

单层仅以简化对称维度 $d_{\text{in}} \approx d_{\text{out}} = 5120$ 举例，一个投影的 $A + B$ 参数量为 $r(d_{\text{in}} + d_{\text{out}}) = 16 \times 10240 = 163{,}840$；乘以 BF16（`2 Bytes`）约为 `320 KB`。以典型 Qwen2.5-32B 级 GQA 架构为例，全 7 投影、64 层、`r = 16`、BF16 完整 LoRA 权重通常在 **`~250–300 MB`** 量级。

> **关键发现**：即便 `1,000` 个独立 LoRA 全部放在主机内存（Host DRAM），也仅需 **`~250–300 GB` DDR5**；GPU HBM 里留出 `8–16 GB` 活跃适配器槽位，即可同时高频服务数十个并发热适配器！

## 三、S-LoRA 统一分页显存池（Unified Paging）

在没有统一分页前，系统必须同时给 **KV Cache** 和 **LoRA 权重** 划出两块死板静态池：一旦某时段请求全是超长文档但只有 `2` 个适配器，LoRA 池闲置浪费；反之高租户并发短文本时，KV 池又白白空转。

**S-LoRA** 借鉴了 [PagedAttention](/articles/pagedattention-memory-virtualization/) 的思想，把 KV Cache 槽位与不同秩（$r=8, 16, 32, 64$）的 LoRA 矩阵切片统一交由**同构分页内存池（Unified Memory Pool）**按需分配：
- **页宽对齐**：将固定内存页大小匹配模型隐藏维度，按秩的倍数分配连续页段；
- **消除外部碎片**：适配器逐出后释放的页立刻可以被 KV Cache 复用（反之亦然）；
- **异步 PCIe 预取**：趁 GPU 执行第 $t$ 层计算时，通过独立 CUDA Stream 异步 DMA 拉取下一批需要激活的 LoRA 权重，掩盖主机到显卡的传输延迟（前提是启用了 Pinned Memory）。

## 四、Punica 核心内核：BGMV 与 SGMV 到底差在哪里？

如果直接在 PyTorch 里写 `for i in batch: y[i] += x[i] @ A[id[i]] @ B[id[i]]`，会触发几十上百次微小 CUDA Kernel Launch，Launch 开销与重复读取把延迟直接打爆。**Punica** 设计了两类专用融合算子分别应对 **Decode** 与 **Prefill**：

| 内核类型 | 适用阶段 | 输入形状特征 | 瓶颈类型 | 核心设计 |
|------|------|------|------|------|
| **BGMV**（Batched Gather Matrix-Vector） | **Decode** | 每个请求仅 `1` token；`batch` 中不同请求可能散落指向不同 LoRA | **HBM 带宽受限（Memory-Bound）** | 按 `indices[b]` 直接从分页 LoRA 池收集 $A_{id}$ / $B_{id}$ 切片；单次 Launch 并发算完整个异构 Batch |
| **SGMV**（Segmented Gather Matrix-Vector） | **Prefill / Chunked Prefill** | 相同 LoRA 的连续请求段各含数百至数千 tokens | **算力与访存混合受限** | 先对 Batch 按 `adapter_id` 排序打包成段偏移 `seg_indptr`，让同一适配器复用共享内存块并启用 Tensor Core MMA 瓦片计算 |

### 用 Python/Triton 直观理解 BGMV 融合索引逻辑

下面这段简化参考内核（生产部署请直接使用 vLLM / SGLang 内置经调优的 Punica CUDA/Triton 实现）演示**一次 Kernel Launch 完成多租户 `x_b @ A_{lora_id[b]}` 分组访存计算**的思路：

```python
import torch
import triton
import triton.language as tl

@triton.jit
def bgmv_shrink_demo_kernel(
    x_ptr,          # [B, D_IN]
    a_pool_ptr,     # [NUM_SLOTS, R, D_IN] (row-major LoRA-A pool)
    out_ptr,        # [B, R]
    slot_ids_ptr,   # [B], -1 表示无 LoRA (Base 模型直通)
    stride_xb, stride_xd,
    stride_as, stride_ar, stride_ad,
    stride_ob, stride_or,
    D_IN: tl.constexpr,
    R: tl.constexpr,
    BLOCK_D: tl.constexpr,
):
    bid = tl.program_id(0)
    rid = tl.program_id(1)
    slot = tl.load(slot_ids_ptr + bid)
    if slot < 0:
        tl.store(out_ptr + bid * stride_ob + rid * stride_or, 0.0)
        return

    acc = tl.zeros((BLOCK_D,), dtype=tl.float32)
    for d_start in range(0, D_IN, BLOCK_D):
        offs_d = d_start + tl.arange(0, BLOCK_D)
        mask = offs_d < D_IN
        x = tl.load(x_ptr + bid * stride_xb + offs_d * stride_xd, mask=mask, other=0.0).to(tl.float32)
        a = tl.load(
            a_pool_ptr + slot * stride_as + rid * stride_ar + offs_d * stride_ad,
            mask=mask,
            other=0.0,
        ).to(tl.float32)
        acc += x * a
    tl.store(out_ptr + bid * stride_ob + rid * stride_or, tl.sum(acc, axis=0))
```

## 五、生产部署头号杀手：LoRA Thrashing（适配器抖动）与路由策略

假设单卡 LoRA 槽位容量 `max_loras = 16`，而瞬间涌来 `40` 个不同客户的请求，且网关采用无状态随机轮询（Round-Robin）：
- **灾难现象**：每步 Batch 都在疯狂把旧 LoRA 逐出、从 CPU 内存通过 PCIe 换入新 LoRA，**PCIe 带宽（~32–50 GB/s）瞬间被打满**，Decode `TPOT` 飙升 5–10 倍！

生产级防抖动四件套：
1. **适配器亲和路由（Adapter-Aware Consistent Hashing）**：在网关层（见 [K8s AI 推理网关与 LWS 路由](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)）按 `model/lora_id` 做带虚拟节点的一致性哈希，让同一租户热请求稳定落在同一个副本组；同时保留**热点溢出保护**（某大租户超单卡容量时才溢流至备用节点）。
2. **LoRA-Aware 批处理调度（Admission Control）**：等待队列中优先接纳**已在显存热槽位**或**正在预取完成**的请求，对冷适配器做轻微批量聚合再一次性激活，避免单条冷请求把整个 Batch 拖死。
3. **显存预算双水位**：在 vLLM 中合理调配 `--enable-lora`、`--max-loras`（同时激活进前向步的槽位）、`--max-cpu-loras`（主机 DRAM 缓存池）与 `--max-lora-rank`。
4. **冷启动可观测指标**：Prometheus 必采 `lora_cache_hit_rate`、`lora_swap_latency_ms`、`lora_eviction_count_per_sec`；一旦 `eviction_count` 飙升，先检查网关路由粘性再考虑加卡。

---

## 常见问题 (FAQ)

### Q1: 多 LoRA 并发服务和把 LoRA 提前 merge 进基座权重相比，延迟会增加多少？
在高度优化的 Punica/S-LoRA 融合核下，常规秩（`r = 8 ~ 32`）且全部热命中显存时，旁路计算相对共享基座 GEMM 的开销通常较小（尤其是 Decode 阶段受限于基座大权重带宽读取）；但若出现 **LoRA Thrashing（频繁 PCIe 换入换出）** 或混入大量超大秩（`r = 128+`）适配器，延迟会急剧恶化。

### Q2: 同一个 Batch 里可以同时混合“无 LoRA 基座请求”和多个不同秩的 LoRA 请求吗？
可以。通过索引掩码（例如无适配器槽位标为 `-1`）与统一分页池按秩对齐管理，vLLM 与 SGLang 均支持在同一步前向里混跑 Base 请求与不同 LoRA；不过统一限制 `max_lora_rank` 可降低内核分支与显存对齐碎片。

### Q3: 网关层用“前缀缓存亲和”还是“LoRA ID 亲和”做路由？
多租户 LoRA 集群通常把 **LoRA ID 作为主分片维度**（保证热权重不抖动），再在同适配器副本池内按 **Prefix Hash 做次级亲和**。因为相比可被重算的 KV Prefill，跨节点频繁 DMA 换入数百 MB 的 LoRA 权重对 PCIe 带宽与尾延迟破坏更大。

### Q4: 什么时候应该放弃 Multi-LoRA 改为独立合并部署（Merged Checkpoint）？
当某个核心租户流量已经稳定打满多张 GPU、其单卡 QPS 足以独立支撑高 Batch 利用率时，将该租户 LoRA 离线合并进基座并单独部署成专属池（还可顺带享受 AWQ/FP8 对合并后全权重的量化加速），性能与故障隔离往往优于混部。
