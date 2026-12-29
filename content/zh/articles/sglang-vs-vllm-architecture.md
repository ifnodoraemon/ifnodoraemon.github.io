---
title: "SGLang 与 vLLM 架构对比：前缀缓存、结构化输出与评测方法"
slug: sglang-vs-vllm-architecture
date: 2026-09-18
tag: 引擎架构
tagClass: tag-cyan
category: 推理系统
series: llm-inference
seriesOrder: 18
description: "深度拆解 vLLM V1（EngineCore、扁平 Token 预算、Piecewise CUDA Graph）与 SGLang（RadixCache、零开销重叠调度、Jump-Forward），并给出开环 Poisson 与闭环并发可复现评测脚本。"
featured: true
featuredStats:
  - label: 比较引擎
    value: 2
  - label: 缓存机制
    value: APC / Radix
  - label: 评测方式
    value: 复现设计
updated: 2026-12-29
---

## 一、核心架构差异总览：两条演化路径

在生产级开源 LLM 推理引擎赛道中，**vLLM（尤其是 V1 架构）**与 **SGLang** 均已支持连续批处理、Chunked Prefill、前缀缓存、投机解码与结构化输出，但二者的内核调度哲学存在清晰分工：

- **vLLM V1**：以**工程通用性与执行隔离**为中心，将 API 进程与 `EngineCore` 解耦，采用无预填充/解码硬划分的**统一扁平 Token 预算调度器**、基于**哈希链的块级 APC（Automatic Prefix Caching）**与 **Piecewise CUDA Graph**（保留动态 Attention 分支同时固化线性层与 MLP）。
- **SGLang**：以**高复用结构化 Agent 负载与极致 CPU 开销压缩**为中心，围绕 **RadixAttention（基数树前缀缓存）**构建 `sglang-router` 缓存感知路由、**Zero-Overhead Overlap Scheduler（CPU 调度与 GPU Kernel 异步重叠）**，并在受约束解码中深度融合 **Jump-Forward（确定性前缀跳过）**。

```mermaid
flowchart TB
    subgraph VLLM["vLLM V1 架构"]
        VA["API Server (Tokenizer / Detokenizer)"] --> VB["EngineCore (独立进程 / ZMQ)"]
        VB --> VC["统一扁平 Token 预算调度 (Unified Scheduler)"]
        VC --> VD["链式哈希块缓存 (Chained-Hash APC)"]
        VD --> VE["Piecewise CUDA Graph 执行"]
    end
    subgraph SGLANG["SGLang 架构"]
        SA["sglang-router (缓存感知树路由)"] --> SB["Overlap Scheduler (CPU 提前排程)"]
        SB --> SC["RadixCache (LRU 基数树前缀共享)"]
        SC --> SD["XGrammar / Jump-Forward 跳跃解码"]
        SD --> SE["CudaGraphRunner + FlashInfer"]
    end
```

## 二、前缀复用底层：Chained-Hash APC vs RadixCache

两套引擎都依赖**页式 KV Block**（物理显存非连续），但在索引数据结构与逐出策略上截然不同：

| 对比维度 | vLLM V1 APC（哈希链块表） | SGLang RadixCache（压缩基数树） |
|------|------|------|
| **索引结构** | 固定大小 Block（如 `16` tokens）的链式哈希：`hash(parent_hash, block_tokens)` | 压缩前缀树（Compressed Trie），边长度可变，按公共前缀动态分裂/合并节点 |
| **匹配粒度** | 按 Block 边界对齐，尾部不足一个 Block 的部分不参与复用 | 支持任意前缀切分匹配（仍按页分配物理 KV），对极短公共前缀或高频分支更灵活 |
| **驱逐策略** | 基于引用计数的 LRU 自由块队列回收 | 引用计数为 `0` 的**叶子节点优先按 LRU 逐出**，天然保留高扇出共享根前缀 |
| **多节点路由配合** | 依赖上层 Gateway（如 Prefix-Aware Router）按前缀哈希亲和分发 | 原生配套 `sglang-router`（近似前缀树路由 / 负载均衡回退） |
| **查找复杂度** | $O(L / B)$ 哈希表查表，极易实现与并行化 | 树深度通常远小于 token 数（随分支点增长），但极端并发分叉下需锁与内存管理优化 |

