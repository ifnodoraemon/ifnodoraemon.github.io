---
title: "Why Your Agent Loops Forever: From Prompting to Loop Guardrails"
slug: loop-engineering
date: 2026-06-28
tag: Loop Engineering
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 2
description: "Every ReAct loop eventually spins in place or burns your API budget overnight. Plain-English breakdown of the 4-layer stack, why 30-step chains collapse without local checks, and a runnable doom-loop detector."
updated: 2026-12-29
---

## Friday's Agent, Monday's Empty Wallet

If you have ever shipped a ReAct loop, you probably know this horror story.

You kick off an auto-fix agent Friday evening without a circuit breaker. Monday morning you open the logs and find it bounced back and forth between patch A and patch B 140 times. Zero tests passed, and your API credit hit zero.

The model wasn't necessarily stupid. You just dropped a bare `while` loop onto real-world side effects. This post skips abstract jargon and walks through the four practical layers that keep an agent loop from losing its mind.

---

## 1. Four Practical Layers Around the Model

Most production agent engineering comes down to wrapping four concentric rings around each LLM call:

```mermaid
flowchart TB
    subgraph L4["Loop Layer (Watchdog: Step Caps / Loop Catcher / Real Exit Checks)"]
        subgraph L3["Harness Layer (Safety Rails: Sandbox / Permissions / Idempotency)"]
            subgraph L2["Context Layer (Memory: Spill Big Logs / Protect Cache / Compact)"]
                subgraph L1["Prompt Layer (Clear Instructions: Role / Rules / Format)"]
                end
            end
        end
    end
    L4 -->|"Exit Code / State Hash / Spend"| OUT["Clear Finish (Verified / Escalated / Aborted)"]
```

| Layer | Plain Job | What Breaks Without It | Next Read |
|-------|-----------|------------------------|-----------|
| **Prompt** | Explain the job clearly | Misunderstood intent, broken JSON | [Prompt Engineering Guide](/en/articles/prompt-engineering-guide/) |
| **Context** | Treat the window like RAM | Giant logs bloat prompts and bust cache | [Context Engineering Guide](/en/articles/context-engineering-guide/) |
| **Harness** | Keep tools on a leash | Deleted files, double refunds, orphan containers | [Agent Environment Scaling](/en/articles/environment-scaling-agent-guide/) |
| **Loop** | Watch progress & pull the plug | **Spinning, drifting, runaway bills, fake "DONE"** | This guide |

---

## 2. Do the Math: Why Bare 30-Step Chains Almost Always Crash

Teams often say, *"Our flagship model gets 95% per step—should be plenty reliable."*

Multiply 30 steps in a row:

$$P_{\text{chain}} = p^T$$

- **5 steps**: $0.95^5 \approx 77.4\%$ — feels okay in a demo;
- **15 steps**: $0.95^{15} \approx 46.3\%$ — coin flip;
- **30 steps**: $0.95^{30} \approx 21.5\%$ — **nearly four out of five runs fail**.

Once one bad edit or bogus assumption slips in without anyone noticing, every remaining step builds on top of a broken foundation.

The fix is simple: **run a cheap, objective check right after each risky step** (`ast.parse`, typecheck, unit test, JSON schema). When it fails, feed the real error back and allow up to $k$ quick retries. If the check catches $r$ of errors and each retry succeeds with probability $p'$:

