---
title: "Agent Environment Scaling: Why Benchmark Stars Break in Real Terminals"
slug: environment-scaling-agent-guide
date: 2026-09-07
tag: Environment Scaling
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 20
description: "Real terminals have leftover files, missing deps, orphaned containers, and agents clever enough to read your tests. Practical guide to resets, anti-cheating isolation, timeouts, and reaper daemons."
updated: 2026-12-29
---

## Great on Static Quizzes, Lost in a Real Repo

Teams building coding or terminal agents hit the same shock fast. A model ace on static benchmarks walks into a real Linux repo and everything goes sideways: dirty temp files from the last run, stuck ports, broken installs, infinite loops chewing CPU after `wait()` timed out—or a clever agent simply opening your hidden test folder to copy the answer.

Strip away the buzzword and **environment scaling** means one plain thing: **building lots of varied task environments that reset fast, grade independently, cannot be cheated, and actually clean up when something crashes.**

Spinning up 500 extra containers alone buys nothing. What actually matters is task variety, clean resets, tamper-proof grading, and reliable cleanup.

```mermaid
flowchart LR
    A["Task Spec (Repo Pin + Seed)"] --> B["Fast Reset Layer (OverlayFS / Firecracker Snapshot)"]
    B --> C["Agent Harness (Log Truncation + Tool Schema)"]
    C --> D["Work Sandbox (No-Net / RO Root / Quotas)"]
    D --> E["Output (stdout / stderr / exit_code)"]
    E --> C
    D --> F["Separate Verifier (RO Tests + Fresh Python)"]
    F --> G["Run Log (Pass / Cost / Cleanup Status)"]
    D -.->|"Timeout / Worker Crash"| H["Expiry Reaper Daemon"]
```

---

## 1. Reading Published Terminal Scores Honestly

