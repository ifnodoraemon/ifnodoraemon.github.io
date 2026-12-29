---
title: "Context Engineering 实战：1M 窗口不是拿来倒日志垃圾的"
slug: context-engineering-guide
date: 2026-06-15
tag: 上下文工程
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 5
description: "哪怕模型全有 1M 窗口，塞太满一样又慢又贵还忘规则。把上下文当内存管：守住 Prefix Cache 98% 折扣、把大日志落盘留指针、用防失忆压缩 Schema 和子 Agent 隔离脏活。"
extraTags:
  - Context Engineering
  - Memory Management
  - RAG
updated: 2026-12-29
---

## 1M 窗口不是垃圾桶

到了 2026 年 12 月，主流旗舰（`Claude Opus 5.6` / `Sonnet 5.6`、`GPT-6.3 Astra`、`Gemini 4 Carbon / Helium`、`Kimi K3.2 Flash`、`Qwen4-35B-A3B`）动不动就给你 **100 万 Token** 的窗口。

可很多团队一高兴，直接把整个仓库、5,000 行 `pytest` 报错栈和上周的调试记录全倒进去——结果上线就踩三个坑：
1. **关键禁令被忘掉了**：窗口塞得越满，藏在中间那句“不准改生产表”就越容易被模型忽略（经典的 *Lost-in-the-Middle*）。
2. **又慢又贵**：哪怕开了缓存，首字响应还是慢；而且一不小心跨过计费线（比如 `GPT-6.3 Astra` 输入超 `272K` 全单翻倍到 `$16.00 / $60.00`），账单瞬间炸裂。
3. **老错误带偏新步骤**：第 2 轮猜错的一个接口名、一条旧报错一直留在对话里，模型后面每一步都会顺着错前提接着编。

最顺手的理解方式，就是把 **LLM 当 CPU、磁盘/数据库当硬盘、上下文窗口当又小又贵的内存（RAM）**。平时大家说的 Context Engineering（**Write / Select / Compress / Isolate**），其实就是帮 Agent 管好这块内存。

```mermaid
flowchart TB
    subgraph DISK["外存 (便宜、大容量)"]
        D1["日志和产物目录 (大报错 / Diff / 构建输出)"]
        D2["检索索引 (BM25 + 向量)"]
        D3["状态记录 (SQLite / JSON)"]
    end
    subgraph RAM["上下文窗口 (贵、易失的内存)"]
        R0["固定前缀区 (系统指令 + 排好序的工具表)"]
        R1["当前工作区 (刚挑进来的片段 + 当前问题)"]
        R2["压缩摘要区 (结构化进度单)"]
    end
    subgraph SUB["Sub-Agent 临时窗口"]
        S1["开个新窗口去干翻箱倒柜的脏活"]
        S2["只带回几行结论和文件路径"]
    end
    DISK -->|"Select (按需取用)"| R1
    RAM -->|"Write (大输出落盘留指针)"| D1
    R1 -->|"Compress (折叠旧历史)"| R2
    R1 -->|"Isolate (分出去单独查)"| S1
    S1 --> S2 --> R1
```

---

## 一、保住 90%–98% 缓存折扣的四条铁律

按 2026 年 12 月的价格，缓存命中率直接决定你的 Agent 是“印钞机”还是“碎钞机”：`Kimi K3.2 Flash` 命中缓存读只要 `$0.006/1M`，`Qwen4-35B-A3B` 只要 `$0.003/1M`，`Claude Opus 5.6` / `Sonnet 5.6` 也只要 `$0.20` / `$0.10`。

想让缓存乖乖命中，守住四条笨规矩：
1. **不变得放前头，爱变得放最后**：固定顺序永远是 `系统规则` → `工具列表（按字母排好）` → `项目长期规范` → `压缩过的里程碑` → `当前时间 / 用户新消息 / 刚跑出来的工具结果`。
2. **绝不在开头塞时间戳**：哪怕只是在 System Prompt 第 1 行写一句 `"当前时间: 2026-12-29 17:30:12"`，下一秒整段 5 万 Token 的缓存就 **100% 废掉**。时间、随机数和 Trace ID 统统丢到最后一条用户消息尾巴上。
3. **中途别老删改 `tools=[]`**：改一次工具列表，前缀哈希全变，缓存从头重算。想限制某步不能调某个工具，直接在你代码里的执行器拦掉。
4. **JSON 序列化统一排序**：Python `json.dumps` 加上 `sort_keys=True`，防止字典键顺序飘一下就把缓存捅破。

---

## 二、Write：大输出落盘，窗口里只留个“纸条指针”

