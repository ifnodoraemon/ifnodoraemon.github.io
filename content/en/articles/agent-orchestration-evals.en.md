---
title: "Agent Orchestration and Evals for Compounding Error"
slug: agent-orchestration-evals
date: 2026-07-15
tag: Orchestration & Evals
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 18
description: "Control DAG compounding error with Durable Execution, Transactional Outbox and idempotency keys (SQLite code), logprob-entropy routing, position-swap LLM judges, G-Eval expected scores, and Cohen's κ calibration."
updated: 2026-12-29
---

## 1. Breaking Serial Long Chains into Auditable DAGs

Packing planning, retrieval, patching, and external mutations into one unconstrained 20-step loop multiplies small defects along the chain:

$$P_{\text{DAG}} = \prod_{i=1}^{N} p_i$$

Three orthogonal levers cap compounding error:
1. **Shrink blast radius per node**: decompose free-form loops into strongly typed DAG stages (*Planner → Retriever → Patcher → Verifier → Publisher*), isolating LLM nondeterminism behind strict JSON schemas.
2. **Local checks + bounded retries**: attach deterministic validators to high-risk nodes (see [Loop Engineering](/en/articles/loop-engineering/)).
3. **Durable execution**: never recompute expensive completed LLM steps or double-fire external side effects after crashes or deploys.

```mermaid
flowchart LR
    A["Intake (Schema Gate)"] --> B["Durable Workflow (SQLite/Postgres Checkpoints)"]
    B --> C{"Logprob Entropy Router"}
    C -->|"Low Entropy (Confident)"| D["Fast Model (Qwen4-35B-A3B / Kimi K3.2 Flash)"]
    C -->|"High Entropy (Uncertain)"| E["Frontier Model (Claude Opus 5.6 / GPT-6.3 Astra)"]
    D --> F["Transactional Outbox (State + Effect Same TX)"]
    E --> F
    F --> G["Async Relay Worker (Idempotent External Dispatch)"]
```

## 2. Durable Execution + Transactional Outbox: Never Refund Twice

The most insidious orchestration bug is **dual-write divergence**: the DB marks a refund committed, the worker OOMs before calling the payment API, and replay either drops the refund or fires it twice.

Commit **checkpoint advancement** and **pending side-effect events** inside the *same ACID transaction* (Transactional Outbox), then let an async relay dispatch each event with a deterministic `idempotency_key`:

```python
import json
import sqlite3
from pathlib import Path

class DurableOutboxStore:
    """Minimal SQLite store combining step checkpoints with a Transactional Outbox."""

    def __init__(self, db_path: str | Path) -> None:
        self.conn = sqlite3.connect(str(db_path))
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS step_checkpoints (
                run_id TEXT NOT NULL,
                node_name TEXT NOT NULL,
                output_json TEXT NOT NULL,
                PRIMARY KEY (run_id, node_name)
            );
            CREATE TABLE IF NOT EXISTS outbox_events (
                idempotency_key TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                topic TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'PENDING'
            );
            """
        )

    def get_checkpoint(self, run_id: str, node_name: str) -> dict | None:
        row = self.conn.execute(
            "SELECT output_json FROM step_checkpoints WHERE run_id=? AND node_name=?",
            (run_id, node_name),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def commit_node_and_effect(
        self, run_id: str, node_name: str, output: dict, topic: str, effect_payload: dict
    ) -> str:
        """Atomically persist node output and pending side effect with a stable key."""
        idem_key = f"{run_id}:{node_name}:{topic}"
        with self.conn:
            self.conn.execute(
                "INSERT OR IGNORE INTO step_checkpoints(run_id, node_name, output_json) VALUES (?, ?, ?)",
                (run_id, node_name, json.dumps(output, sort_keys=True, ensure_ascii=False)),
            )
            self.conn.execute(
                "INSERT OR IGNORE INTO outbox_events(idempotency_key, run_id, topic, payload_json) "
                "VALUES (?, ?, ?, ?)",
                (idem_key, run_id, topic, json.dumps(effect_payload, sort_keys=True, ensure_ascii=False)),
            )
        return idem_key

    def claim_pending_events(self, limit: int = 10) -> list[tuple[str, str, dict]]:
        rows = self.conn.execute(
            "SELECT idempotency_key, topic, payload_json FROM outbox_events WHERE status='PENDING' LIMIT ?",
            (limit,),
        ).fetchall()
        return [(k, t, json.loads(p)) for k, t, p in rows]

    def mark_dispatched(self, idem_key: str) -> None:
        with self.conn:
            self.conn.execute("UPDATE outbox_events SET status='DONE' WHERE idempotency_key=?", (idem_key,))
```

