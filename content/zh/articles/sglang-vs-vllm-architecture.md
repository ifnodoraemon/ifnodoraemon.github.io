---
title: "SGLang 与 vLLM 到底差在哪：前缀缓存、结构化输出和别被闭环压测骗了"
slug: sglang-vs-vllm-architecture
date: 2026-09-18
tag: 引擎架构
tagClass: tag-cyan
category: 推理系统
series: llm-inference
seriesOrder: 18
description: "每隔两周网上就吵一遍谁快一倍，点开脚本一看多半是闭环死循环测出来的。拆开对比 vLLM V1 和 SGLang 的调度器、前缀缓存、JSON 快进解码，附开环 Poisson 压测脚本。"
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

## 别先吵谁快一倍，先点开压测脚本看一眼

网上隔三岔五就有帖子喊“SGLang 比 vLLM 快一倍”，过两天又有人发帖反驳。你只要点开他们贴的压测脚本，十有八九会看到 `concurrency=64` 的固定并发死循环——上一条不回来，下一条就不发。

这种测法最容易骗人：**服务器一变慢，客户端发请求的速度跟着自动变慢，把真实线上那种“流量照样涌进来、队列越堆越长”的首字炸裂全藏起来了。**

这篇文章先把两个引擎的真实分工摊开讲明白，最后给你一段能直接拿去跑的**开环泊松压测脚本**，拉回你自己硬件上测，比吵架管用。

---

## 一、两条技术路线，各自偏爱什么场景

**vLLM（V1 架构）**和 **SGLang** 早就都能做连续批处理、Chunked Prefill、前缀缓存、投机解码和约束输出了。真正的差异在设计重心：

- **vLLM V1**：把“稳、通用、好集成”放在第一位。HTTP 解析和分词踢出核心进程，让独立的 `EngineCore` 专注调度；取消独立的 prefill/decode 队列，每步统一按总 Token 预算切块排程；前缀缓存用链式哈希块表（APC）；线性层和 MLP 录成 Piecewise CUDA Graph，保留动态 Attention。
- **SGLang**：把“高前缀复用、压低 Python 调度开销”放在第一位。用压缩基数树 `RadixCache` 管共享前缀，配了缓存感知路由器 `sglang-router`；用 Overlap Scheduler 让 CPU 准备下一步时 GPU 别闲着等；输出长 JSON 时还能用 **Jump-Forward** 一口气跳过固定键名。

```mermaid
flowchart TB
    subgraph VLLM["vLLM V1"]
        VA["API 进程 (分词 / 反分词)"] --> VB["EngineCore (独立进程 / ZMQ)"]
        VB --> VC["统一 Token 预算调度"]
        VC --> VD["链式哈希块缓存 (APC)"]
        VD --> VE["Piecewise CUDA Graph"]
    end
    subgraph SGLANG["SGLang"]
        SA["sglang-router (按前缀找节点)"] --> SB["Overlap Scheduler (CPU 提前排程)"]
        SB --> SC["RadixCache (基数树共享前缀)"]
        SC --> SD["XGrammar + Jump-Forward"]
        SD --> SE["CudaGraphRunner + FlashInfer"]
    end
```

---

## 二、前缀缓存底层：哈希块表 vs 压缩前缀树

底层都是页式 KV Block（物理显存可以不连续，原理见 [PagedAttention 分页显存](/articles/pagedattention-memory-virtualization/)），差在**怎么查、怎么删**：

| 对比点 | vLLM V1 APC（哈希链块表） | SGLang RadixCache（基数树） |
|------|------|------|
| **数据结构** | 按固定块（如 `16` token）做链式哈希：`hash(上一块, 本块)` | 压缩前缀树，公共前缀边长可变，来新分支就分裂 |
| **匹配粒度** | 按块边界对齐，末尾不够一整块的不共享 | 前缀任意位置都能匹配（物理上仍按页存） |
| **显存满了先删谁** | 引用归零的空闲块按 LRU 排队删 | 引用归零的**叶子节点**先删，大伙共同依赖的根前缀天然留着 |
| **多卡多机路由** | 要靠上层网关做前缀哈希亲和 | 自带 `sglang-router`，会按树近似找最热副本 |
| **查表开销** | 哈希查表，简单好并行 | 随分支数增长，高并发分叉时得管好锁 |