> **关键工程提醒**：不论采用 APC 还是 RadixCache，只要客户端在 System Prompt 顶部插入动态时间戳、随机 `request_id` 或变更 JSON 工具顺序，前缀命中率就会从 `80%+` 瞬间跌至 `0%`。详细内存管理与分页原理参见 [vLLM 生产级部署全指南](/articles/vllm-serving-guide/) 与 [PagedAttention 原理剖析](/articles/pagedattention-memory-virtualization/)。

## 三、调度器与 CPU 瓶颈：EngineCore 隔离 vs Zero-Overhead Overlap

在高并发短输出场景下（例如单卡每秒处理上百个请求），**Python 控制面的调度、元数据打包与采样准备耗时很容易盖过 GPU Decode Kernel 耗时**，造成 GPU 利用率锯齿抖动（Bubble）。

1. **vLLM V1 的解法**：
   - **进程解耦**：把 HTTP 解析、分词、反分词与流式 SSE 全部放到前端进程，让 `EngineCore` 专注无锁循环调度，避免 GIL 竞争。
   - **扁平 Token 预算**：不再区分独立的 `prefill` 与 `decode` 队列，每步统一按 `max_num_batched_tokens` 分配各请求要推进的 token 数，新请求只要有空闲预算即可切块插队，显著抑制长 Prompt 对 Decode 尾延迟（TPOT）的尖峰冲击。
   - **Piecewise CUDA Graph**：传统全图 CUDA Graph 难以兼容可变长度 FlashAttention 元数据；分段图只把 Attention 之外的算子（RMSNorm、QKV 投影、RoPE、MoE/MLP）录成 Graph，既保留动态批处理灵活性，又吃下绝大部分 Launch Overhead 优化。
2. **SGLang 的解法**：
   - **Zero-Overhead Overlap Scheduler**：利用双流/异步队列在 GPU 执行第 $t$ 步 Decode 时，CPU 并发完成第 $t+1$ 步的 Radix 匹配、Batch 元数据构建与输入拷贝，几乎隐藏了全部 Python 调度气泡。
   - **Cache-Aware 调度顺序**：调度队列优先排入前缀命中深度最高的等待请求（最长匹配优先 LPM 启发式），在请求潮汐期提高物理显存复用率并减少重复 Prefill 算力消耗（但需注意配合防饥饿机制保护冷启动长尾请求）。

## 四、结构化输出与 Jump-Forward 跳跃机制

当业务要求严格输出 JSON Schema 或函数调用参数时，两套引擎均支持集成 **XGrammar**（基于下推自动机 FSM / 上下文无关文法 CFG 的位掩码预计算），但工程细节不同：

- **Token 掩码开销**：在每步 Decode 采样前，把当前文法状态合法的 token 集合映射到词表 logit mask，将非法 token 置为 $-\infty$。具体压缩编译原理见 [结构化输出与受约束解码（XGrammar / FSM）](/articles/structured-output-constrained-decoding-xgrammar-fsm/)。
- **Jump-Forward（确定性字符快进）**：在输出 JSON 时，诸如 `{"status": "`、`", "score": ` 等键名和分隔符在语法上往往只有唯一确定后继字符。SGLang 允许引擎跳过逐 token 采样循环，**直接把整段确定性字符串作为单次 Prefill 前向塞回 KV Cache**，在字段冗长的 JSON 负载下能显著缩短输出步数（仍需警惕多 token 边界与 Tokenizer 切分一致性）。

## 五、最小可运行部署基线（以官方文档核对参数）

升级版本前请先查阅各项目当前发行说明，切勿把历史小版本 CLI 参数直接照搬进生产流水线：

