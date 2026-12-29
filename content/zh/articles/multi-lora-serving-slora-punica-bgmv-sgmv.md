---
title: "多 LoRA 并发推理：一台机器怎么同时服务 500 个客户而不炸显存"
slug: multi-lora-serving-slora-punica-bgmv-sgmv
date: 2026-12-29
tag: 多租户推理
tagClass: tag-cyan
category: 推理系统
series: llm-inference
seriesOrder: 19
description: "500 个客户各微调一套 32B LoRA，全合并部署得 32TB 显存，拆开算其实每家只多不到 300MB。聊聊 S-LoRA 统一分页池、Punica 的 BGMV/SGMV 内核和防 PCIe 抖动路由。"
updated: 2026-12-29
---

## 500 个客户，非得买 32TB 显存吗？

假设你做了个企业 SaaS，500 家客户都在 `32B` 模型（BF16 约 `64 GB` 权重）上微调了一套专属客服 LoRA。

要是傻乎乎把每个 LoRA 合并进基座、一人起一个独立服务，光是装权重就要 $500 \times 64\text{ GB} = 32\text{ TB}$ 显存——公司还没赚钱，卡钱先烧破产了。

好在 LoRA 的数学结构天生适合拼车：**大家共用一份 `64 GB` 的基座 $W_0$，每家只带俩小薄片 $A_i, B_i$**。同一批请求进来，基座算一遍，各家再把自己的小旁路加上去：

$$y = x W_0 + \frac{\alpha}{r} (x A_i) B_i$$

```mermaid
flowchart TB
    subgraph REQ["同一批混进来的请求"]
        R1["请求 1 (客户 A 的 LoRA)"]
        R2["请求 2 (客户 B 的 LoRA)"]
        R3["请求 3 (客户 A 的 LoRA)"]
        R4["请求 4 (纯基座无 LoRA)"]
    end
    subgraph BASE["共享主干"]
        W0["x @ W_0 (算一遍大家全用)"]
    end
    subgraph LORA["Punica / S-LoRA 旁路"]
        SEG["按 LoRA ID 分类索引"]
        SGMV["SGMV (Prefill: 同客户的凑一块算)"]
        BGMV["BGMV (Decode: 一次核函数全收集)"]
    end
    REQ --> W0
    REQ --> SEG
    SEG --> SGMV
    SEG --> BGMV
    W0 --> SUM["相加输出结果: y = y_base + scale * y_lora"]
    SGMV --> SUM
    BGMV --> SUM
```

---

## 一、先算账：一个 rank-16 LoRA 到底占多大？

拿常见 `32B`（64 层、隐藏维度 `d = 5120`、GQA 架构）粗算一下：简化到对称维度 $d_{\text{in}} \approx d_{\text{out}} = 5120$、秩 `r = 16`、BF16（`2 Bytes`），一个线性层的 $A + B$ 只有 $16 \times 10240 = 163{,}840$ 个参数，差不多 **`320 KB`**。全部 7 个投影（`q/k/v/o/gate/up/down`）× 64 层算下来，一套完整 LoRA 通常也就 **`250–300 MB`**（精确字节数按具体模型 `config.json` 算）。

这账一算出来，世界都亮了：
- `1,000` 个客户的 LoRA 全塞在主机内存 DDR5 里，只要 **`250–300 GB`**；
- 显卡 HBM 里匀出 `8–16 GB` 当热缓存，就能同时接住几十个活跃客户！

---

## 二、S-LoRA 统一分页：别让显存分成两块互相干瞪眼

早期的笨办法是把显存硬切成两半：一半专存 KV Cache，一半专存 LoRA。结果白天长文档一多、只来了 2 个客户，LoRA 池闲到长草，KV 池却先 OOM 了；晚上几十个小客户涌进来，情况又倒过来。

**S-LoRA** 直接把 [PagedAttention](/articles/pagedattention-memory-virtualization/) 的分页池扩成一家人——**KV Cache 和不同秩（`r = 8, 16, 32, 64`）的 LoRA 切片住同一个页池**：
- 踢掉一个冷 LoRA 腾出来的页，下一毫秒就能拿去存 KV Cache；
- 顺便开一条异步 CUDA Stream，GPU 在算第 `t` 层时提前通过 PCIe 把下一批要用的 LoRA 从内存拉上来（前提是用了 Pinned Memory）。