> 不管选哪家，只要你在系统提示词第 1 行放动态时间戳或者随机 `request_id`，前缀命中率立马从 `80%+` 掉成 `0%`（详看 [vLLM 生产部署指南](/articles/vllm-serving-guide/)）。

---

## 三、小输出高并发时，卡脖子的常是 Python 而不是显卡

单卡每秒处理上百个短请求时，**GPU 算一步只要几毫秒，Python 打包元数据、准备采样却磨蹭了好几毫秒**，算力卡只能干瞪眼等 Bubbles。

- **vLLM V1 怎么治**：拆进程避开 GIL 抢锁；把 prefill 和 decode 混进同一个 `max_num_batched_tokens` 预算池，新来的长请求只能切块插队，不会一下子卡住正在吐字的老用户；再把 Attention 之外的算子录成 Piecewise CUDA Graph，省掉大量 kernel launch 开销。
- **SGLang 怎么治**：CPU 趁着 GPU 算第 `t` 步，提前在异步流里把第 `t+1` 步的树查找、批次打包和拷数据全干完，几乎不留空泡；排队时还会优先挑“命中前缀最长”的请求先进去（当然也得加防饥饿保护，别把冷请求饿死）。

---

## 四、结构化 JSON 输出和 Jump-Forward 跳跃

两者都能挂 **XGrammar**（提前编译文法状态机，采样前把不合法的 token logit 改成 $-\infty$，原理看 [XGrammar 约束解码](/articles/structured-output-constrained-decoding-xgrammar-fsm/)）。

SGLang 多了一手 **Jump-Forward**：输出 JSON 时，`{"status": "`、`", "score": ` 这种死字符压根不用一个 token 一个 token 慢吞吞解码，它直接整串当成一次 Prefill 塞进 KV Cache，键名越啰嗦省的步数越多（实测前核对一下分词边界有没有被切碎）。

---

## 五、最小启动命令（按你拉取的版本核对参数）

不同小版本的启动参数偶尔改名，上线前先跑 `--help` 确认一遍：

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

多副本部署记得前面架一个缓存感知网关，参考 [K8s 推理网关与 LWS 路由](/articles/k8s-ai-inference-gateway-lws-kv-cache-routing/)。

---

## 六、自己跑一遍才作数：开环 Poisson 压测脚本

真正的线上用户可不会因为你推理慢就客气排队——请求照样按每秒 $\lambda$ 条的速度砸过来。所以公平对比要分开跑三组开环测试：**冷缓存**（每条前缀全唯一）、**暖共享前缀**（模拟多轮 Agent）、**带 JSON Schema 约束输出**。

下面脚本只需装一个 `aiohttp`，直接打印 `TTFT`、`TPOT` 和满足延迟要求的 **Goodput**：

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
            # 指数分布间隔模拟真实的开环 Poisson 到达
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
    # 对比时分别指向 :8000 (vLLM) 和 :30000 (SGLang)，保证硬件、权重、seed 一致
    asyncio.run(run_open_loop("http://127.0.0.1:8000/v1/chat/completions", "Qwen/Qwen4-35B-A3B"))
```

拿到这条 `Goodput` 曲线后，怎么反推到底该买几张卡，移步 [LLM 推理 SLO 与容量规划](/articles/llm-inference-slo-goodput-capacity-planning/)。

---

## 常见问题 (FAQ)

### Q1: SGLang 一定比 vLLM 快吗？
不一定。共享前缀极多、多轮分叉频繁、或者大段固定 JSON 输出，通常 SGLang 顺手；模型冷门异构、硬件五花八门或者重度依赖生态集成，vLLM V1 往往省心。同一台卡、同一个量化版本、同一份开环脚本测完再定。

### Q2: 为什么非要同时报冷缓存、暖缓存和 `TTFT P99`？
只报均值吞吐和暖缓存最好成绩会把真实卡顿全遮住。冷缓存看纯算力上限，暖缓存看复用收益，`TTFT P99` 才反映高峰期用户到底转不转圈。

### Q3: 固定并发压测为什么老高估服务能力？
因为请求一变慢，客户端自己就慢下来了，等于偷偷帮你限流。真实流量不管你卡不卡都会继续往里灌，到达率一旦超过处理上限，队列立马炸掉。

### Q4: 我明明开了 Prefix Caching，命中率怎么还是个位数？
先查两件事：prompt 开头是不是混进了秒级时间戳、用户 ID 或随机工具顺序；以及前面的负载均衡是不是傻轮询，把同一用户的两轮对话发到了两台不同的显卡上。
