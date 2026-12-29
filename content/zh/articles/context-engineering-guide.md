---
title: Context Engineering 实战指南：把上下文窗口当 RAM 管理
slug: context-engineering-guide
date: 2026-06-15
tag: 上下文工程
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 5
description: "将上下文窗口建模为 Agent 虚拟内存：系统拆解 Write/Select/Compress/Isolate 四大原语、字节级 Prefix Cache 稳定性规则、注意力熵与 Lost-in-the-Middle、产物指针卸载、轨迹压缩 Schema 与子 Agent 隔离实现。"
extraTags:
  - Context Engineering
  - Memory Management
  - RAG
updated: 2026-12-29
---

## 一、从 Prompt Engineering 到 Context Engineering：把窗口当 RAM 管理

即使在 2026 年 12 月主流旗舰（`Claude Opus 5.6` / `Sonnet 5.6`、`GPT-6.3 Astra`、`Gemini 4 Carbon / Helium`、`Kimi K3.2 Flash`、`Qwen4-35B-A3B`）已普遍具备 **1M Token** 上下文窗口，“把整个仓库和日志全塞进去”依然是极其糟糕的工程方案：

1. **注意力熵稀释与 Lost-in-the-Middle**：随着序列长度 $N$ 暴增，Softmax 注意力分母不断扩大，关键约束的信息密度被海量无关工具输出淹没，模型对窗口中段规则的召回率显著下滑。
2. **计费阶梯与 Prefill 延迟**：即便有前缀缓存，超长上下文依然拉高 `TTFT` 并触发计费断崖（例如 `GPT-6.3 Astra` 在 `>272K` 输入时单价翻倍至 `$16.00 / $60.00`）。
3. **上下文污染（Context Poisoning）**：早期失败的栈追踪、过期 API 假设和幻觉中间结论会作为后续每一步的条件分布锚点，诱发级联错误。

工程上最精准的心智模型是**把模型看作 CPU、把磁盘/数据库/文件系统看作硬盘，而把上下文窗口看作昂贵、易失且容量受限的 RAM**。Context Engineering 的全部工作，就是围绕 **Write / Select / Compress / Isolate（W-S-C-I）** 构建 Agent 的虚拟内存操作系统。

```mermaid
flowchart TB
    subgraph DISK["外存 / Durable Memory (低成本大容量)"]
        D1["Artifact Store (大日志/构建输出/Diff)"]
        D2["Vector + BM25 索引 (代码/文档)"]
        D3["Structured Scratchpad (SQLite/JSON 状态)"]
    end
    subgraph RAM["上下文窗口 (Agent 虚拟 RAM)"]
        R0["冻结前缀区 (System + Tools Schema, 字节稳定)"]
        R1["工作集区 (Select 召回片段 + 当前任务)"]
        R2["压缩摘要区 (Trajectory Compaction Schema)"]
    end
    subgraph SUB["Sub-Agent 隔离空间"]
        S1["独立上下文执行脏活/搜索"]
        S2["仅回传结构化结论指针"]
    end
    DISK -->|"Select (按需换页)"| R1
    RAM -->|"Write (产物指针卸载)"| D1
    R1 -->|"Compress (低熵压缩)"| R2
    R1 -->|"Isolate (上下文分叉)"| S1
    S1 --> S2 --> R1
```

## 二、字节级 Prefix Cache 稳定性规则：别自己打碎 90%–98% 折扣

在 2026 年 12 月的定价结构下，**前缀缓存命中率直接决定了 Agent 的单位经济模型**（`Kimi K3.2 Flash` 缓存读取 `$0.006/1M`，`Qwen4-35B-A3B` 仅 `$0.003/1M`，`Claude Opus 5.6` / `Sonnet 5.6` 仅 `$0.20` / `$0.10`）。

要稳定吃满 Prefix Cache，必须严守**四条“冻结前缀”铁律**：
1. **严格分层排序（Immutable → Slow → Fast）**：
   `System 指令` → `工具 Schema（按字典序固定排列）` → `项目长期规范` → `已压缩历史里程碑` → `动态时间戳 / 当前用户请求 / 最新工具返回`。
