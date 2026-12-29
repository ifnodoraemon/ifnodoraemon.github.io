---
title: "Agent 可观测性与调试：接口全返回 200，线上却在偷偷烧钱编假话"
slug: agent-observability-debugging
date: 2026-06-15
tag: 可观测性
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 19
description: "传统监控看 HTTP 报错率，可 Agent 最危险的故障全是 200 OK。聊聊 OpenTelemetry Span 树、跨 MCP 透传 traceparent、省九成存储费的尾部采样，以及零成本复现线上翻车的 Cassette 回放。"
extraTags:
  - Observability
  - Debugging
  - Trajectory Evaluation
  - OpenTelemetry
updated: 2026-12-29
---

## 接口全是 `200 OK`，业务却翻车了

做传统后端服务，盯紧 HTTP 状态码、`p99` 延迟和报错堆栈，大部分故障都能抓个正着。

可换成 AI Agent，**最要命的事故全返回 `HTTP 200 OK`**：
- 模型编了个假参数推进下一步，接口一路绿灯；
- 检索少召回了最关键的那一条退款规定，后面每一步都按错前提认真执行；
- 循环原地查了十二遍数据库，直到超时才停，顺便烧掉好几美元。

所以调试 Agent 不是盯哪一行代码抛了异常，而是把**它这一路怎么想、调了什么工具、每步花了多少钱**原原本本摊开来看。真正够用的观测方案就四件事：统一 Span 格式、跨 MCP 把 Trace 串起来、按结果做尾部采样、还有能离线复现的录制回放。

```mermaid
flowchart TB
    A["入口网关 (生成 traceparent)"] --> B["agent.run (根 Span: run_id / 预算 / 退出原因)"]
    B --> C["context.assemble (前缀哈希 / 缓存命中率)"]
    B --> D["llm.generate (gen_ai.* 字段 / Token / 花费)"]
    B --> E["tool.execute (往 MCP _meta 塞 traceparent)"]
    E --> F["远端 MCP 服务 (子 Span: SQL / Shell / HTTP)"]
    B --> G["eval.guardrail (校验器 / 异步打分)"]
    B --> H["尾部采样器 (100% 故障和慢请求 / 5% 正常)"]
    H --> I["观测平台 (Langfuse / Phoenix / OTel)"]
```

---

## 一、别自造日志格式，直接用现成的 OTel 约定

自己拍脑袋定一套 JSON 日志字段，过俩月换个看板工具全得重写。直接套业界已经对齐的 **OpenTelemetry GenAI（`gen_ai.*`）** 或 **OpenInference**（Langfuse、Arize Phoenix 都认）：

| Span 名字 | 管哪一段 | 必须记下的字段 |
|------|------|------|
| `agent.run` | 整次任务 | `agent.run_id`, `agent.max_steps`, `agent.exit_reason`, `agent.total_cost_usd` |
| `llm.generate` | 单次调模型 | `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `llm.cache_read_tokens`, `llm.prefix_hash` |
| `tool.execute` | 单次调工具 | `tool.name`, `tool.idempotency_key`, `tool.exit_code`, `tool.offloaded_artifact_id` |
| `retrieval.query` | 检索查资料 | `retrieval.index`, `retrieval.top_k`, `retrieval.doc_ids`, `retrieval.rerank_score_max` |
| `guardrail.check` | 校验和安全拦截 | `guardrail.policy`, `guardrail.passed`, `guardrail.violation_code` |

> **脱敏底线**：把手机号、证件号、API Key 和 Bearer Token 的打码规则直接挂在 OTel Collector 上，**先洗干净再落盘**，别等泄漏了再去看板里删日志。

---

## 二、异步任务和 MCP 工具边界，记得把 `traceparent` 递过去

Agent 常常一边用 `asyncio.gather` 并行派子任务，一边走 **MCP** 调远端工具服务。你要是不把 W3C `traceparent` 显式传过去，一条完整调用链瞬间就断成七八截孤儿日志。

- **进程内异步**：Python `contextvars` 会跟着 `asyncio.create_task` 自动走；但往线程池（`run_in_executor`）或消息队列塞活时，得手动把 `carrier` 字典传进去。
- **跨 MCP 调用**：把 `traceparent` 塞进 JSON-RPC 请求的 `_meta` 字段里，服务端收到了再接上同一棵树：

```python
from opentelemetry import trace
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

propagator = TraceContextTextMapPropagator()
tracer = trace.get_tracer("llmgo.agent.runtime")

def build_mcp_call_params(tool_name: str, arguments: dict) -> dict:
    """把当前 traceparent 塞进 MCP _meta，让远端工具接在同一棵树下面。"""
    carrier: dict[str, str] = {}
    propagator.inject(carrier)
    return {
        "name": tool_name,
        "arguments": arguments,
        "_meta": carrier,
    }

def handle_mcp_request(params: dict):
    """MCP 服务端取出上游 traceparent，挂出工具子 Span。"""
    parent_ctx = propagator.extract(params.get("_meta", {}))
    with tracer.start_as_current_span(f"mcp.tool.{params['name']}", context=parent_ctx) as span:
        span.set_attribute("tool.name", params["name"])
        return {"ok": True}
