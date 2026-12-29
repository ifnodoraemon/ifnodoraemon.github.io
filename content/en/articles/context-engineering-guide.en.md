---
title: "Context Engineering: A 1M Window Is Not a Log Dumpster"
slug: context-engineering-guide
date: 2026-06-15
tag: Context Engineering
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 5
description: "Even with 1M-token windows, dumping raw logs slows models down, breaks rules in the middle, and ruins cache hits. Treat context like RAM: protect 98% cache discounts, spill logs to disk, compact cleanly, and isolate noisy searches."
extraTags:
  - Context Engineering
  - Memory Management
  - RAG
updated: 2026-12-29
---

## A 1M Window Is Not a Trash Can

Every late-2026 flagship (`Claude Opus 5.6` / `Sonnet 5.6`, `GPT-6.3 Astra`, `Gemini 4 Carbon / Helium`, `Kimi K3.2 Flash`, `Qwen4-35B-A3B`) gives you roughly **1 million tokens** of context.

Dump your entire repo, 5,000 lines of `pytest` output, and last week's debugging notes into it and three things break right away:
1. **Middle rules get ignored.** The crucial *"never touch prod tables"* line buried in the middle vanishes under noise (*Lost-in-the-Middle*).
2. **Slow and pricey.** Long prompts drag TTFT up and trigger billing cliffs (`GPT-6.3 Astra` doubles to `$16.00 / $60.00` over `272K` input tokens).
3. **Stale errors steer new turns.** One bad guess from step 2 stays visible and keeps nudging every future call down the wrong path.

Think like an OS engineer: **the LLM is the CPU, disk/DB is durable storage, and the context window is scarce, expensive RAM.** Context engineering boils down to four moves: **Write, Select, Compress, and Isolate.**

```mermaid
flowchart TB
    subgraph DISK["External Storage (Cheap / Huge)"]
        D1["Artifact Dir (Big Logs / Builds / Diffs)"]
        D2["Hybrid Index (BM25 + Vectors)"]
        D3["State Store (SQLite / JSON)"]
    end
    subgraph RAM["Context Window (Pricey RAM)"]
        R0["Frozen Prefix (System + Sorted Tools)"]
        R1["Working Set (Selected Slices + Current Turn)"]
        R2["Structured Compaction JSON"]
    end
    subgraph SUB["Sub-Agent Fresh Window"]
        S1["Noisy Search Runs in Isolation"]
        S2["Returns Short Summary + File Paths"]
    end
    DISK -->|"Select (Page In)"| R1
    RAM -->|"Write (Spill & Pointer)"| D1
    R1 -->|"Compress (Fold History)"| R2
    R1 -->|"Isolate (Fork Context)"| S1
    S1 --> S2 --> R1
```

---

## 1. Four Boring Rules That Save 90%–98% on Cache Reads

In December 2026 pricing, cache hits make or break unit cost: `Kimi K3.2 Flash` reads cached tokens at `$0.006/1M`, `Qwen4-35B-A3B` at `$0.003/1M`, and `Claude Opus 5.6` / `Sonnet 5.6` at `$0.20` / `$0.10`.

1. **Static first, volatile last.** Always order: `system rules` → `tool schemas (sorted)` → `repo conventions` → `compacted milestones` → `timestamp / user turn / latest tool result`.
2. **Never put timestamps on line 1.** `"Now: 2026-12-29 17:30:12"` at the top busts the entire 50K prefix every single second. Move dates, UUIDs, and trace IDs to the tail of the latest user message.
3. **Don't mutate `tools=[]` mid-run.** Adding or removing a tool rewrites the prefix hash. Block unauthorized calls inside your executor instead.
4. **Sort JSON keys.** Use `sort_keys=True` so dict ordering never silently breaks cache reuse.

---

## 2. Write: Spill Big Outputs to Disk, Return a Pointer

Never shove 5,000 lines of test output back into chat history. Once an output passes `1,600` chars, write it to `.agent_artifacts/` and hand the model a head/tail preview plus a handle for `read_artifact_slice`:

```python
import hashlib
from pathlib import Path
from typing import Any

ARTIFACT_DIR = Path(".agent_artifacts")

def offload_tool_output(name: str, raw_text: str, max_inline_chars: int = 1600) -> dict[str, Any]:
    """Spill oversized tool outputs to disk and return a compact pointer handle."""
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

## 3. Select: Page In Only What Earns Its Tokens

- **Lexical + vector beats vector alone.** Pure embeddings miss exact function names, error codes, and paths. Combine **BM25 / `ripgrep` + embeddings + RRF reranking**.
- **Repeat your sharpest rules at both ends.** Models recall the start and end best—state hard bans briefly at the top and remind again right before acting.
- **Keep tool schemas tight.** Past ~50 tools, expose one stable `search_tools` meta-tool instead of dumping everything into the prefix ([Tool Runtime & Function Calling](/en/articles/advanced-agent-tool-use-and-function-calling/)).

---

## 4. Compress: Use a Fixed Progress JSON, Not Free-Form Summaries

Asking a model to *"summarize everything above"* quietly deletes filenames, line numbers, and **which fixes already failed**—causing amnesia loops right after compaction. At ~`65%` window usage, keep the frozen prefix plus the last `K` raw turns, and fold the middle into a strict schema:

```json
{
  "compaction_version": 1,
  "task_goal": "Fix negative-stock race condition in order_service and add integration test",
  "verified_facts": [
    {"fact": "src/orders/repo.py:84 lacks SELECT ... FOR UPDATE row lock", "evidence_artifact": "grep_a19f02"}
  ],
  "completed_changes": [
    {"file": "src/orders/repo.py", "summary": "Added transactional row lock and unique idempotency constraint"}
  ],
  "failed_attempts_do_not_repeat": [
    {"attempt": "in-process asyncio.Lock", "why_failed": "Cannot coordinate across multiple worker processes"}
  ],
  "open_blockers": ["Add Postgres concurrency test beyond single-process SQLite"],
  "next_action": "Run pytest tests/test_inventory_race.py -q"
}
```

`failed_attempts_do_not_repeat` is the line that stops agents from repeating dead ends after compaction.

---

## 5. Isolate: Run Noisy Searches in a Fresh Sub-Agent Window

When the planner needs to trace 40 files or iterate on a tricky regex, run it inside a fresh sub-agent context. Throw away the noisy scratchpad when it finishes and return only the short summary and file paths:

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
    """Run noisy exploration in a clean window; return only compact conclusions."""
    isolated_messages = [
        {"role": "system", "content": f"You are a focused research subagent.\n{shared_constraints}"},
        {"role": "user", "content": sub_goal},
    ]
    report = worker_llm(isolated_messages)
    # Intermediate tool dumps disappear with this frame
    return {
        "sub_goal": sub_goal,
        "summary": report.summary,
        "files": report.relevant_files,
        "artifacts": report.evidence_artifacts,
    }
```

Add backpressure and token buckets whenever spawning sub-agents in parallel ([Multi-Agent Concurrency](/en/articles/multi-agent-collaboration-and-concurrency/), [CLI Coding Agent Architecture](/en/articles/cli-coding-agent-governed-agent-os-architecture/)).

---

## Frequently Asked Questions (FAQ)

### Q1: Why bother with context engineering when models have 1M windows?
A 1M window tells you what *fits*, not what stays fast, accurate, or cheap. Huge prompts slow TTFT, hit billing cliffs, dilute middle rules, and carry stale errors that steer later turns wrong.

### Q2: What breaks prompt caching by accident most often?
Putting timestamps, user IDs, or UUIDs at the top of the system prompt, or mutating `tools=[]` mid-session. Order static → dynamic and serialize JSON with `sort_keys=True`.

### Q3: Why do agents retry dead ends right after summarizing history?
Free-form summaries drop *what failed and why*. Use a typed JSON progress block keeping `failed_attempts_do_not_repeat` alongside artifact handles, and keep the last `K` raw turns intact.

### Q4: Which tasks should always run in an isolated sub-agent?
Anything with **huge exploration noise and a tiny conclusion**: tracing call graphs across 40 files, skimming long docs for one flag, or debugging a regex.