2. **禁止在前缀顶部注入动态变量**：哪怕只把 `"当前时间: 2026-12-29 16:40:12"` 放在 System Prompt 第 1 行，每秒钟都会让整段 20K–100K 的前缀缓存 **100% 失效**。时间、随机数和 Trace ID 必须放到最后一条 User 消息末尾。
3. **禁止动态增删工具定义**：多步中途不要频繁把工具 A 从 `tools=[]` 里移除再加进工具 B——改变 Schema 序列等于重写整个前缀。工具门禁应在执行器层拦截，或统一走稳定的元工具分派。
4. **保持序列化字节确定性**：Python dict / JSON 序列化统一开启 `sort_keys=True`，避免哈希顺序漂移击穿缓存。

## 三、Write（卸载写入）与 Artifact Pointer 模式

长程 Agent 最常见的“RAM 爆表”元凶，是把 `pytest` 的 5,000 行堆栈日志、整个 `package-lock.json` 或大型 SQL 查询结果直接回填进对话消息。

**正确模式是 Artifact Pointer Offloading**：任何超过阈值（如 `2,000` 字符）的工具输出，先落盘至持久化产物存储，只向上下文写入**摘要元数据 + 字节范围 + 按需读取句柄**（让模型需要时再调用 `read_artifact_slice` 翻页）：

```python
import hashlib
from pathlib import Path
from typing import Any

ARTIFACT_DIR = Path(".agent_artifacts")

def offload_tool_output(name: str, raw_text: str, max_inline_chars: int = 1600) -> dict[str, Any]:
    """超过阈值时卸载至外存，仅向 Agent 窗口回传紧凑指针与头尾预览。"""
    if len(raw_text) <= max_inline_chars:
        return {"mode": "inline", "tool": name, "content": raw_text}

    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(raw_text.encode("utf-8")).hexdigest()[:12]
    path = ARTIFACT_DIR / f"{name}_{digest}.log"
    path.write_text(raw_text, encoding="utf-8")

    lines = raw_text.splitlines()
    head = "\n".join(lines[:15])
    tail = "\n".join(lines[-20:])
    return {
        "mode": "pointer",
        "tool": name,
        "artifact_id": f"{name}_{digest}",
        "path": str(path),
        "total_chars": len(raw_text),
        "total_lines": len(lines),
        "preview": f"{head}\n... [{len(lines) - 35} lines omitted] ...\n{tail}",
        "hint": "Use read_artifact_slice(artifact_id, start_line, end_line) to inspect specific sections.",
    }
```

## 四、Select（按需换页）：混合检索与位置偏置治理

选页的目标是在最小 Token 预算下最大化**信息召回精度**：
- **混合检索 + RRF 融合**：纯向量语义检索对函数名、错误码、`errno` 与文件路径极不敏感；生产环境必须结合 **BM25/ripgrep 精确词法 + 向量语义 + RRF 重排**。
- **关键约束双端锚定（Mitigating Lost-in-the-Middle）**：把最容易被忽略的硬性禁令（如“禁止修改生产表结构”）同时简洁地留在系统顶部与最新动作前提醒区，利用首尾高注意力权重（U 型分布）。
- **工具定义按需发现**：当工具库超过 50 个时，不一次性倾倒全部 JSON Schema，而是保持固定顶层 `search_tools` 元工具，不破坏前缀稳定性，参见 [工具运行时与按需检索实现](/articles/advanced-agent-tool-use-and-function-calling/)。

## 五、Compress（轨迹压缩）：带强 Schema 的无损要点折叠

朴素的“请总结以上对话”最容易丢失关键文件名、失败原因与精确报错行号，导致压缩后 Agent 原地重复踩同一个坑。生产级压缩应使用**结构化 Trajectory Compaction Schema**（按水印触发，例如上下文占用达到 `65%` 窗口预算时，保留冻结前缀 + 最近 `K` 轮原始工具交互，仅折叠中间区段）：

