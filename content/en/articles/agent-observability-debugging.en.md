---
title: "Agent Observability: Everything Returned 200 OK, Yet Prod Still Caught Fire"
slug: agent-observability-debugging
date: 2026-06-15
tag: Observability
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 19
description: "Classic APM watches HTTP errors, but the worst agent bugs return 200 OK. Practical OpenTelemetry span trees, MCP traceparent propagation, tail-based sampling math, and zero-cost Cassette replay."
extraTags:
  - Observability
  - Debugging
  - Trajectory Evaluation
  - OpenTelemetry
updated: 2026-12-29
---

## Every Request Was `200 OK`—And Prod Still Broke

For regular web services, HTTP status codes, `p99` latency, and stack traces catch most disasters.

AI agents fail quietly with **`HTTP 200 OK`**:
- The model makes up a bogus argument and marches straight into step 4;
- Retrieval misses the one refund rule that matters, so every downstream step reasons cleanly off the wrong premise;
- A loop hits the same database twelve times until timeout, burning dollars along the way.

Debugging agents means tracing **what the model saw, what tools it called, and what each step cost**. Four pieces cover 95% of real needs: standard spans, trace propagation across MCP, tail-based sampling, and deterministic replay.

```mermaid
flowchart TB
    A["API Gateway (Mint traceparent)"] --> B["agent.run (Root Span: run_id / budget / exit)"]
    B --> C["context.assemble (Prefix Hash / Cache Hit)"]
    B --> D["llm.generate (gen_ai.* attrs / tokens / cost)"]
    B --> E["tool.execute (Inject MCP _meta.traceparent)"]
    E --> F["Remote MCP Server (SQL / Shell / HTTP)"]
    B --> G["eval.guardrail (Checks / Async Judge)"]
    B --> H["Tail Sampler (100% Errors + Tails / 5% Normal)"]
    H --> I["Trace Store (Langfuse / Phoenix / OTel)"]
```

---

## 1. Use OpenTelemetry GenAI Instead of Inventing Custom Logs

Skip homegrown JSON schemas that lock you out of every dashboard tool. Use **OpenTelemetry GenAI (`gen_ai.*`)** or **OpenInference** (supported by Langfuse and Arize Phoenix):

| Span | Covers | Fields Worth Logging |
|------|--------|----------------------|
| `agent.run` | Full run | `agent.run_id`, `agent.max_steps`, `agent.exit_reason`, `agent.total_cost_usd` |
| `llm.generate` | One model call | `gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `llm.cache_read_tokens`, `llm.prefix_hash` |
| `tool.execute` | One tool call | `tool.name`, `tool.idempotency_key`, `tool.exit_code`, `tool.offloaded_artifact_id` |
| `retrieval.query` | Search step | `retrieval.index`, `retrieval.top_k`, `retrieval.doc_ids`, `retrieval.rerank_score_max` |
| `guardrail.check` | Safety/schema | `guardrail.policy`, `guardrail.passed`, `guardrail.violation_code` |

> **Redact first**: scrub phone numbers, keys, bearer tokens, and PII inside your OTel Collector *before* spans leave your cluster.

---

## 2. Pass `traceparent` Across Async Workers and MCP

Agents fan out with `asyncio.gather` and talk to remote **MCP** servers. Drop W3C `traceparent` once and one execution tree shatters into disconnected fragments.

- **In-process async**: `contextvars` follows `asyncio.create_task`, but thread pools and queues need an explicit `carrier` dict.
- **Over MCP**: stuff `traceparent` into JSON-RPC `_meta`, then extract it on the server:

```python
from opentelemetry import trace
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

propagator = TraceContextTextMapPropagator()
tracer = trace.get_tracer("llmgo.agent.runtime")

def build_mcp_call_params(tool_name: str, arguments: dict) -> dict:
    """Attach W3C traceparent inside MCP _meta so remote calls stay on the same tree."""
    carrier: dict[str, str] = {}
    propagator.inject(carrier)
    return {
        "name": tool_name,
        "arguments": arguments,
        "_meta": carrier,
    }

def handle_mcp_request(params: dict):
    """Extract upstream traceparent on the MCP server and open the child span."""
    parent_ctx = propagator.extract(params.get("_meta", {}))
    with tracer.start_as_current_span(f"mcp.tool.{params['name']}", context=parent_ctx) as span:
        span.set_attribute("tool.name", params["name"])
        return {"ok": True}
```

For authorization around those MCP calls, see [Agent Security & MCP Permission Governance](/en/articles/agent-security-prompt-injection-mcp-permission-governance/).

---

## 3. Storage Math: Why 5% Head Sampling Throws Away Every Real Bug

Agent traces are bulky. At `100,000` runs/day × `12` spans × `40 KB`:

$$\text{Raw Daily Volume} = 100{,}000 \times 12 \times 40\text{ KB} \approx 48\text{ GB/day} \approx 1.44\text{ TB/month}$$

Flip on 5% **head sampling** at the front door and you just threw away **95% of rare doom loops, spikes, and bad tool calls**.

Use **tail-based sampling** after `agent.run` finishes (and spill giant payloads to object storage):
1. **Keep 100%**: errors, `doom_loop`, `budget_exceeded`, guardrail hits, escalations;
2. **Keep 100%**: slowest or priciest `5%` outliers (e.g., `> $0.50` or `> 60s`);
3. **Keep 5%**: random healthy runs to track drift.

With ~`1.5%` errors + `~5%` outliers (~`6%` combined after dedup) + `5%` healthy, you store **`~10.7%`**—**cutting bills ~89% while keeping 100% of real incidents.**

---

## 4. Reproduce Step-7 Crashes Locally with Cassette Replay

"It died in prod, yet passes locally every time" happens because sampling, live APIs, and DB rows move.

Record `(step, kind, req_hash, resp)` on critical runs. Locally, replay those exact responses—zero API spend, zero prod DB writes, and instant counterfactual tweaks on step 5:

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

## 5. Turn Bad Traces into Weekly Regression Tests

- **Live watch list**: `prefix_cache_hit_rate` (drops reveal broken prefixes), `tool_schema_error_rate`, repeated-call rate, and user pushback right after a reply ("no, undo that").
- **Offline golden set**: pull `20–50` scrubbed real failures into CI every week so old bugs stay dead ([Agent Orchestration & Evals](/en/articles/agent-orchestration-evals/), [LLM Evaluation Guide](/en/articles/llm-evaluation-guide/)).

---

## Frequently Asked Questions (FAQ)

### Q1: Why use OpenTelemetry span trees when I already save full prompt logs?
Flat text logs hide parent-child timing. When a run stalls for 8 seconds, spans immediately tell you whether prefill, retries, or one slow MCP SQL call ate the time—and plug straight into Langfuse, Phoenix, or Tempo.

### Q2: Head sampling vs tail sampling—what's the real trade-off?
Head sampling rolls dice at entry and dumps 95% of rare incidents. Tail sampling waits until the run ends so you pay ~11% storage while keeping 100% of failures and outliers.

### Q3: How do you debug a flaky prod run without paying API fees or mutating data?
Replay a recorded Cassette keyed by `(step, kind, req_hash)`. Mock IO locally and unmock only the one step whose prompt you are testing.

### Q4: What compliance mistake bites teams most often with traces?
Exporting raw secrets or PII to SaaS trace backends. Redact inside the Collector before export and encrypt oversized blobs in TTL-bounded object storage.
