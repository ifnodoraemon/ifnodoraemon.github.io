---
title: "RLVR, Verifiable Rewards & Sandbox Verifiers: Stopping Reward Hacking"
slug: rlvr-verifiable-rewards-sandbox-verifier-prm
date: 2026-12-29
tag: Verifiable RL
tagClass: tag-emerald
category: Model Engineering
series: llm-post-training
seriesOrder: 13
description: "Engineering guide to Reinforcement Learning with Verifiable Rewards (RLVR): deterministic math/code verifiers, anti-reward-hacking sandboxing, GRPO zero-variance filtering, and PRM hybrids."
updated: 2026-12-29
---

## 1. Why RLVR Replaces Neural Reward Models for Reasoning Tasks

Classic RLHF trains a neural **Reward Model (RM)** from human preferences. On hard math, systems coding, and debugging, neural RMs hit two structural ceilings:
1. **Reward hacking**: policy models quickly optimize for superficial RM biases (verbose formatting, confident tone) instead of correctness.
2. **Verification bottleneck**: human raters cannot reliably verify a 500-line concurrency patch quickly.

**RLVR (Reinforcement Learning with Verifiable Rewards)** replaces the fuzzy RM with a **deterministic verifier**—symbolic equivalence checks, isolated unit tests, SQL result-set diffs, or formal theorem provers (Lean):

$$r(x, y) = \mathbb{I}\!\left[\text{Verify}(x, y) = \text{PASS}\right] + \lambda_{\text{fmt}} \cdot r_{\text{format}}(y)$$

```mermaid
flowchart LR
    A["Task Pool (Math / Code / SQL / Tools)"] --> B["Actor Rollout (G Completions per Prompt)"]
    B --> C["Format Gate (Extraction / Length Caps)"]
    C --> D["Isolated Async Verifiers (SymPy / Sandboxed Pytest)"]
    D --> E["Reward Shaping + Anti-Hacking Guards"]
    E --> F["GRPO Group Advantage (Drop Zero-Variance Groups)"]
    F --> G["Policy Update (Clipped Objective + Optional KL)"]
```

## 2. GRPO Advantage Math & Zero-Variance Group Waste

Building on [Test-Time Compute & GRPO](/en/articles/test-time-compute-grpo/), sample $G$ completions $\{y_1, \dots, y_G\}$ per prompt $x$ and normalize group rewards:

$$A_i = \frac{r_i - \text{mean}(\{r_1, \dots, r_G\})}{\text{std}(\{r_1, \dots, r_G\}) + \epsilon}$$

Three production issues dominate scaled RLVR runs:
1. **Zero-variance groups**: prompts solved `100%` or `0%` across all $G$ samples yield $A_i \equiv 0$—burning full rollout FLOPs for zero gradient. Apply **dynamic filtering** and curriculum resampling targeting the `0.1–0.9` pass band.
2. **Length bias**: pair token-level normalization with soft over-length penalties to stop rambling incorrect chains.
3. **Verifier stragglers**: one infinite loop stalls an entire synchronous batch. Execute code verifiers in hard-timeout MicroVM/gVisor pools (see [Firecracker MicroVM Sandboxes](/en/articles/agent-sandbox-firecracker-microvm-snapshot-isolation/) and [Distributed RL with verl](/en/articles/distributed-rl-post-training-verl-colocation/)).

## 3. Common Reward-Hacking Vectors & Defenses

| Exploit Vector | Policy Shortcut | Required Defense |
|----------------|-----------------|------------------|
| **Test tampering** | Overwriting `test_*.py` or monkeypatching `pytest` | Physical separation: read-only test mount in a separate Verifier container |
| **Early exit** | Calling `sys.exit(0)` / `os._exit(0)` inside solution code | Run assertions via IPC returning serialized results, not bare exit codes |
| **Symbolic DoS** | Emitting deeply nested algebra to time out `SymPy` | Hard subprocess timeouts mapping timeouts to `0.0` |
| **Format farming** | Broken logic wrapped in spotless `<think>`/JSON tags | Cap `r_format <= 0.05` vs `1.0` correctness reward |