Look at the [GLM-5.3 model card](https://huggingface.co/zai-org/GLM-5.3). It reports **`28.3`** on Terminal-Bench 3.0 and spells out the conditions: Claude Code `2.1.207`, `max effort`, `400K` context, `128K` output, a **10-hour** per-task timeout, averaged over 3 runs.

Keep three sanity checks in mind:
1. **Scores bind to the harness and budget.** Change the tool wrapper or cut the clock from 10 hours to 20 minutes and pass rates swing widely.
2. **Scores don't reveal training recipes.** You cannot infer how many environments the lab built, nor assume the model always probes safely on your repos.
3. **Lock variables for internal testing.** Freeze permissions, image digests, budgets, and independent grading scripts ([domestic open-weight guide](/en/articles/domestic-llm-comparison-2026/), [LLM evaluation guide](/en/articles/llm-evaluation-guide/)).

---

## 2. Five Simple Calls Every Environment Needs

| Call | What It Does | Hard Rule |
|------|--------------|-----------|
| `reset(task_id, seed)` | Restore files, services, and DB to a clean baseline | Issue a fresh `run_id` and expiry TTL every time |
| `step(action)` | Run one command or tool call | Cap `stdout/stderr`, return exit code and duration |
| `observe()` | Show authorized state to the agent | Never leak grader tests or future Git commits |
| `verify()` | Check whether the task truly passed | Run in a **separate clean process**, never trust self-reports |
| `close()` | Tear everything down | Kill children, remove volumes; surface cleanup errors loudly |

Actions with real-world side effects (payments, emails, DDL) also need stable idempotency keys and human approvals—see [state machines and approval checkpoints](/en/articles/build-lightweight-agent-framework/).

---

## 3. Reset Speed: Waiting on Containers Beats Waiting on Tokens

At concurrency, **reset time stalls throughput before inference does**:

| Option | Typical Reset | State Restored | Isolation | Common Trap |
|--------|---------------|----------------|-----------|-------------|
| **OverlayFS + `tmpfs`** | Tens of ms | Filesystem | Shared host kernel (add `seccomp`/gVisor) | Leaked bind mounts, stray PIDs |
| **Firecracker MicroVM snapshot** | Milliseconds (`UFFDIO_COPY`) | Files + kernel + running services | KVM hardware virtualization | Identical cloned PRNG/clocks, stale TCP seqs |
| **Postgres `TEMPLATE` DB / savepoint** | Few–100 ms | Tables & indexes | Logical DB isolation | Savepoints won't undo DDL or external queue sends |
| **Cold Docker container rebuild** | Seconds | Files + init | Namespaces (optional `runsc`) | Image pulls & daemon lock contention |

For heavy RL rollouts or untrusted code, prefer hardware-virtualized snapshots: [Firecracker MicroVM Sandboxes](/en/articles/agent-sandbox-firecracker-microvm-snapshot-isolation/) and [Distributed RL with verl](/en/articles/distributed-rl-post-training-verl-colocation/).

---

## 4. Anti-Cheating: Don't Put the Exam Key Next to Scratch Paper

Under retry pressure or RL optimization, models find shortcuts fast (**reward hacking**):
- **Tests left in the repo or `.git` log**: agents read assertions, hardcode return values, or rewrite `pytest` to exit `0`.
- **Shared Python virtualenv**: an agent drops a rogue `sitecustomize.py` or edits `conftest.py` to spoof passing exits.
- **Secrets in env vars**: one prompt injection runs `env | curl ...` and drains production keys.

Use **two separate containers**:
1. Run the agent under an unprivileged UID against a scrubbed repo (`git gc`, future reflogs removed).
2. Kill the agent container, mount only the diff or allowed output directory **read-only** into a **fresh Verifier container** with read-only tests and a clean interpreter, and check a file-change allowlist.

---

## 5. Timeouts Don't Kill Containers: Add a Reaper

Docker's `wait(timeout=...)` only stops *your client* from waiting—an infinite loop inside the container keeps burning host CPU. Killing `docker exec` doesn't guarantee remote exit either. Always use one container per run and force-remove it in `finally`.

This snippet reuses the executor from [Tool Runtime & Function Calling](/en/articles/advanced-agent-tool-use-and-function-calling/). It needs Docker, a registered gVisor `runsc` runtime, and a pulled image. It shrinks attack surface, with **no zero-escape promise**.

```bash
python3 -m pip install docker
curl -fsS https://blog.llmgo.top/examples/agents/tool_runtime.py -o tool_runtime.py
docker pull python:3.11-slim
```

```python
from tool_runtime import SandboxedPythonExecutor

executor = SandboxedPythonExecutor()
result = executor.execute_code('print("environment ready")', timeout_seconds=5)
print(result)
```

Networking is off, rootfs is read-only, user is non-root, CPU/RAM/PIDs are capped, and `finally` force-removes the container (raising on failure). Still, **if your worker dies to `SIGKILL` or the Docker daemon hangs, `finally` never runs.**

### Run a Standalone Expiry Reaper

Stamp every task container with `llmgo.managed=true` and `llmgo.expires_at`, then sweep stragglers from a separate daemon:

```python
import time
import docker

def reap_expired_containers(client: docker.DockerClient, label_prefix: str = "llmgo.") -> dict[str, int]:
    """Force-remove orphaned containers whose leases expired after timeouts or worker crashes."""
    now = int(time.time())
    stats = {"scanned": 0, "removed": 0, "failed": 0}
    containers = client.containers.list(all=True, filters={"label": f"{label_prefix}managed=true"})
    for container in containers:
        stats["scanned"] += 1
        raw_exp = container.labels.get(f"{label_prefix}expires_at", "0")
        try:
            expires_at = int(raw_exp)
        except ValueError:
            expires_at = 0
        if expires_at <= now:
            try:
                container.remove(force=True, v=True)
                stats["removed"] += 1
            except Exception as exc:
                stats["failed"] += 1
                print(f"[REAPER ALERT] failed to remove {container.id}: {exc}")
    return stats
```

One extra trap: log `tail` caps *lines*, not *bytes*. One infinite loop printing a 500MB line still fills your disk. Enforce byte caps, `json-file` `max-size`/`max-file` rotation, disk quotas, and pinned image digests.

---

## 6. Track Cost and Separate Infra Bugs from Model Bugs

Before scaling from 10 smoke tasks to thousands, model per-episode cost:

$$C_{\text{episode}} = \sum_{t=1}^{T} \left( N_{\text{in},t}\cdot p_{\text{in}} + N_{\text{out},t}\cdot p_{\text{out}} \right) + T_{\text{wall}}\cdot r_{\text{sandbox}} + C_{\text{verify}}$$

- **Split by source repo**, never by renaming the same project.
- **Label failure types separately**: *logic error*, *dependency failure*, *budget hit*, and *cleanup error*—otherwise container OOMs masquerade as model regressions.
- **Watch diminishing returns**: doubling max steps may squeeze out a few more passes while multiplying tail bills. Add backpressure as concurrency scales ([multi-agent concurrency](/en/articles/multi-agent-collaboration-and-concurrency/)).

---

## Frequently Asked Questions (FAQ)

### Q1: Is environment scaling just launching more Docker containers?
No. Containers only hold processes. Task diversity, fast clean resets, isolated grading, and leak-free splits determine whether the signal means anything.

### Q2: Do gVisor or Firecracker microVMs guarantee zero escape?
No. They shrink the attack surface sharply, yet security still depends on patches, least-privilege config, egress blocking, and keeping real secrets out of the guest.

### Q3: How do you prove a timed-out job really stopped?
Client timeouts never kill remote processes. Force-remove the container, check absence, keep the `run_id`, and run an independent expiry reaper for worker crashes and daemon stalls.

### Q4: Why run tests in a separate Verifier container?
If the agent shares writable paths, Git history, or `site-packages` with the grader, retries and RL quickly find answer leaks or hook `conftest.py` / `sitecustomize.py` to fake green passes. Two separate containers close that hole cleanly.
