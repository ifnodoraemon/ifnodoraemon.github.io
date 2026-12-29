---
title: "Agent Orchestration & Evals: Don't Refund Twice or Trust a Biased Judge"
slug: agent-orchestration-evals
date: 2026-07-15
tag: Orchestration & Evals
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 18
description: "What happens when a container OOMs right between marking 'refund approved' and calling Stripe? SQLite Outbox transactions, entropy-based routing, swap-tested LLM judges, G-Eval, and Cohen's κ."
updated: 2026-12-29
---

## OOM Right Before Stripe: Missed Refund or Double Refund?

Picture a customer-support refund agent.

Your database just committed `"refund approved"`. One millisecond before calling the payment API, Kubernetes OOM-kills the pod. On restart, you replay that step:
- Skip it? The customer never gets paid.
- Retry blindly? You just refunded them twice.

That is why production agent workflows cannot live inside one giant 20-step free loop. Three grounded pieces do the heavy lifting: **atomic Outbox transactions**, **uncertainty-based model routing**, and **de-biased evaluation**.

```mermaid
flowchart LR
    A["Request (Schema Check)"] --> B["Durable Step Table (SQLite / Postgres)"]
    B --> C{"Low First-Token Entropy?"}
    C -->|"Confident"| D["Fast Model (Qwen4-35B-A3B / Kimi K3.2 Flash)"]
    C -->|"Uncertain"| E["Frontier Model (Claude Opus 5.6 / GPT-6.3 Astra)"]
    D --> F["Outbox Same-TX (Checkpoint + Pending Effect)"]
    E --> F
    F --> G["Async Relay Worker (Idempotent External Call)"]
```

---

## 1. Break Fragile Chains into Typed Steps

Unchecked serial steps multiply failure rates:

$$P_{\text{DAG}} = \prod_{i=1}^{N} p_i$$

Split one bloated prompt into small typed steps (*plan → retrieve → patch → verify → publish*) with cheap checks between them ([Loop Engineering](/en/articles/loop-engineering/)).

---

## 2. Same-Transaction Checkpoints + Outbox

Never call Stripe directly inside a node handler. Commit **both the step checkpoint and a pending outbox row carrying a stable `idempotency_key` inside the exact same ACID transaction**. A separate relay worker dispatches pending rows afterward; even after ten crashes, the downstream payment API sees the same key once.

```python
import json
import sqlite3
from pathlib import Path

class DurableOutboxStore:
    """Minimal SQLite store pairing step checkpoints with a Transactional Outbox."""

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
        """Atomically save checkpoint and pending side effect with one deterministic key."""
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

On multi-worker Postgres, swap `claim_pending_events` to `SELECT ... FOR UPDATE SKIP LOCKED` and combine with approval pauses ([Build a Lightweight Agent Framework](/en/articles/build-lightweight-agent-framework/)).

---

## 3. Route Easy Traffic Cheaply Using Logprob Entropy

When vLLM or SGLang exposes `top_logprobs`, compute normalized Shannon entropy to spot uncertainty:

$$H(p) = -\sum_{i=1}^{K} p_i \ln p_i, \qquad H_{\text{norm}} = \frac{H(p)}{\ln K} \in [0, 1]$$

- Low entropy ($H_{\text{norm}} < 0.25$): trust the cheap worker (`Qwen4-35B-A3B` / `Kimi K3.2 Flash`).
- High entropy: escalate to a flagship (`Claude Opus 5.6` / `GPT-6.3 Astra`) or human review.

Always calibrate the cutoff on a labeled holdout set—some post-trained models stay confidently wrong.

---

## 4. Trustworthy Evals: Position Swap, G-Eval & Cohen's κ

LLM-as-a-Judge breaks in three predictable ways:

1. **Slot bias**: judges often favor whichever answer comes first (or second) and reward longer text.
   - **Fix**: run both `(A, B)` and `(B, A)`. Record `WIN` only when both agree; call disagreements `TIE`.
2. **Coarse integer noise**: raw `1–5` ratings blur subtle gains and regressions.
   - **Fix**: **G-Eval expectation** over score-token probabilities `{1..5}`:

$$\mathbb{E}[S] = \sum_{s=1}^{5} s \cdot P(s)$$

3. **Human check (Cohen's κ)**: score `100–200` human-labeled edge cases and subtract chance agreement $P_e$:

$$\kappa = \frac{P_o - P_e}{1 - P_e}$$

| κ Range | Human Agreement | Safe Use |
|---------|-----------------|----------|
| `< 0.40` | Poor | Block release gating; rewrite the rubric |
| `0.40–0.60` | Fair | Coarse screening only; inspect disputes |
| `0.60–0.80` | Solid | Regression tracking; spot-check launches |
| `> 0.80` | Strong | Ready for automated CI/CD gates |

See [LLM Evaluation Guide](/en/articles/llm-evaluation-guide/) and [Agent Observability & Debugging](/en/articles/agent-observability-debugging/) for closing the loop.

---

## Frequently Asked Questions (FAQ)

### Q1: Why not just retry with `try/except` instead of an Outbox table?
In-memory retries vanish on crashes and deploys—either re-running costly LLM steps or double-firing side effects after ambiguous timeouts. Same-TX Outbox + `idempotency_key` survives crashes cleanly.

### Q2: How badly does skipping `(A, B)` / `(B, A)` swap skew results?
On close prompt tweaks, position bias routinely tilts win rates by `10%–20%`, turning noise into fake wins. Swapping both orders fixes that cheaply.

### Q3: What should you check if judge-vs-human Cohen's κ is only 0.35?
First check inter-human κ (under `0.6` means your rubric is fuzzy). Then check length bias or same-family self-preference, switch to a cross-family judge, and add 3–5 concrete anchor examples.

### Q4: Does logprob-entropy routing work on every closed API?
No—some closed reasoning APIs hide `top_logprobs`. Use a tiny front-door classifier, complexity heuristics, or dual-sample agreement checks instead.