```

MCP 的权限隔离和防提示注入边界，详见 [Agent 安全与 MCP 权限治理](/articles/agent-security-prompt-injection-mcp-permission-governance/)。

---

## 三、算笔存储账：为什么 5% 入口采样会把真故障全扔了？

Agent 日志比普通 HTTP 日志胖太多。算一笔：每天 `100,000` 次运行，每次 `12` 个 Span，每条带输入输出快照 `40 KB`：

$$\text{每天原始量} = 100{,}000 \times 12 \times 40\text{ KB} \approx 48\text{ GB/天} \approx 1.44\text{ TB/月}$$

要省磁盘，很多同学顺手开个“入口 5% 随机采样（Head Sampling）”。结果灾难来了：**真正稀罕的死循环、越权和高额账单，95% 在进门那一刻就被你亲手扔掉了！**

正确玩法是等这次任务跑完，在 Collector 里做**尾部采样（Tail Sampling）**，顺便把大体积正文放对象存储、Span 里只留指针：
1. **100% 留**：报错、撞上 `doom_loop` 或 `budget_exceeded`、触发安全拦截或转人工的；
2. **100% 留**：最慢、最贵的前 `5%`（比如单次超 `$0.50` 或超 `60s`）；
3. **5% 随机留**：其余正常请求，用来盯日常指标有没有悄悄漂移。

算下来（约 `1.5%` 异常 + `5%` 慢贵去重后约 `6%` + `5%` 正常抽样），总保留率大概 **`10.7%`**——**存储费直接砍掉近九成，故障现场一条没丢。**

---

## 四、线上偶发翻车，本地重跑全绿？上 Cassette 录放

最抓狂的调试体验莫过于“线上明明炸了，我本地重跑十遍全通过”——因为模型采样有随机性，网页和数据库状态也早变了。

解决办法特别朴素：**把每次模型返回和工具结果按 `(步号, 类型, 请求哈希)` 录下来**（Cassette 模式）。本地排查时把真实 API 和数据库换成读录音带，**零花费、不碰生产库**，100% 复现第 7 步怎么崩的。改完第 5 步的提示词，还能只放开那一步看看后续怎么变：

```python
import hashlib
import json
from dataclasses import dataclass

@dataclass
class CassetteRecorder:
    path: str
    records: list[dict]

    def record(self, step: int, kind: str, req_payload: dict, resp_payload: dict) -> None:
        digest = hashlib.sha256(
            json.dumps(req_payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()[:16]
        self.records.append({"step": step, "kind": kind, "req_hash": digest, "resp": resp_payload})

    def replay_lookup(self, step: int, kind: str, req_payload: dict) -> dict:
        digest = hashlib.sha256(
            json.dumps(req_payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()[:16]
        for rec in self.records:
            if rec["step"] == step and rec["kind"] == kind and rec["req_hash"] == digest:
                return rec["resp"]
        raise KeyError(f"Cassette miss at step={step}, kind={kind}, req_hash={digest}")
```

---

## 五、别让 Trace 躺着吃灰，每周挑错题进回归集

- **线上盯几条实用指标**：`prefix_cache_hit_rate`（掉下来肯定有人改坏前缀了）、`tool_schema_error_rate`、重复调同一工具的比例，以及用户下一句立刻回“不对/重做”的纠正率。
- **线下每周挑 20–50 条真翻车轨迹**：脱敏洗干净塞进 CI 回归集。以后改提示词、换模型、改工具前先跑一遍，确保修过的老坑别再踩第二遍（评测去偏方法见 [Agent 编排与 Evals](/articles/agent-orchestration-evals/) 和 [大模型评测指南](/articles/llm-evaluation-guide/)）。

---

## 常见问题 (FAQ)

### Q1: 我都存了完整 Prompt 文本日志，干嘛还要折腾 OTel Span 树？
文本日志看不出父子调用关系和耗时大头。一个请求慢了 8 秒，到底是首字 Prefill 慢、上游重试了三次，还是某个 MCP 查库慢？Span 树一眼就能指出来，而且直接对接 Langfuse、Phoenix、Tempo 这些现成工具。

### Q2: 入口采样和尾部采样差在哪？
入口采样一进门就按骰子丢，把 95% 的罕见事故全扔了；尾部采样等任务结束看到结果再决定留不留，花一成左右的存储费留住全部故障现场。

### Q3: 怎么在不烧钱、不动线上库的情况下复现历史偶发 Bug？
用 Cassette 录放模式，把每次 LLM 和工具的输入输出哈希打包存档。本地排障时把 IO 换成读录音带，想测新提示词时只放开目标那一步做对照就行。

### Q4: 存 Agent Trace 最容易触哪条合规红线？
未脱敏就往第三方平台吐数据。把钥匙、证件号、私有代码的打码放到 OTel Collector 入口，大体积正文单独加密存对象存储并设好自动过期时间。