```bash
# vLLM（V1 架构基线示例）
python3 -m vllm.entrypoints.openai.api_server \
  --model Qwen/Qwen4-35B-A3B \
  --enable-prefix-caching \
  --enable-chunked-prefill \
  --max-num-batched-tokens 8192 \
  --port 8000

# SGLang（RadixAttention + Overlap 基线示例）
python3 -m sglang.launch_server \
  --model-path Qwen/Qwen4-35B-A3B \
  --attention-backend flashinfer \
  --port 30000
```

多副本场景下还应配合 KV 缓存感知路由网关部署，参见 [K8s AI 推理网关与 LWS KV 缓存路由实战](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)。

## 六、可复现评测方法：为什么闭环并发测不出真实 SLO？

很多团队用“固定并发 `concurrency=64` 死循环发请求”做选型对比，这在统计上存在致命缺陷：**闭环（Closed-Loop）测试隐藏了排队积压效应**——一旦引擎变慢，发送速率会自动跟着变慢，掩盖真实的 `TTFT P99` 爆炸。

生产验收必须使用**开环泊松到达（Open-Loop Poisson Arrival）**，固定到达率 $\lambda$（req/s），独立测出三组场景：
1. **冷缓存基准（Cold Cache）**：每条请求使用唯一前缀 UUID，测量纯 Prefill 与显存带宽极限；
2. **多轮暖缓存基准（Warm Shared Prefix）**：模拟真实 Agent 负载（如 `8K` 固定系统前缀 + 多轮递增历史）；
3. **混合结构化输出**：携带真实 JSON Schema 约束，观察 Grammar 编译冷启动与稳态 `TPOT`。

下面给出一段零第三方依赖之外仅需 `aiohttp` 的可复现开环压测脚本，支持严格记录 `TTFT`、`TPOT` 与 `Goodput`（满足 SLO 的请求占比）：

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
            # 按指数分布生成开环 Poisson 到达间隔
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
    # 对比时分别指向 vLLM (:8000) 与 SGLang (:30000)，保持 seed、镜像与硬件完全一致
    asyncio.run(run_open_loop("http://127.0.0.1:8000/v1/chat/completions", "Qwen/Qwen4-35B-A3B"))
```

关于如何把上述 `Goodput` 曲线换算成 GPU 卡数采购与多租户弹性容量规划，请继续阅读后续章节 [LLM 推理 SLO、Goodput 与容量规划](/articles/llm-inference-slo-goodput-capacity-planning/)。

---

## 常见问题 (FAQ)

### Q1: SGLang 一定比 vLLM 更快吗？
不一定。两者在主流模型和硬件上差距高度依赖工作负载形态：高比例共享前缀、多轮 Agent 树状分叉及长确定性 JSON 输出往往更有利于 SGLang 的 RadixCache 与 Jump-Forward；而在极端异构模型生态、多硬件平台兼容以及需要与复杂自定义算子或网关深度集成的集群中，vLLM V1 的 `EngineCore` 与生态广度常具优势。务必在同一硬件、同量化格式与开环负载下实测。

### Q2: 为什么基准测试要同时报告冷缓存、暖缓存和 `TTFT P99`？
只报均值吞吐或暖缓存最佳数字会彻底掩盖真实生产体验。冷缓存测试暴露纯 Prefill 算力瓶颈，暖缓存测试检验前缀复用收益，而 `TTFT P99` 与 `Goodput` 才反映高峰期用户是否正在经历不可接受的排队卡顿。

### Q3: 为什么闭环压测（固定并发数）容易高估引擎的真实承载能力？
闭环测试中“只有上一条请求完成才发下一条”，一旦服务器排队变慢，请求到达速率自动下降，形成自我节流假象。真实线上流量遵循近似泊松分布的开环到达，不会因为你推理慢就主动礼让；一旦到达率超过服务率 $\mu$，队列会无界堆积并击穿 SLO。

### Q4: 开启 Prefix Caching 后为什么有时命中率依然很低？
最常见原因是请求头部的动态字段破坏了字节/Token 级前缀一致性（例如注入当前秒级时间戳、用户 ID、随机工具顺序），或上层负载均衡采用无状态轮询把相同会话打到了不同推理副本，导致本地 KV 树缓存无法跨节点命中。