---

## 三、Punica 内核：BGMV 和 SGMV 到底区别在哪？

你要是在 PyTorch 里写 `for i in batch: y[i] += x[i] @ A[id[i]] @ B[id[i]]`，一次前向能冒出几十上百次微小 Kernel Launch，光启动开销就把延迟拖垮了。

**Punica** 专门写了俩融合算子，一个管 Decode，一个管 Prefill：

| 算子 | 用在哪个阶段 | 进来啥形状 | 卡在哪 | 人话原理 |
|------|------|------|------|------|
| **BGMV** | **Decode** | 每人只吐 1 个 token，各用各的 LoRA | **显存带宽** | 一次 Launch 按索引表各找各的 $A/B$，一口气全算完 |
| **SGMV** | **Prefill** | 一段请求几百上千 token，共用同一个 LoRA | **算力 + 带宽** | 先按 `adapter_id` 排好队打包成连续段，喂满 Tensor Core 瓦片 |

下面这段简化的 Triton 核函数（上线直接用 vLLM / SGLang 自带调优版就行），一看就懂 BGMV 怎么用**一次启动**搞定混杂的不同客户：

```python
import torch
import triton
import triton.language as tl

@triton.jit
def bgmv_shrink_demo_kernel(
    x_ptr,          # [B, D_IN]
    a_pool_ptr,     # [NUM_SLOTS, R, D_IN]
    out_ptr,        # [B, R]
    slot_ids_ptr,   # [B], -1 表示纯基座请求, 不挂 LoRA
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

---

## 四、上线最容易翻车的坑：LoRA 疯狂换进换出打爆 PCIe

假设单卡槽位 `max_loras = 16`，同时涌进 40 个不同客户的请求，前面网关还用无脑轮询——灾难现场立马出现：每一步都在把旧 LoRA 踢出去、走 PCIe（总共也就 `~32–50 GB/s`）拽新的进来，**Decode 延迟直接飙 5–10 倍**，行话叫 LoRA Thrashing。

治这毛病就四招：
1. **网关按 `lora_id` 沾黏路由**：用一致性哈希把同一个客户尽量固定派到同一组副本（网关架构见 [K8s 推理网关与 LWS 路由](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)）；只有某大客户自己就把单卡打满了，才往备用节点溢出。
2. **调度器偏心热槽位**：排队时优先放已经在显存里的请求进去，冷客户稍微攒一小批再一起加载，别让单条冷请求掀翻整锅粥。
3. **调好四个参数**：vLLM 的 `--enable-lora`、`--max-loras`（显存同时激活数）、`--max-cpu-loras`（内存缓存数）、`--max-lora-rank`。
4. **先盯换出指标再买卡**：Prometheus 必须挂 `lora_cache_hit_rate`、`lora_swap_latency_ms` 和 `lora_eviction_count_per_sec`。看见换出暴涨，先修路由粘性。

---

## 常见问题 (FAQ)

### Q1: 动态挂 LoRA 比提前 merge 进基座慢多少？
在 Punica/S-LoRA 融合核下，常见的 `r = 8 ~ 32` 且热命中显存时，多出来那点开销不大（Decode 阶段时间大头都在搬运基座大权重）。真正会让你慢到怀疑人生的，只有 **PCIe 疯狂换进换出** 或者混进了 `r = 128+` 的巨无霸 LoRA。

### Q2: 同一批能同时跑“没挂 LoRA 的基座请求”和好几个不同秩的 LoRA 吗？
能。给没挂的请求标记槽位 `-1` 直接跳过，统一分页池按页对齐管住不同秩就行；不过上线最好把 `max_lora_rank` 限死，少一点内存碎片。

### Q3: 网关该先按“前缀缓存”路由，还是先按 `lora_id` 路由？
多租户场景优先按 **`lora_id`** 分组，同一组副本内部再按前缀哈希分流。因为重算一小段 KV Prefill，远没有跨 PCIe 来回搬几百 MB 的 LoRA 权重那么伤延迟。

### Q4: 什么时候干脆给某个大客户单独 merge 部署算了？
当一家客户的 QPS 自己就能把整张卡吃饱时，直接把他的 LoRA 合并进基座单独开池——顺带还能给合并后的权重上 AWQ/FP8 量化，吞吐和隔离都更好。
