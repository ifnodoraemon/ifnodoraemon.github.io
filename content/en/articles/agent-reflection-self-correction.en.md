---
title: "Agent Self-Correction: Stop Asking Models to 'Double-Check'—Add Real Checks & MCTS"
slug: agent-reflection-self-correction
date: 2026-07-16
tag: Self-Correction
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 4
description: "Telling an LLM to 'check your answer' with no compiler or tests often turns right answers into wrong ones. Use grounded errors, an isolated critic, step-level scoring, and budget-capped pruned MCTS."
updated: 2026-12-29
---

## Why "Check Your Work" Often Breaks Working Code

Early agent templates loved appending one magic sentence: *"Review your answer carefully and fix any mistakes."*

Without a compiler, unit test, or retrieved evidence, that blind self-critique routinely backfires. Right answers get second-guessed into wrong ones—just like asking a student to stare at a blank desk and guess what they missed with no textbook or red pen.

1. **Same blind spots**: the same weights that wrote a bug tend to feel confident about it.
2. **Sycophancy**: told to "find flaws," models invent flaws to satisfy the prompt.
3. **3x–5x token waste**: loops burn extra cash without moving accuracy forward.

Real self-correction replaces blind reflection with three solid pieces: **real external errors → an isolated critic → budget-capped tree search when linear retries stall.**

```mermaid
flowchart TD
    A["Actor Drafts Patch or Action"] --> B{"Cheap Deterministic Checks"}
    B -->|"AST / Unit Test / Traceback / SQL EXPLAIN"| C["Grounded Error Logs"]
    C --> D["Isolated Critic (Spec + Diff + Errors Only)"]
    D --> E{"Passed?"}
    E -->|"Yes"| F["Commit Result"]
    E -->|"No and Under Budget"| G["Score Branch, Prune Dead Ends"]
    G --> A
    E -->|"Token or Depth Cap Hit"| H["Return Best Candidate or Escalate"]
```

---

## 1. Building a Critic That Actually Catches Bugs

Keep two rules strict so your critic stops nodding along with the actor:

- **Hide the actor's excuses**: pass the critic only **the original requirement, the final diff, and objective tool output**. Strip the actor's persuasive reasoning chain so it doesn't anchor the reviewer.
- **Mix model families when you can**: draft with `Claude Sonnet 5.6`, review edge cases with `GPT-6.2 Sol` or `Gemini Helium`. Two distinct training runs miss fewer identical bugs.

Run checks from cheapest to priciest:
1. **Milliseconds (static)**: `ast.parse`, JSON Schema, `tsc --noEmit`, SQL `EXPLAIN`.
2. **100ms–few seconds (sandbox)**: unit tests and typechecks—feed back trimmed tracebacks.
3. **RAG claims**: a reranker checking every statement against cited snippets.

> Never burn frontier tokens playing `flake8` when a 5ms parser catches syntax errors for free.

---

## 2. Step-Level Scores (PRM) vs End-Only Scores (ORM)

Suppose an 8-step fix picks the wrong data structure on step 2 and only crashes tests on step 8:

- **Outcome-only (ORM)**: returns a bare `0` at the end, giving zero clue whether step 2 broke or step 8 dropped a semicolon.
- **Step-by-step (PRM)**: estimates $V(s_t)$ at every intermediate move. Teams often aggregate by weakest link or geometric mean:

$$S_{\text{traj}}(s_{1:T}) = \min_{1 \le t \le T} V(s_t) \quad \text{or} \quad S_{\text{traj}} = \prod_{t=1}^{T} V(s_t)^{1/T}$$

Taking $\min_t V(s_t)$ is brutally practical: **one syntax break or failed assertion drops the branch immediately** before it burns another cent. See [Test-Time Compute & GRPO](/en/articles/test-time-compute-grpo/) for how verifier scores train reasoning models.

---

## 3. Pruned MCTS When Linear Retries Get Stuck

For routine fixes, two grounded retries are plenty. On nasty concurrency bugs or proofs where linear retries keep hitting the same wall, **pruned MCTS** explores multiple ideas at once and doubles down on the ones making progress.

Child selection uses **PUCT**:

$$a^* = \arg\max_{a \in \mathcal{A}(s)} \left[ Q(s, a) + c_{\text{puct}} \cdot P(s, a) \cdot \frac{\sqrt{\sum_b N(s, b)}}{1 + N(s, a)} \right]$$

Two forces balance each other: $Q(s, a)$ sticks with branches scoring well so far, while the second term nudges search toward high-prior ($P$) moves you haven't tried much yet ($N$).

Here is a runnable Python skeleton with **SHA-256 state dedup, instant zero-score pruning, and a hard token cap**:

```python
from __future__ import annotations
from dataclasses import dataclass, field
import hashlib
import math
from typing import Callable, Optional

@dataclass
class SearchNode:
    state: str
    prior: float = 1.0
    parent: Optional["SearchNode"] = None
    children: list["SearchNode"] = field(default_factory=list)
    visits: int = 0
    value_sum: float = 0.0
    pruned: bool = False

    @property
    def q_value(self) -> float:
        return 0.0 if self.visits == 0 else self.value_sum / self.visits

    def fingerprint(self) -> str:
        return hashlib.sha256(self.state.strip().encode("utf-8")).hexdigest()[:16]

class BudgetedMCTS:
    def __init__(
        self,
        expand_fn: Callable[[str], list[tuple[str, float, int]]],
        verify_fn: Callable[[str], tuple[float, bool, int]],
        c_puct: float = 1.4,
        max_iterations: int = 24,
        max_tokens: int = 60_000,
    ) -> None:
        self.expand_fn = expand_fn      # returns [(next_state, prior, tokens_used)]
        self.verify_fn = verify_fn      # returns (score in [0,1], passed, tokens_used)
        self.c_puct = c_puct
        self.max_iterations = max_iterations
        self.max_tokens = max_tokens
        self.tokens_used = 0
        self.seen_states: set[str] = set()

    def _select_child(self, node: SearchNode) -> Optional[SearchNode]:
        active = [c for c in node.children if not c.pruned]
        if not active:
            return None
        total_visits = max(1, sum(c.visits for c in active))
        return max(
            active,
            key=lambda c: c.q_value + self.c_puct * c.prior * (math.sqrt(total_visits) / (1 + c.visits)),
        )

    def _backpropagate(self, node: Optional[SearchNode], value: float) -> None:
        while node is not None:
            node.visits += 1
            node.value_sum += value
            node = node.parent

    def search(self, root_state: str) -> tuple[SearchNode, bool]:
        root = SearchNode(state=root_state, prior=1.0)
        self.seen_states.add(root.fingerprint())
        best_node = root
        best_score = -1.0

        for _ in range(self.max_iterations):
            if self.tokens_used >= self.max_tokens:
                break  # Hard token cap

            # 1. Pick a live promising branch
            node = root
            while node.children:
                next_node = self._select_child(node)
                if next_node is None:
                    node.pruned = True
                    break
                node = next_node
            if node.pruned:
                continue

            # 2. Expand and drop duplicate states
            candidates = self.expand_fn(node.state)
            added = []
            for next_state, prior, tok in candidates:
                self.tokens_used += tok
                child = SearchNode(state=next_state, prior=prior, parent=node)
                fp = child.fingerprint()
                if fp in self.seen_states:
                    continue
                self.seen_states.add(fp)
                node.children.append(child)
                added.append(child)
                if self.tokens_used >= self.max_tokens:
                    break

            if not added:
                node.pruned = True
                continue

            # 3. Verify externally and prune zero-score failures immediately
            for child in added:
                score, passed, tok = self.verify_fn(child.state)
                self.tokens_used += tok
                if score > best_score:
                    best_score = score
                    best_node = child
                if score <= 0.0:
                    child.pruned = True
                self._backpropagate(child, score)
                if passed:
                    return child, True
                if self.tokens_used >= self.max_tokens:
                    return best_node, False

        return best_node, False
```

Wrap it inside your outer [Loop controller](/en/articles/loop-engineering/) with explicit `max_branching=3`, `max_depth=4`, and wall-clock caps.

---

## 4. When to Skip MCTS

| Task | Best Pattern | Cost Multiplier | When It Fits |
|------|--------------|-----------------|--------------|
| Formatting / simple Q&A | Single pass + schema retry | `1.0x–1.2x` | `<1s` interactive SLA |
| Routine bug fixes / tool calls | Grounded errors + isolated critic (max 2 rounds) | `1.5x–3.0x` | Clear tracebacks or tests |
| Hard offline bugs / proofs | Pruned MCTS + step scoring | `5x–20x` | Cheap verifier, async minutes OK |

Log expanded search nodes into your trace backend ([Agent Observability & Debugging](/en/articles/agent-observability-debugging/)) so you can spot overly strict verifiers killing good branches.

---

## Frequently Asked Questions (FAQ)

### Q1: Why not just prompt the same model to reflect three times?
Without real compilers, tests, or retrieved snippets, self-review shares the exact same blind spots and often flips correct answers under sycophancy pressure. External ground truth breaks that loop.

### Q2: Same model or two different models for Actor and Critic?
Use two distinct model families when latency and policy permit—and always **hide the actor's persuasive reasoning text** from the critic.

### Q3: What happens if `c_puct` is too high or too low?
Too high widens search across unproven guesses and burns tokens slowly; too low locks onto the first mediocre patch. Start around `1.0–1.5` and tune on a Pass@1-vs-tokens plot.

### Q4: Why do PRMs save money compared to ORMs?
ORMs wait until the end to tell you something broke, paying for every doomed downstream step. PRMs flag broken steps immediately so search prunes dead branches early.