```json
{
  "compaction_version": 1,
  "task_goal": "修复 order_service 并发扣减负库存竞态并补充集成测试",
  "verified_facts": [
    {"fact": "src/orders/repo.py:84 缺少 SELECT ... FOR UPDATE 行锁", "evidence_artifact": "grep_a19f02"}
  ],
  "completed_changes": [
    {"file": "src/orders/repo.py", "summary": "引入事务行锁并增加幂等键唯一约束"}
  ],
  "failed_attempts_do_not_repeat": [
    {"attempt": "应用层 asyncio.Lock", "why_failed": "多 Worker 进程间无法互斥"}
  ],
  "open_blockers": ["需在 SQLite 单测外补充 Postgres 并发验证脚本"],
  "next_action": "执行 pytest tests/test_inventory_race.py -q"
}
```

> 特别注意 **`failed_attempts_do_not_repeat`** 字段：把已经证伪的死胡同显式写进压缩块，是防止长周期 Agent 在压缩后陷入“失忆死循环”的关键设计。

## 六、Isolate（隔离执行）：Sub-Agent 上下文分叉模式

当主 Agent 需要“扫描 40 个文件查清一个调用链”或“反复试错调试一段正则”时，把这些探索过程全部留在主窗口里会严重污染主决策上下文。**Isolate 原语**的做法是派生一个独立上下文窗口的 Sub-Agent，只给它最小目标和只读工具，结束后丢弃其全部中间噪音，**只把校验过的 JSON 摘要回传给主 Agent**：

```python
from dataclasses import dataclass
from typing import Callable

@dataclass(frozen=True)
class SubtaskReport:
    summary: str
    relevant_files: list[str]
    evidence_artifacts: list[str]

def run_isolated_subagent(
    sub_goal: str,
    worker_llm: Callable[[list[dict]], SubtaskReport],
    shared_constraints: str,
) -> dict:
    """用全新空窗口执行高噪音探索，杜绝中间检索日志污染主 Agent RAM。"""
    isolated_messages = [
        {"role": "system", "content": f"You are a focused research subagent.\n{shared_constraints}"},
        {"role": "user", "content": sub_goal},
    ]
    report = worker_llm(isolated_messages)
    # 中间 dozens of tool calls 随着函数栈帧销毁，仅返回紧凑结果对象
    return {
        "sub_goal": sub_goal,
        "summary": report.summary,
        "files": report.relevant_files,
        "artifacts": report.evidence_artifacts,
    }
```

多 Sub-Agent 并行派生时必须搭配并发背压与令牌桶预算控制，避免瞬时成本飙升，详见 [多 Agent 并发协作与 Actor 运行时](/articles/multi-agent-collaboration-and-concurrency/) 与 [CLI Coding Agent 架构实战](/articles/cli-coding-agent-governed-agent-os-architecture/)。

---

## 常见问题 (FAQ)

### Q1: 2026 年主流模型都已经支持 1M 上下文窗口了，为什么还需要 Context Engineering？
大窗口解决的是“放不放得下”，而不是“算不算得快、记不记得准、花不花得起”。超长上下文会推高 `TTFT` 与阶梯账单，稀释关键约束注意力（Lost-in-the-Middle），还会让过期错误日志污染后续推理。W-S-C-I 决定的是有效信噪比与单位成本。

### Q2: 怎么做才能避免不小心破坏 API 的 Prompt Prefix Caching？
严格遵循“不可变内容置顶、易变内容沉底”：把 System 指令、字典序固定的工具 Schema 和长期规范放在前面，把时间戳、用户 ID、Trace ID 和动态检索结果放到最新一条 User 消息尾部；序列化 JSON 统一开启 `sort_keys=True`，不要中途随意增删工具列表。

### Q3: 压缩历史对话轨迹后，为什么 Agent 会反复尝试之前失败过的方法？
因为朴素自由文本摘要经常抹掉了“已失败尝试及根因”。工程上必须采用强制 Schema 轨迹压缩，显式保留 `failed_attempts_do_not_repeat`、`verified_facts` 和对应产物句柄 `artifact_id`，并在触发压缩时保留最近 `K` 轮原始交互缓冲。

### Q4: 什么任务最适合派生 Sub-Agent 做上下文隔离（Isolate）？
那些**探索噪音极大但最终结论极小**的子任务——例如跨仓库搜索调用链、阅读数十页 API 文档寻找某参数语义、或运行多轮试错测试。主窗口只接收校验后的紧凑摘要与文件坐标，既省钱又大幅降低主规划器漂移概率。