### Timeout-Guarded Verifier Skeleton (Python)

```python
import re
import signal
from dataclasses import dataclass

ANSWER_RE = re.compile(r"\\boxed\{([^}]*)\}")

@dataclass(frozen=True)
class VerifyResult:
    score: float
    correct: bool
    reason: str

def extract_last_boxed(text: str) -> str | None:
    matches = ANSWER_RE.findall(text)
    return matches[-1].strip() if matches else None

def verify_math_symbolic(completion: str, expected_expr: str, timeout_s: int = 2) -> VerifyResult:
    """Timeout-guarded verifier; ALWAYS run inside a separate no-net sandbox worker."""
    candidate = extract_last_boxed(completion)
    if candidate is None:
        return VerifyResult(score=0.0, correct=False, reason="MISSING_BOXED")

    def _handle_timeout(signum, frame):
        raise TimeoutError("sympy verification timed out")

    old_handler = signal.signal(signal.SIGALRM, _handle_timeout)
    signal.alarm(timeout_s)
    try:
        if len(candidate) > 256:
            return VerifyResult(score=0.0, correct=False, reason="EXPR_TOO_LONG")
        import sympy as sp
        lhs = sp.simplify(sp.sympify(candidate))
        rhs = sp.simplify(sp.sympify(expected_expr))
        is_eq = bool(sp.simplify(lhs - rhs) == 0)
        return VerifyResult(
            score=1.0 if is_eq else 0.05,
            correct=is_eq,
            reason="EXACT_MATCH" if is_eq else "VALUE_MISMATCH",
        )
    except TimeoutError:
        return VerifyResult(score=0.0, correct=False, reason="VERIFY_TIMEOUT")
    except Exception:
        return VerifyResult(score=0.0, correct=False, reason="PARSE_ERROR")
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old_handler)
```

> **Security warning**: `sympy.sympify` carries `eval`-like execution risk. Never execute untrusted model completions inside the trainer host process—always isolate verifiers inside no-network, memory-capped sandbox workers.

## 4. Combining RLVR with Curated SFT & PRMs

- **Cold-start SFT/RFT**: raise `pass@G` above `0.1` using deduplicated verifiable traces ([LLM Data Engineering](/en/articles/llm-data-engineering-minhash-dedup-quality-filtering/)) before starting RL.
- **Dense partial credit**: optionally award bounded fractional credit for passing hidden unit-test subsets (e.g., capped below `0.8`), reserving `1.0` strictly for full-suite passes.
- **Train-serve synergy**: learned self-verification transfers directly into inference-time [Pruned MCTS & Grounded Self-Correction](/en/articles/agent-reflection-self-correction/).

---

## Frequently Asked Questions (FAQ)

### Q1: If RLVR prevents hacking so well, why keep DPO/RLHF at all?
Because open-ended tasks—style, creative writing, helpfulness, and nuanced safety trade-offs—have no deterministic verifier. Production labs run a dual track: RLVR for verifiable reasoning/coding/tools, and preference optimization for subjective alignment.

### Q2: What breaks if `r_format` is set too high (e.g., `0.4`)?
Early in training when correctness is near `0%`, policies collapse onto emitting spotless tags around garbage answers to farm format points safely. Keep format shaping tiny (`<= 0.05`) relative to task correctness (`1.0`).

### Q3: Why can't `sympy.sympify()` run directly inside the trainer worker?
Pathological expressions trigger exponential simplification memory blowups, and `sympify` evaluates string syntax unsafely. Isolate every verifier inside a no-network subprocess sandbox with strict CPU, memory, and wall-clock limits.

### Q4: How do you avoid wasting compute on all-pass or all-fail GRPO batches?
Maintain rolling pass-rate statistics and dynamically filter prompts into the `0.1–0.9` informative band so rollout GPUs spend FLOPs exclusively on non-zero-variance groups.