$$p_{\text{eff}} = p + (1 - p)\cdot r \cdot \left[1 - (1 - p')^k\right]$$

Plug in realistic numbers (`p = 0.95`, `r = 0.95` catch rate, `p' = 0.60` retry success, `k = 2` retries):

$$p_{\text{eff}} = 0.95 + 0.05 \times 0.95 \times (1 - 0.4^2) = 0.9899$$

Over 30 steps, success leaps from **`21.5%` to `0.9899^30 ≈ 73.7%`**. Same model, just milliseconds of local checking plus two bounded retries.

---

## 3. Four Classic Ways Bare ReAct Loops Go Off the Rails

1. **Doom loops**: calling the same tool with identical arguments, or flipping `A → B → A → B`.
2. **Goal drift**: fixing a login bug, spotting an unrelated lint warning on step 8, and refactoring the logging layer by step 12.
3. **Runaway bills**: hammering a flaky `429` endpoint with a 100K-token prompt because nothing tracks cumulative spend.
4. **Fake victory**: trusting an empty test run (`exit_code == 0`) or the model's cheerful `"All done!"` without checking real invariants.

---

## 4. Five Hard Rules Every Loop Needs in Code

Never bury stopping rules in the system prompt. Put five concrete guardrails directly into your runner:

1. **Four hard caps**: `max_steps`, `max_wall_seconds`, `max_total_tokens`, and `max_cost_usd` loaded from config. Hit any one, stop immediately.
2. **Real verification to exit**: the model claiming `"DONE"` means nothing; only independent tests or business checks close the run.
3. **Sliding-window loop detection**: hash recent `(tool, args)` calls alongside the external state snapshot to spot repeats and ping-pong cycles.
4. **Escalating retries**: first miss feeds back the exact traceback; two misses with no progress triggers a fresh critique or checkpoint rollback (see [Agent Reflection & Self-Correction](/en/articles/agent-reflection-self-correction/)).
5. **Loud, clear exits**: return explicit exit reasons (`STEP_BUDGET`, `DOOM_LOOP`, `COST_CAP`, `VERIFIER_REJECT`, `HUMAN_ESCALATION`) plus the last snapshot.

---

## 5. Runnable Python: Sliding-Window Doom-Loop Detector

Zero external dependencies. Catches **identical repeats**, **period-2/3 oscillations (`A→B→A→B`)**, and **steps that change nothing**:

```python
from collections import deque
import hashlib
import json
from typing import Any, Optional

class DoomLoopDetector:
    """Watches recent action and state hashes to catch repeats and stalls."""

    def __init__(self, window_size: int = 12, max_repeat: int = 3, max_stagnant: int = 4) -> None:
        self.window: deque[tuple[str, str]] = deque(maxlen=window_size)
        self.max_repeat = max_repeat
        self.max_stagnant = max_stagnant
        self.stagnant_steps = 0
        self.last_state_hash: Optional[str] = None

    @staticmethod
    def _digest(payload: Any) -> str:
        raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    def record(self, tool_name: str, tool_args: dict[str, Any], state_snapshot: Any) -> Optional[str]:
        """Return a reason string when stuck, or None if the run is making progress."""
        action_fp = self._digest({"tool": tool_name, "args": tool_args})
        state_fp = self._digest(state_snapshot)
        self.window.append((action_fp, state_fp))

        # 1. Same action + same resulting state repeated in window
        matches = sum(1 for item in self.window if item == (action_fp, state_fp))
        if matches >= self.max_repeat:
            return f"REPEATED_ACTION_STATE(count={matches}, tool={tool_name})"

        # 2. Period-2 / Period-3 ping-pong (A -> B -> A -> B)
        items = list(self.window)
        for period in (2, 3):
            if len(items) >= period * 2 and items[-period:] == items[-period * 2 : -period]:
                return f"OSCILLATION_LOOP(period={period})"

        # 3. Consecutive tool calls with zero state movement
        if self.last_state_hash == state_fp:
            self.stagnant_steps += 1
            if self.stagnant_steps >= self.max_stagnant:
                return f"STATE_STAGNATION(steps={self.stagnant_steps})"
        else:
            self.stagnant_steps = 0
            self.last_state_hash = state_fp

        return None
```

Drop this into the `post_tool_hook` of your state machine (see [Build a Lightweight Agent Framework](/en/articles/build-lightweight-agent-framework/)) and emit loop events to your tracing backend ([Agent Observability & Debugging](/en/articles/agent-observability-debugging/)).

---

## 6. Two-Minute Pre-Launch Check

- Are `max_steps`, `max_cost_usd`, and `max_wall_seconds` config flags rather than hardcoded literals?
- Do mutating tools carry stable idempotency keys so retries never double-write?
- Does an external test script decide completion instead of the word `"DONE"`?
- Do aborted runs persist full trajectories for next week's debugging review?

---

## Frequently Asked Questions (FAQ)

### Q1: With stronger frontier models, do we still need loop guardrails?
Yes. Better models nudge per-step reliability `p` higher, yet 20–50 step workflows against flaky APIs still hit rare spirals that torch budgets overnight without hard caps and loop detection.

### Q2: Won't stagnation detection kill legitimate CI polling?
It will if you count `check_build_status` like a normal action. Give read-only polling tools their own exponential-backoff wait helper with a wall-clock timeout, keeping them out of the action fingerprint window.

### Q3: On a 30-step workflow, should I upgrade to a pricier model or add local checks first?
Add local checks first. Lifting bare reliability from `0.95` to `0.98` costs far more in API spend than inserting millisecond AST/unit/schema checks with 2 retries, which jump 30-step success from **`21.5%` to `73.7%`**.

### Q4: When a doom loop fires, abort immediately or nudge once?
Use two strikes: first hit injects a denylist of failed moves (optionally escalating one model tier); a second hit hard-aborts with `DOOM_LOOP` and saves the checkpoint for a human.