In multi-worker Postgres deployments, swap the claim query to `SELECT ... FOR UPDATE SKIP LOCKED` and pair it with approval boundaries as shown in [Build a Lightweight Agent Framework](/en/articles/build-lightweight-agent-framework/).

## 3. Dynamic Routing via Logprob Entropy

Routing all traffic to frontier flagships destroys unit economics. When your serving engine (vLLM / SGLang) exposes `top_logprobs`, compute **normalized Shannon entropy** to measure decision uncertainty:

$$H(p) = -\sum_{i=1}^{K} p_i \ln p_i, \qquad H_{\text{norm}} = \frac{H(p)}{\ln K} \in [0, 1]$$

- Low entropy ($H_{\text{norm}} < 0.25$): accept the fast model (`Qwen4-35B-A3B` / `Kimi K3.2 Flash`);
- High entropy ($H_{\text{norm}} \ge 0.25$): escalate to a frontier flagship (`Claude Opus 5.6` / `GPT-6.3 Astra`) or human review.

Always calibrate the cutoff on a labeled holdout set because post-trained models can suffer **overconfidence drift** (low entropy on wrong answers).

## 4. Trustworthy Evals: Position Swap, G-Eval Expected Score & Cohen's κ

LLM-as-a-Judge evaluations routinely fail from three statistical blind spots:

1. **Position bias**: when judging `(A, B)`, judges often favor whichever slot comes first (or second) and prefer verbose prose.
   - **Fix**: run **bidirectional swap judging**—score both `(A, B)` and `(B, A)`, record `WIN` only when both agree, and map disagreements to `TIE`.
2. **Coarse integer variance**: raw `1–5` outputs blur subtle regressions.
   - **Fix**: **G-Eval probability-weighted expectation**—read `logprobs` over score tokens `{1..5}` and compute:

$$\mathbb{E}[S] = \sum_{s=1}^{5} s \cdot P(s)$$

3. **Human agreement calibration (Cohen's $\kappa$)**: never gate CI/CD with an uncalibrated judge. Score `100–200` human-labeled edge cases and remove chance agreement $P_e$:

$$\kappa = \frac{P_o - P_e}{1 - P_e}$$

| $\kappa$ Range | Agreement | Engineering Gate |
|----------------|-----------|------------------|
| `< 0.40` | Weak | Block deployment; rewrite rubric and add anchor examples |
| `0.40–0.60` | Moderate | Screening signal only; manually inspect disputes |
| `0.60–0.80` | Substantial | Safe for regression tracking; spot-check major releases |
| `> 0.80` | Near-perfect | Suitable for automated CI/CD release gating |

See [LLM Evaluation Guide](/en/articles/llm-evaluation-guide/) and [Agent Observability & Debugging](/en/articles/agent-observability-debugging/) for end-to-end dataset lifecycle practices.

---

## Frequently Asked Questions (FAQ)

### Q1: Why isn't plain `try/except` retry enough instead of Durable Execution?
In-memory retries vanish on crashes, OOMs, or rolling deploys—re-running expensive completed calls or duplicating external mutations after ambiguous timeouts. Transactional Outbox + deterministic `idempotency_key` guarantees safe crash recovery.

### Q2: How much bias does skipping `(A, B) / (B, A)` swap introduce?
In close head-to-head runs, position bias routinely skews win rates by `10%–20%`, turning noise into fake regressions or fake gains. Bidirectional swapping with ties on disagreement is cheap and effective insurance.

### Q3: What should you check if judge-vs-human Cohen's κ is only 0.35?
First check **inter-human** agreement (if humans sit below `0.6`, the rubric itself is ambiguous). Next test for length or self-preference bias, switch to a cross-family judge, and add 3–5 concrete anchor examples explaining each score band.

### Q4: Does logprob-entropy routing work across every closed API?
No. Several proprietary reasoning endpoints omit `top_logprobs`. Use a tiny front-door classifier, task-complexity heuristics, or lightweight self-consistency checks when logits are hidden.