把 5,000 行测试输出直接塞回对话，是撑爆窗口最快的方式。

省事又干净的做法是：工具返回只要超过 `1,600` 个字符，**先存进本地 `.agent_artifacts/` 目录，只在对话里放头尾十几行预览 + 文件句柄**。模型真想细看哪段，再调 `read_artifact_slice` 按行号翻页读：

```python
import hashlib
from pathlib import Path
from typing import Any

ARTIFACT_DIR = Path(".agent_artifacts")

def offload_tool_output(name: str, raw_text: str, max_inline_chars: int = 1600) -> dict[str, Any]:
    """返回太长就落盘，窗口里只留头尾预览和按需读取指针。"""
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

---

## 三、Select：只把真有用的片段请进窗口

- **关键字 + 向量一起搜**：纯向量检索搜报错码、函数名和路径特别瞎。生产上老老实实上 **BM25 / `ripgrep` + 向量混合检索 + RRF 重排**。
- **最重要的话说两遍**：模型对开头和结尾记得最牢。把“绝对别碰生产表”这种铁律，在系统顶部写一遍，在发动作前再用半句话提个醒。
- **工具超过 50 个就别全倒进来**：只留一个固定的 `search_tools` 元工具按需找，既不占窗口，又不破坏前缀缓存（做法见 [工具运行时实战](/articles/advanced-agent-tool-use-and-function-calling/)）。

---

## 四、Compress：别让模型“自由发挥总结”，用固定 JSON 进度单

直接跟模型说“把上面对话总结一下”，它十有八九会把精确文件名、报错行号、**尤其是“刚才哪些招已经试砸了”**全概括没了。压缩完下一轮，Agent 失忆了一样把失败的老路又走一遍。

更好用的方式是：窗口占用到了 `65%` 时，留着固定前缀和最近 `K` 轮原始记录，中间那一大段压成固定格式的 JSON：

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

> 关键就是那个 **`failed_attempts_do_not_repeat`**——把踩过的坑白纸黑字钉死在进度单里，压缩完就不容易原地犯傻。

---

## 五、Isolate：脏活分出去单独开窗口干

主 Agent 需要“翻 40 个文件摸清调用链”，或者反复试一条正则表达式时，别让这些过程垃圾把主窗口弄脏。直接派生一个**全新空白上下文的 Sub-Agent** 去查，活干完把它的过程日志直接扔掉，**只带回几行验证过的 JSON 结论和文件坐标**：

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
    """用全新空窗口干翻箱倒柜的活，主窗口只收紧凑结论。"""
    isolated_messages = [
        {"role": "system", "content": f"You are a focused research subagent.\n{shared_constraints}"},
        {"role": "user", "content": sub_goal},
    ]
    report = worker_llm(isolated_messages)
    # 中间几十次工具调用随函数返回直接丢弃
    return {
        "sub_goal": sub_goal,
        "summary": report.summary,
        "files": report.relevant_files,
        "artifacts": report.evidence_artifacts,
    }
```

要是同时派出一堆 Sub-Agent，记得加限流和令牌桶别瞬间把额度打爆，具体见 [多 Agent 并发运行时](/articles/multi-agent-collaboration-and-concurrency/) 和 [CLI Coding Agent 实战架构](/articles/cli-coding-agent-governed-agent-os-architecture/)。

---

## 常见问题 (FAQ)

### Q1: 现在模型都能吃 1M Token 了，还费劲做 Context Engineering 干嘛？
1M 解决的是“装不装得下”，没解决“读得快不快、记得牢不牢、花得起花不起”。塞满日志会拉高首字延迟、踩进翻倍计费线、淹没关键禁令，还会让早先的错日志带偏后面的推理。

### Q2: 平时最容易在不知不觉中打碎 Prompt 缓存的操作是什么？
把当前时间、用户 ID、随机 UUID 写在系统提示词最顶上，或者每轮动态增删 `tools=[]` 数组。记住静态放前、动态放后，JSON 序列化开 `sort_keys=True`。

### Q3: 为什么对话一压缩，Agent 就重新试起刚才失败过的老办法？
因为自由文本总结很容易把“为什么失败”丢了。用固定 JSON 进度单把 `failed_attempts_do_not_repeat` 和产物指针显式留下来，再多留最近 `K` 轮原文缓冲，基本就能治好。

### Q4: 什么活最适合甩给 Sub-Agent 单独开窗口干？
**过程特别啰嗦、但结论就几句话的活**——比如跨几十个文件找调用链、翻几十页文档查一个参数、或者试错调一条正则。主窗口只拿干净结论，又省钱又不容易跑偏。
