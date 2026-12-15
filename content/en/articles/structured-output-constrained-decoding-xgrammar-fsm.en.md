---
title: "Structured Outputs & Constrained Decoding: Outlines FSM, XGrammar PDA, and Speculative Synergy"
slug: structured-output-constrained-decoding-xgrammar-fsm
date: 2026-12-12
tag: Constrained Decoding
tagClass: tag-purple
category: Inference Systems
series: llm-inference
seriesOrder: 13
description: "Deep dive into BPE-to-grammar boundary alignment, Outlines regex DFA compilation bounds, XGrammar pushdown automata with adaptive token mask caching, CPU-GPU overlap, and EAGLE-3/MTP speculative decoding."
featured: true
featuredStats:
  - label: Automaton Core
    value: DFA vs XGrammar PDA
  - label: Mask Latency
    value: < 40 us / Step
  - label: 128K Bitmask
    value: 15.66 KiB / Req
extraTags:
  - XGrammar
  - Constrained Decoding
  - Structured Outputs
  - Pushdown Automaton
  - Speculative Decoding
---

> [!NOTE] Executive Summary (TL;DR)
> - **Tokenization-Grammar Impedance Mismatch**: Modern Byte-Level BPE vocabularies such as Llama-3 ($\lvert V \rvert = 128,256$) and Qwen2.5 ($\lvert V \rvert = 152,064$) emit subwords that cross multiple syntax terminals and split multi-byte UTF-8 codepoints. Naively running a general parser over all 128K tokens per decode step costs **15–50 ms** on CPU—completely eclipsing a **5–15 ms** GPU decode forward pass.
> - **Outlines DFA vs. XGrammar Pushdown Automaton (PDA)**: First-generation regex DFAs cannot natively express recursive Context-Free Grammars (nested JSON `$ref` or recursive ASTs) and suffer exponential subset-construction blowup on large multi-tool schemas. XGrammar pairs a **byte-level PDA** with a **vocabulary Character Trie**, precomputing **over 99%** of context-independent tokens into an **Adaptive Token Mask Cache** and dynamically verifying **under 1%** of stack-popping tokens in **`< 40 μs` per step**.
> - **Zero-Overhead System Pipeline & Speculative Synergy**: Packing masks into `int32` bitmasks (`15.66 KiB / Req` for 128K vocab—32× smaller than FP32 masks), masking logits in-place via coalesced GPU kernels, hiding CPU work inside SGLang / vLLM V1 async CPU-GPU overlap, and synchronizing `GrammarMatcher.rollback()` with [EAGLE-3 / MTP speculative decoding](/en/articles/speculative-decoding-eagle-guide/) unlocks 100% syntax validity at near-native throughput.

## 1. The Tokenization-Grammar Impedance Mismatch

In production [multi-step Agent tool use and function calling](/en/articles/advanced-agent-tool-use-and-function-calling/) pipelines, relying on prompt instructions plus post-hoc `json.loads()` retries breaks down under **compound reliability decay**. Let $p$ denote the single-turn probability that an unconstrained model emits syntactically valid JSON matching a strict schema. Across an $N$-step chained agent trajectory, the probability of completing the entire workflow without a single parser failure is:

$$
P_{\text{e2e}}(N) = p^{N}
$$

Even at $p = 0.985$ single-turn validity, a 12-step agent workflow drops to $0.985^{12} \approx 83.4\%$ reliability, and a 30-step orchestration loop plunges to $0.985^{30} \approx 63.5\%$. Injecting parse-error tracebacks to retry also invalidates shared KV cache prefixes, forces redundant prefills, and inflates P99 tail latency. Production engines must therefore enforce syntax inside the decoding kernel by setting invalid token logits to $-\infty$ before sampling—locking $p = 1.000$ mathematically ($1.0^{N} = 1.0$).

### 1.1 BPE Subword Vocabularies vs. Byte-Level Formal Grammars

Classical compiler lexers consume uniform character or byte streams, whereas modern LLMs (Llama-3 at $\lvert V \rvert = 128,256$; Qwen2.5 at $\lvert V \rvert = 152,064$) emit variable-length Byte-Level BPE subwords. Aligning these two worlds exposes two structural hazards:

1. **Cross-Terminal Subword Merging**: BPE merges bytes purely by frequency, ignoring grammar boundaries. Single tokens like `"},"items":[`, `": "`, `true}`, and `")\n` span multiple terminals at once—`"},"items":[` closes a string `"`, pops an object `}`, consumes `,`, emits key `"items"`, consumes `:`, and pushes an array `[` in one step.
2. **Split UTF-8 Codepoints**: Byte-Level BPE routinely splits 3-byte characters (e.g., `U+4E2D` = `0xE4 0xB8 0xAD`) or 4-byte emojis across adjacent tokens (`[0xE4, 0xB8]` then `[0xAD]`). Character-level parsers reject leading byte fragments as `U+FFFD`. **Production automata must therefore run natively at the byte level (`uint8`) with an embedded RFC 3629 UTF-8 transition table.**

### 1.2 The CPU Cost of Naive Per-Step Vocabulary Scanning

Consider evaluating every candidate token in the vocabulary from scratch on CPU at decode step $t$. For Llama-3 ($\lvert V \rvert = 128,256$) with an average subword length of $\bar{l} \approx 4.5\text{ bytes}$, a single request step demands:

$$
N_{\text{trans}} = \lvert V \rvert \times \bar{l} \approx 128,256 \times 4.5 \approx 5.77 \times 10^{5}\text{ byte transitions / step}
$$

Even in optimized C++, advancing a general CFG/JSON parser per byte (stack copying, hash lookups, cache misses) takes `30–80 ns`. Single-request mask generation alone hits **`17.3–46.2 ms`** (often **`15–50 ms`** under contention)—eclipsing a **`5–15 ms`** GPU decode step (TPOT) and stalling continuous batching at `Batch = 64`.

---

## 2. Two Generations of Constrained Automata: Outlines DFA vs. XGrammar PDA

To push 128K-vocabulary mask generation from tens of milliseconds down to tens of microseconds, serving engines have converged on three architectural paradigms: **Outlines (Regex DFA)**, **XGrammar (Byte-Level Pushdown Automaton)**, and **`llguidance` (Lazy Earley Parser + Regex Derivatives)**.

| Dimension | Gen 1: `Outlines` (Regex DFA) | Gen 2: `XGrammar` (Byte-Level PDA) | Alternative: `llguidance` (Earley + Regex Derivatives) |
| :--- | :--- | :--- | :--- |
| **Chomsky Expressiveness** | **Type-3 Regular Languages**; cannot represent arbitrary recursive CFGs (nested `$ref` / ASTs) without bounded depth unrolling | **Type-2 Context-Free Grammars (CFG)**; native arbitrary recursion for nested JSON Schema, EBNF, SQL, and code | **Type-2 General CFG + Lexer**; supports Lark, EBNF, JSON Schema, and ambiguous grammars |
| **Vocabulary Indexing Strategy** | Compiles schema regex to minimized DFA; precomputes static `dfa_state -> allowed_token_ids` map | **Byte-level PDA + Vocab Character Trie**; precompiles `>99%` context-independent tokens into adaptive cache, checks `<1%` stack-popping tokens live | Lazily constructs regex-derivative DFAs; prunes vocabulary via trie over live Earley item sets |
| **Compilation Latency (Complex Multi-Tool Schema)** | **High (100 ms to tens of seconds)**; large `anyOf` unions trigger NFA-to-DFA subset-construction blowup | **Low (ms to tens of ms)**; rules compile independently with no global DFA blowup; persistent cross-request cache | **Near-zero (sub-ms to single-digit ms)**; lazy expansion avoids upfront compile stalls |
| **Memory Footprint** | Can balloon to **hundreds of MB or GB** under state explosion | **Compact (hundreds of KB to few MB)**; 3-way adaptive encoding shrinks cache by **10×–100×** | **Low**; caches only visited regex-derivative states on demand |
| **Per-Step Mask Latency (128K Vocab)** | $O(1)$ lookup, though legacy Python list-to-tensor paths added ms overhead | **`< 40 μs / Step`** (direct write into pre-allocated `int32` bitmask) | **`~40–60 μs / Step`** (can rise under deeply ambiguous CFGs) |
| **Speculative Rollback (`rollback`)** | Supported (save/restore DFA state ID) | **Native $O(1)$** via immutable persistent stack trail | **Native** via Earley parse-stack snapshots |

### 2.1 Generation 1 (`Outlines` DFA): Static Indexing and Its Two Production Limits

`Outlines` pioneered mainstream constrained decoding by translating a JSON Schema into an equivalent regular expression, minimizing it into a Deterministic Finite Automaton (DFA), and precomputing an offline vocabulary index for every DFA state $q \in Q$:

$$
\text{Index}[q] = \{ v \in V \mid \delta^{*}(q, \text{bytes}(v)) \neq \emptyset \}
$$

Runtime mask construction reduces to an $O(1)$ table lookup. In high-scale production agent serving, however, pure DFA indexing hits two fundamental ceilings:

1. **Chomsky Type-3 Expressiveness Bound**: Finite automata lack stack memory and cannot represent arbitrary recursive CFGs such as self-referential JSON `$defs` / `$ref` trees, nested ASTs, or SQL subqueries without bounded-depth unrolling ($D_{\max}$), sacrificing completeness while inflating state counts.
2. **NFA-to-DFA State Explosion**: Enterprise agents routinely combine 20–50 tool schemas into one large `anyOf` / `oneOf` Union JSON Schema with optional keys. Subset construction incurs worst-case $O(2^{\lvert Q_{\text{NFA}} \rvert})$ blowup, causing multi-second compile stalls and hundreds of MB of state tables.

### 2.2 Generation 2 (`XGrammar`): Byte-Level PDA, Character Trie, and Adaptive Mask Cache

Introduced by Dong, Ruan, Chen, et al. (MLSys), XGrammar replaces global DFA flattening with a **byte-level Pushdown Automaton (PDA)**: each rule compiles to a compact local automaton while recursion lives on an explicit call stack, unlocking Type-2 CFG expressiveness without DFA blowup.

Rather than caching masks over unbounded stack combinations, XGrammar exploits a key statistical invariant: **at any PDA stack-top rule position $f$, over 99% of vocabulary tokens are decided locally without popping past the current stack frame.**

At compile time, XGrammar indexes all 128K token byte strings into a **Vocabulary Character Trie** (shared prefixes compute once; dead edges prune entire subtrees). Starting from `(SENTINEL, f)`, a single pruned Trie DFS partitions $V$ into three disjoint sets:

- **Context-Independent Accepted $V_{\text{acc}}(f)$**: All bytes stay validly inside frame $f$ without hitting `SENTINEL`—valid regardless of caller stack depth.
- **Context-Independent Rejected $V_{\text{rej}}(f)$**: A prefix byte fails locally (or violates the follow-set) before popping—unconditionally invalid.
- **Context-Dependent Stack-Poppers $V_{\text{unc}}(f)$**: Tokens that close $f$ mid-token and pop across `SENTINEL` (e.g., `}`, `]}`, `",`, `")\n`, `},"items":[`). Representing **under 1%** of $V$, only these candidates are checked against the live PDA stack at runtime.

To compress cache storage, XGrammar's **Adaptive Token Mask Cache** picks the tightest representation by accepted cardinality $k = \lvert V_{\text{acc}}(f) \rvert$ relative to $N = \lvert V \rvert$:

- **Allow-List (`int32` IDs, $4k$ B)** when $k < N / 32$ (`< 4,008` for Llama-3)—ideal for colons, booleans, and narrow enums;
- **Reject-List (inverted `int32` IDs, $4(N - k)$ B)** when $N - k < N / 32$—ideal inside JSON string bodies where nearly all tokens except unescaped `"`, `\`, and control bytes (`0x00–0x1F`) are valid;
- **Dense Bitset ($4\lceil N / 32 \rceil$ B)** in the middle range $N / 32 \le k \le 31N / 32$.

Combined with an immutable **Persistent Tree-Structured Stack** (parent-pointer sharing for $O(1)$ branching and rollback), XGrammar cuts cache memory by 10×–100× and builds full 128K masks in **`< 40 μs` per step**.

```mermaid
flowchart TB
    subgraph CompilePhase["Compile-Time (Cached Across Requests)"]
        direction TB
        C1["JSON Schema / EBNF Grammar"] --> C2["GrammarCompiler: Byte-Level PDA Rules"]
        V1["128K BPE Token Raw Bytes"] --> V2["Build Vocab Character Trie"]
        C2 --> C3["Pruned Trie DFS from (SENTINEL, f)"]
        V2 --> C3
        C3 --> C4["Context-Independent (over 99% Vocab)<br/>Adaptive Token Mask Cache<br/>Allow-List / Reject-List / Dense Bitset"]
        C3 --> C5["Context-Dependent Stack-Poppers (under 1%)<br/>e.g. '}', ']}', 'items:[' candidate IDs"]
    end

    subgraph DecodePhase["Decode-Time (under 40 us / Step)"]
        direction TB
        D1["GrammarMatcher Persistent PDA Stack"] --> D2["Inspect Top Rule Frame f_top"]
        D2 --> D3["Fast Copy / Scatter Context-Independent Mask"]
        C4 -.->|"O(1) Cache Lookup"| D3
        D2 --> D4["Dynamically Check under 1% Poppers vs Live Stack"]
        C5 -.->|"Tiny Candidate List"| D4
        D3 --> D5["Bitwise OR -> Compact int32 Bitmask<br/>(128K Vocab = 4,008 words = 15.66 KiB)"]
        D4 --> D5
    end
```

---

## 3. Compact int32 Bitmask Layout, GPU Masking Kernel, and Zero-Overhead CPU-GPU Overlap

### 3.1 Bitmask Memory Math and PCIe Transfer Budget

Validity per token is strictly 1 bit (`1` allowed, `0` masked). Packing 32 consecutive token flags into one `int32` word requires $W = \lceil \lvert V \rvert / 32 \rceil$ words per sequence:

| Mask Format | Bits / Token | Llama-3 ($\lvert V \rvert = 128,256$) Per Req | Llama-3 `Batch = 256` Total | Qwen2.5 ($\lvert V \rvert = 152,064$) Per Req | PCIe Gen5 x16 Effective DMA (`Batch=256`, ~52 GB/s) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`float32` Additive Mask** | 32 bits | `501.00 KiB` (`513,024 B`) | `125.25 MiB` (`131.33 MB`) | `594.00 KiB` | `~2,526 μs` (`2.53 ms`) |
| **`uint8` / `bool` Mask** | 8 bits | `125.25 KiB` (`128,256 B`) | `31.31 MiB` (`32.83 MB`) | `148.50 KiB` | `~631 μs` |
| **Compact `int32` Bitmask** | **1 bit** | **`15.66 KiB` (`16,032 B`, 4,008 words)** | **`3.91 MiB` (`4.10 MB`)** | **`18.56 KiB` (4,752 words)** | **`< 80 μs` (`~78.8 μs`)** |

Packing into `int32` bitmasks shrinks H2D PCIe bandwidth and GPU reads by **32×** vs. `float32` masks and **8×** vs. `bool` masks. With $128,256 = 4,008 \times 32$ exact alignment, a full `Batch = 256` payload is just `3.91 MiB` (`4.10 MB`), transferring over pinned PCIe Gen5 DMA in **under `80 μs`** and fitting inside H100's `50 MB` L2 cache.

### 3.2 Coalesced In-Place GPU Logit Bitmask Kernel

Once resident in GPU HBM, the bitmask must never be expanded into an intermediate `bool` tensor before calling `masked_fill_()`, which would immediately surrender the 32× memory bandwidth win (see our [CUDA Warp & Triton Fused Kernel Engineering Guide](/en/articles/gpu-kernel-engineering-cuda-warp-triton-fused-ops/)). Instead, a fused GPU kernel aligns 32 contiguous warp lanes directly against a single 32-bit word: all 32 lanes read `bitmask[b, token_id >> 5]` in one coalesced load, test `((word >> (token_id & 31)) & 1) == 0` in registers, and write `-inf` in-place **only** for disallowed entries (skipping HBM writes on allowed tokens!):

```python
import torch
import triton
import triton.language as tl


@triton.jit
def apply_token_bitmask_inplace_kernel(
    logits_ptr,          # [B, vocab_size], FP16 / BF16 / FP32
    bitmask_ptr,         # [B, ceil(vocab_size / 32)], int32
    vocab_size: tl.constexpr,
    logits_row_stride,
    bitmask_row_stride,
    BLOCK_SIZE: tl.constexpr,  # Multiple of 32, e.g., 1024
):
    b_id = tl.program_id(axis=0)
    offs = tl.program_id(axis=1) * BLOCK_SIZE + tl.arange(0, BLOCK_SIZE)
    in_bounds = offs < vocab_size

    # 32 contiguous token_ids share one int32 bitmask word -> coalesced warp access
    word = tl.load(
        bitmask_ptr + b_id * bitmask_row_stride + (offs >> 5),
        mask=in_bounds,
        other=0,
    )
    disallowed = ((word >> (offs & 31)) & 1) == 0
    tl.store(
        logits_ptr + b_id * logits_row_stride + offs,
        float("-inf"),
        mask=in_bounds & disallowed,
    )


def apply_bitmask_triton(logits: torch.Tensor, bitmask: torch.Tensor) -> None:
    B, V = logits.shape
    grid = (B, triton.cdiv(V, 1024))
    apply_token_bitmask_inplace_kernel[grid](
        logits, bitmask, vocab_size=V,
        logits_row_stride=logits.stride(0),
        bitmask_row_stride=bitmask.stride(0),
        BLOCK_SIZE=1024,
    )
```

On an H100 (`3.35 TB/s` HBM3), masking a `Batch = 256, vocab = 128,256` BF16 logits tensor takes only **`20–35 μs`** and captures cleanly inside static **CUDA Graphs**.

### 3.3 Zero-Overhead CPU-GPU Overlap (SGLang Overlap Scheduler & vLLM V1)

In [SGLang vs. vLLM Architecture](/en/articles/sglang-vs-vllm-architecture/) and [Inference Engine Core Architecture Internals](/en/articles/inference-engines-core-architecture-internals/), both SGLang's Overlap Scheduler and vLLM V1 avoid synchronous `> 1 ms` CPU stalls by exploiting one clean invariant: **Step $t+1$'s grammar bitmask depends only on Step $t$'s sampled token, never on Step $t+1$'s Transformer forward pass.** After sampling `token_ids(t)`, the GPU launches Step $t+1$ forward (`5–15 ms`) immediately while a `1 KiB` async D2H transfer triggers an 8-thread CPU pool (`~1.0 ms` for `Batch = 256`) and an async H2D DMA (`< 80 μs`) on a dedicated copy stream—hiding **100%** of CPU grammar latency inside the GPU forward shadow.

```mermaid
sequenceDiagram
    participant CPU as "CPU Grammar Pool (8 Threads)"
    participant Copy as "CUDA H2D/D2H Copy Stream"
    participant GPU as "GPU Compute Stream (Transformer + Sampler)"

    Note over GPU: "Step t Sampling Complete -> token_ids(t)"
    GPU->>Copy: "Async D2H token_ids(t) (1 KiB)"
    activate GPU
    Note over GPU: "Launch Step t+1 Transformer Forward Immediately (8~12 ms)"
    Copy->>CPU: "token_ids(t) Ready on Host"
    activate CPU
    Note over CPU: "Parallel accept_token + fill_next_token_bitmask (~1.0 ms)"
    CPU->>Copy: "Submit Pinned int32 Bitmask (3.91 MiB)"
    deactivate CPU
    activate Copy
    Note over Copy: "Async H2D DMA (under 80 us) + Record CUDA Event"
    Copy-->>GPU: "Event Signaled (Bitmask Already in HBM)"
    deactivate Copy
    Note over GPU: "lm_head Done -> StreamWaitEvent(0 us) -> Bitmask Kernel -> Sample"
    deactivate GPU
```

---

## 4. Constrained Decoding Synergy with Speculative Decoding (`EAGLE-3` / `MTP`) & Jump-Forward

### 4.1 Why Unguided Drafting Collapses Acceptance Rates

In [speculative decoding with EAGLE-3 and MTP](/en/articles/speculative-decoding-eagle-guide/), a draft token $x_k$ sampled from draft distribution $q$ is accepted against target distribution $p$ with probability $\alpha(x_k) = \min(1, p(x_k) / q(x_k))$. If an engine applies grammar masking **only** to target verification logits ($p_{\text{masked}}$) while leaving the draft head unconstrained ($q_{\text{raw}}$), even minor syntax drift—an extra newline, a reordered JSON key, or a Markdown code fence—drives $p_{\text{masked}}(x_k) = 0 \implies \alpha = 0$, immediately rejecting $x_k$ and discarding every subsequent drafted token in the chain.

### 4.2 Synchronized Draft Masking and O(1) `GrammarMatcher.rollback()`

To turn grammar constraints into a **multiplier** for speculative decoding rather than a drag, both the draft head and target verifier must share identical per-step bitmasks, backed by $O(1)$ PDA state rollback. Once masked, draft acceptance length $\tau$ on JSON payloads typically **exceeds** free-form text because schema syntax tokens become near-deterministic!

For linear $K$-step drafting (such as DeepSeek-V3 Multi-Token Prediction, MTP):

1. **Draft Loop ($k = 1 \dots K$)**: Call `fill_next_token_bitmask()` to produce and cache bitmask $M_k$, mask draft logits $q_k$ in-place, sample valid draft token $x_k$, and advance `matcher.accept_token(x_k)`.
2. **Parallel Target Verification**: Run one target forward pass for $K+1$ positions and apply cached bitmasks $M_1 \dots M_K$ (plus fresh $M_{K+1}$) in a single batched kernel. Because $p_{\text{masked}}$ and $q_{\text{masked}}$ share identical legal support $\mathcal{S}_k \subseteq V$, modified rejection sampling remains **mathematically lossless** over the constrained target distribution.
3. **Commit & $O(1)$ Rollback**: When verification accepts $m \in \{0, \dots, K\}$ draft tokens and emits a resampled/bonus token $y_{\text{bonus}}$, invoke **`matcher.rollback(K - m)`**. Thanks to XGrammar's persistent immutable stack trail, rewinding $K - m$ transitions—even across multiple nested object pushes and pops—takes $O(1)$ pointer truncation. Finally, call `matcher.accept_token(y_bonus)`.

> [!TIP]
> **Dynamic Draft Trees (EAGLE-2/3 Tree Attention) vs. Linear MTP**: Linear MTP maps cleanly to sequential `rollback(K - m)`. For EAGLE-2/3 draft trees spanning 30–64 candidate nodes per step, cloning a mutable parser per branch would overwhelm CPU caches. Because XGrammar stores PDA stacks as immutable parent-linked nodes, each tree branch forks its parent PDA state in $O(1)$ pointer copy and commits the winning leaf path with zero deep copying.

### 4.3 Jump-Forward Decoding (Compressed FSM) & KV Prefill Catch-Up

Roughly 30%–50% of strict JSON output is zero-entropy boilerplate such as `", "tool_call_id": "`. Rather than running $L$ memory-bandwidth-bound decode steps (`L × TPOT`), SGLang's **Compressed FSM / Jump-Forward Decoding** collapses singular (out-degree 1) edges into a direct $L$-token injection. Because injected tokens lack KV cache entries, the scheduler processes all $L$ tokens in one compute-bound **mini-prefill (extend batch)** on the next iteration—fetching model weights **once** instead of $L$ times (and reusing shared skeleton KVs via RadixAttention or [tiered prefix KV cache offloading](/en/articles/tiered-kv-cache-offloading-lmcache-mooncake-gds/)). Guard against **BPE boundary retokenization**: never concatenate raw forced characters onto the prior token and retokenize naively, which can merge across the boundary and invalidate existing KV prefixes.

---

## 5. Production Implementation: XGrammar API, Standalone Python PDA Engine, and Pitfalls

### 5.1 Verified `xgrammar` Production Integration Loop

```python
import json
import torch
import xgrammar as xgr
from transformers import AutoConfig, AutoTokenizer

# 1. One-time server startup: extract vocab byte metadata & build internal Char Trie
model_id = "meta-llama/Llama-3.1-8B-Instruct"
tokenizer = AutoTokenizer.from_pretrained(model_id)
config = AutoConfig.from_pretrained(model_id)
tokenizer_info = xgr.TokenizerInfo.from_huggingface(tokenizer, vocab_size=config.vocab_size)
compiler = xgr.GrammarCompiler(tokenizer_info, max_threads=8)

# 2. Request compile (sub-ms on cache hit); note rationale precedes verdict!
schema = {
    "type": "object",
    "properties": {
        "rationale": {"type": "string"},
        "verdict": {"type": "string", "enum": ["approve", "reject"]},
        "confidence": {"type": "number"},
    },
    "required": ["rationale", "verdict", "confidence"],
    "additionalProperties": False,
}
compiled_grammar = compiler.compile_json_schema(json.dumps(schema))

# 3. Allocate stateful PDA matcher & compact int32 bitmask ([B, 4008] for 128,256 vocab)
matcher = xgr.GrammarMatcher(compiled_grammar)
token_bitmask = xgr.allocate_token_bitmask(batch_size=1, vocab_size=tokenizer_info.vocab_size)


def decode_step(logits_gpu: torch.Tensor, seq_idx: int = 0) -> int:
    matcher.fill_next_token_bitmask(token_bitmask, seq_idx)
    bitmask_gpu = token_bitmask.to(logits_gpu.device, non_blocking=True)
    xgr.apply_token_bitmask_inplace(logits_gpu, bitmask_gpu)
    next_tid = int(torch.argmax(logits_gpu[seq_idx]).item())
    assert matcher.accept_token(next_tid)
    return next_tid


def on_spec_verify(m: xgr.GrammarMatcher, drafted: int, accepted: int, bonus: int) -> None:
    if drafted > accepted:
        m.rollback(drafted - accepted)
    assert m.accept_token(bonus)
```

### 5.2 Standalone Runnable Python Byte-Level PDA, Adaptive Cache, and Rollback Engine

The zero-dependency Python 3 reference implementation below implements the full mechanics end to end: a **Vocabulary Character Trie** (skipping special control tokens), a **recursive JSON CFG Pushdown Automaton** with `FOLLOW` lookahead pruning, XGrammar's **3-way Adaptive Token Mask Cache** (`allow_list`, `reject_list`, `dense_bitmask`), packed 32-bit bitmask generation, cross-terminal stack-popping tokens (`b'},"items":['`, `b'20]}'`), and $O(1)$ speculative `rollback(3)` verification:

```python
from __future__ import annotations
import json, math
from dataclasses import dataclass
from typing import Dict, List, Set, Tuple

Frame = Tuple[str, int]
Stack = Tuple[Frame, ...]
StateSet = Set[Stack]
FOLLOW_VAL = frozenset({",", "}", "]"})

class TrieNode:
    __slots__ = ("children", "token_ids")
    def __init__(self) -> None:
        self.children: Dict[int, TrieNode] = {}
        self.token_ids: List[int] = []

class VocabCharTrie:
    """Indexes raw UTF-8 bytes of all BPE tokens into a shared prefix trie."""
    def __init__(self, vocab: List[bytes]) -> None:
        self.vocab, self.vocab_size, self.root = vocab, len(vocab), TrieNode()
        for tid, raw in enumerate(vocab):
            if not raw:  # Skip special control tokens (e.g., EOS)
                continue
            node = self.root
            for b in raw:
                node = node.children.setdefault(b, TrieNode())
            node.token_ids.append(tid)

def _step_byte(stack: Stack, b: int) -> Tuple[StateSet, bool]:
    """Byte-level recursive JSON CFG PDA step; flags SENTINEL stack-pop boundary."""
    ch, work, seen, nxt, hit_sentinel = chr(b), [stack], set(), set(), False
    while work:
        st = work.pop()
        if not st or st in seen:
            continue
        seen.add(st)
        (rule, pos), rest = st[-1], st[:-1]
        if rule == "__SENTINEL__":
            hit_sentinel = True
            continue

        def finish_rule() -> None:
            nonlocal hit_sentinel
            if rest and rest[-1][0] == "__SENTINEL__":
                hit_sentinel = True
            else:
                nxt.add(rest)

        if rule == "VALUE" and pos == 0:
            work.extend(rest + ((sub, 0),) for sub in ("OBJ", "ARR", "STR", "BOOL", "INT"))
        elif rule == "OBJ":
            if pos == 0 and ch == "{": nxt.add(rest + (("OBJ", 1),))
            elif pos == 1 and ch == "}": finish_rule()
            elif pos == 1: work.append(rest + (("OBJ", 2), ("PAIR", 0)))
            elif pos == 2 and ch == ",": nxt.add(rest + (("OBJ", 2), ("PAIR", 0)))
            elif pos == 2 and ch == "}": finish_rule()
        elif rule == "PAIR":
            if pos == 0: work.append(rest + (("PAIR", 1), ("STR", 0)))
            elif pos == 1 and ch == ":": nxt.add(rest + (("VALUE", 0),))
        elif rule == "ARR":
            if pos == 0 and ch == "[": nxt.add(rest + (("ARR", 1),))
            elif pos == 1 and ch == "]": finish_rule()
            elif pos == 1: work.append(rest + (("ARR", 2), ("VALUE", 0)))
            elif pos == 2 and ch == ",": nxt.add(rest + (("ARR", 2), ("VALUE", 0)))
            elif pos == 2 and ch == "]": finish_rule()
        elif rule == "STR":
            if pos == 0 and ch == '"': nxt.add(rest + (("STR", 1),))
            elif pos == 1 and ch == '"': finish_rule()
            elif pos == 1 and 0x20 <= b <= 0x7E and ch not in ('"', "\\"):
                nxt.add(rest + (("STR", 1),))
        elif rule == "BOOL":
            if pos == 0 and ch in ("t", "f"):
                nxt.add(rest + (("BOOL", 1 if ch == "t" else 11),))
            elif pos in (1, 2, 3) and ch == "true"[pos]:
                finish_rule() if pos == 3 else nxt.add(rest + (("BOOL", pos + 1),))
            elif pos in (11, 12, 13, 14) and ch == "false"[pos - 10]:
                finish_rule() if pos == 14 else nxt.add(rest + (("BOOL", pos + 1),))
        elif rule == "INT":
            if "0" <= ch <= "9": nxt.add(rest + (("INT", 1),))
            elif pos == 1 and ch in FOLLOW_VAL:
                if rest and rest[-1][0] == "__SENTINEL__": hit_sentinel = True
                elif rest: work.append(rest)  # Replay delimiter on caller frame
    return nxt, hit_sentinel

def advance_byte(states: StateSet, b: int) -> Tuple[StateSet, bool]:
    out, any_s = set(), False
    for st in states:
        n, h = _step_byte(st, b)
        out.update(n); any_s |= h
    return out, any_s

def advance_token(states: StateSet, raw: bytes) -> StateSet:
    cur = states
    for b in raw:
        cur, _ = advance_byte(cur, b)
        if not cur: break
    return cur

@dataclass
class AdaptiveMaskEntry:
    encoding: str
    payload: List[int]
    ctx_dep_ids: List[int]
    bytes_used: int

class AdaptiveTokenMaskCache:
    """Splits >99% Context-Independent vs <1% Context-Dependent tokens via Trie DFS."""
    def __init__(self, trie: VocabCharTrie) -> None:
        self.trie, self.vocab_size = trie, trie.vocab_size
        self.num_words = (self.vocab_size + 31) // 32
        self.cache: Dict[Frame, AdaptiveMaskEntry] = {}

    def compile_frame(self, frame: Frame) -> AdaptiveMaskEntry:
        if frame in self.cache:
            return self.cache[frame]
        acc_ci, ctx_dep = [], []
        def dfs(node: TrieNode, states: StateSet, dep: bool) -> None:
            for tid in node.token_ids:
                if dep: ctx_dep.append(tid)
                elif states: acc_ci.append(tid)
            for b, child in node.children.items():
                if dep: dfs(child, set(), True)
                else:
                    nxt, hit = advance_byte(states, b)
                    if nxt or hit: dfs(child, nxt, hit)

        dfs(self.trie.root, {(("__SENTINEL__", 0), frame)}, False)
        thresh = self.vocab_size / 32.0
        if len(acc_ci) < thresh:
            entry = AdaptiveMaskEntry("allow_list", acc_ci, ctx_dep, 4 * (len(acc_ci) + len(ctx_dep)))
        elif self.vocab_size - len(acc_ci) < thresh:
            acc_set = set(acc_ci)
            rej = [t for t in range(self.vocab_size) if t not in acc_set]
            entry = AdaptiveMaskEntry("reject_list", rej, ctx_dep, 4 * (len(rej) + len(ctx_dep)))
        else:
            words = [0] * self.num_words
            for t in acc_ci: words[t >> 5] |= 1 << (t & 31)
            entry = AdaptiveMaskEntry("dense_bitmask", words, ctx_dep, 4 * (self.num_words + len(ctx_dep)))
        self.cache[frame] = entry
        return entry

class GrammarMatcher:
    def __init__(self, cache: AdaptiveTokenMaskCache, eos_id: int) -> None:
        self.cache, self.vocab = cache, cache.trie.vocab
        self.vocab_size, self.num_words, self.eos_id = cache.vocab_size, cache.num_words, eos_id
        self.states: StateSet = {(("OBJ", 0),)}
        self.history: List[StateSet] = [self.states]

    def fill_next_token_bitmask(self) -> Tuple[List[int], int]:
        bitmask, dyn_ids = [0] * self.num_words, set()
        for st in self.states:
            if not st:
                bitmask[self.eos_id >> 5] |= 1 << (self.eos_id & 31)
                continue
            e = self.cache.compile_frame(st[-1])
            if e.encoding == "allow_list":
                for t in e.payload: bitmask[t >> 5] |= 1 << (t & 31)
            elif e.encoding == "reject_list":
                tmp = [0xFFFFFFFF] * self.num_words
                for t in e.payload: tmp[t >> 5] &= ~(1 << (t & 31))
                for w in range(self.num_words): bitmask[w] |= tmp[w]
            else:
                for w in range(self.num_words): bitmask[w] |= e.payload[w]
            dyn_ids.update(e.ctx_dep_ids)
        for tid in dyn_ids:
            if advance_token(self.states, self.vocab[tid]):
                bitmask[tid >> 5] |= 1 << (tid & 31)
        if rem := self.vocab_size & 31:
            bitmask[-1] &= (1 << rem) - 1
        return bitmask, len(dyn_ids)

    def accept_token(self, tid: int) -> bool:
        if tid == self.eos_id and () in self.states:
            self.states = set(); self.history.append(self.states); return True
        nxt = advance_token(self.states, self.vocab[tid])
        if not nxt: return False
        self.states = nxt; self.history.append(self.states); return True

    def rollback(self, k: int) -> None:
        if k > 0:
            del self.history[-k:]
            self.states = self.history[-1]

def apply_bitmask_inplace(logits: List[float], bitmask: List[int]) -> None:
    for tid in range(len(logits)):
        if ((bitmask[tid >> 5] >> (tid & 31)) & 1) == 0:
            logits[tid] = -math.inf

if __name__ == "__main__":
    vocab = [
        b"", b"{", b"}", b"[", b"]", b":", b",", b'"',
        b'{"', b'tool":', b'"sql",', b'"meta":{"', b'ok":true',
        b'},"items":[', b'10', b'20]}', b'false', b'ok":false',
    ] + [f"w{i:04d}".encode("ascii") for i in range(1006)]  # |V| = 1024

    cache = AdaptiveTokenMaskCache(VocabCharTrie(vocab))
    matcher = GrammarMatcher(cache, eos_id=0)
    for fr in [("OBJ", 0), ("OBJ", 1), ("STR", 1), ("PAIR", 1), ("INT", 1)]:
        e = cache.compile_frame(fr)
        print(f"[Compile] {str(fr):<12} enc={e.encoding:<11} {e.bytes_used:>3}B  ctx_dep={len(e.ctx_dep_ids)}/1024")

    emitted = []
    for tid in [8, 9, 10, 11]:  # '{"', 'tool":', '"sql",', '"meta":{"'
        bm, _ = matcher.fill_next_token_bitmask()
        logits = [1.0] * len(vocab); apply_bitmask_inplace(logits, bm)
        assert not math.isinf(logits[tid]) and matcher.accept_token(tid)
        emitted.append(tid)

    # Speculative Draft K=3 rejected at draft pos 0 -> O(1) rollback(3)
    saved = matcher.states.copy()
    for d_tid in [17, 13, 14]:  # 'ok":false', '},"items":[', '10'
        bm, _ = matcher.fill_next_token_bitmask()
        assert ((bm[d_tid >> 5] >> (d_tid & 31)) & 1) == 1 and matcher.accept_token(d_tid)
    matcher.rollback(3)
    assert matcher.states == saved
    print("[SpecDecode] Rolled back 3 rejected draft tokens -> exact PDA stack restored.")

    for tid in [12, 13, 14, 6, 15]:  # 'ok":true', '},"items":[', '10', ',', '20]}'
        bm, dyn = matcher.fill_next_token_bitmask()
        logits = [0.5] * len(vocab); apply_bitmask_inplace(logits, bm)
        assert not math.isinf(logits[tid]) and matcher.accept_token(tid)
        emitted.append(tid)
        print(f"[Decode] {vocab[tid]!r:<14} dynamic_ctx_dep={dyn}/1024")

    bm_end, _ = matcher.fill_next_token_bitmask()
    assert ((bm_end[0] >> 0) & 1) == 1 and matcher.accept_token(0)
    out = b"".join(vocab[t] for t in emitted).decode("utf-8")
    print(f"[Success] {out} -> parsed={json.loads(out)}")
```

Verified execution output confirms adaptive `allow_list` / `reject_list` compression (`4–68 B` vs. `128 B` dense bitmask) and `< 0.8%` dynamic stack checks across multi-terminal BPE transitions:

```text
[Compile] ('OBJ', 0)   enc=allow_list    8B  ctx_dep=0/1024
[Compile] ('OBJ', 1)   enc=allow_list   16B  ctx_dep=2/1024
[Compile] ('STR', 1)   enc=reject_list  68B  ctx_dep=8/1024
[Compile] ('PAIR', 1)  enc=allow_list    4B  ctx_dep=0/1024
[Compile] ('INT', 1)   enc=allow_list   24B  ctx_dep=5/1024
[SpecDecode] Rolled back 3 rejected draft tokens -> exact PDA stack restored.
[Decode] b'ok":true'    dynamic_ctx_dep=8/1024
[Decode] b'},"items":[' dynamic_ctx_dep=2/1024
[Decode] b'10'          dynamic_ctx_dep=2/1024
[Decode] b','           dynamic_ctx_dep=5/1024
[Decode] b'20]}'        dynamic_ctx_dep=4/1024
[Success] {"tool":"sql","meta":{"ok":true},"items":[10,20]} -> parsed={'tool': 'sql', 'meta': {'ok': True}, 'items': [10, 20]}
```

### 5.3 Three Silent Production Pitfalls

1. **Reasoning Models (`[think]...[/think]`) Colliding with Token-0 JSON Schemas**: Slow-thinking models depend on [test-time compute and explicit reasoning chains](/en/articles/reasoning-test-time-compute-inference-future/). Enforcing a JSON Schema from token 0 sets the opening thought-tag logit to $-\infty$, severing chain-of-thought reasoning and causing task accuracy to drop 15%–40% even while syntax remains 100% valid.

> [!WARNING]
> **Always use Two-Phase `StructuralTag` / `--reasoning-parser` Transitions**: Leave decoding unconstrained throughout `[think]...[/think]`, and trigger the XGrammar JSON Schema PDA strictly after the closing `[/think]` delimiter is emitted.

```mermaid
stateDiagram-v2
    [*] --> Reasoning: "Emit opening tag [think]"
    Reasoning --> Reasoning: "Unconstrained CoT Generation"
    Reasoning --> Trigger: "Match closing tag [/think]"
    Trigger --> JsonPDA: "Activate XGrammar JSON PDA"
    JsonPDA --> JsonPDA: "Apply int32 Bitmask (under 40 us)"
    JsonPDA --> [*]: "Root Object Closes -> Unlock [EOS]"
```

2. **Schema Key Ordering & Autoregressive Probability Distortion**: Because causal Transformers generate strictly left-to-right, placing `"verdict": {"enum": ["approve", "reject"]}` before `"rationale": {"type": "string"}` forces logit renormalization onto a binary guess *before* any reasoning tokens are computed—turning `"rationale"` into post-hoc rationalization of an already-committed answer.

> [!TIP]
> **Schema Ordering Rule**: Always declare `"rationale"` / `"analysis"` before `"verdict"` / `"tool_args"` in both `properties` and `required`. This preserves causal reasoning fidelity while maximizing Jump-Forward determinism.

3. **Unbounded Whitespace Loops & `GrammarCompiler` Cold-Start Stalls**: Standard JSON allows unbounded `\s*` whitespace between tokens; under high temperature or long-context degradation, models can loop indefinitely on spaces and newlines until hitting `max_tokens` (yielding truncated JSON!). Disable arbitrary whitespace (`any_whitespace=False` or bounded spacing) in production, and pre-warm the `GrammarCompiler` LRU cache with hot schemas prior to readiness checks so complex multi-tool schemas never spike live TTFT.

---

## Frequently Asked Questions (FAQ)

### Q1: How should teams choose between `XGrammar` and `llguidance` in vLLM or SGLang?

The primary trade-off is **caching amortization vs. dynamic cold-start latency**. For high-concurrency JSON Schema serving and recurring enterprise agent tool schemas, **`XGrammar`** excels: its Adaptive Token Mask Cache and persistent compiled grammar cache keep per-step CPU overhead below `40 μs` with mature CPU-GPU overlap and speculative rollback support. Conversely, if every incoming request dynamically synthesizes an unrepeated custom EBNF or Lark grammar where upfront compilation latency directly harms TTFT, **`llguidance`**'s lazy regex-derivative lexer and Earley parser typically deliver lower cold-start variance.

### Q2: Why does enabling strict JSON constrained decoding sometimes lower downstream reasoning accuracy?

Accuracy drops almost never stem from a bitmasking bug; they arise from two distributional shifts: **suppressing reasoning tokens** (either masking out `[think]` on reasoning models or placing decision enums before rationale strings), and **tokenization boundary distortion** (for example, forbidding standard `": "` whitespace that dominated the model's post-training corpus, forcing low-probability BPE token splits). Ordering rationale before verdict, adopting two-phase `StructuralTag` transitions for thinking models, and aligning formatting with the model's training conventions eliminates this degradation.

### Q3: Does XGrammar become a CPU bottleneck when combined with `EAGLE-3` or `MTP` speculative decoding?

Not when bitmasks are cached and reused across draft and verification steps. In linear $K$-step MTP (`K = 4`), drafting computes $K$ bitmasks (`~140 μs` total per sequence) and reuses those exact masks directly during parallel target verification, requiring only one fresh mask for the bonus token—easily hidden beneath a `6–18 ms` target verification pass. For wide EAGLE-3 draft trees (60+ nodes at high batch concurrency), relying on XGrammar's immutable persistent stack avoids deep-copy stalls, though tree width should still be tuned against host CPU core budgets.

### Q4: Since constrained decoding guarantees 100% valid syntax, can application services remove JSON validation entirely?

**No.** Constrained decoding guarantees syntactic validity only when generation completes cleanly at `[EOS]`. Production services must still handle two failure modes: **`max_tokens` truncation** (stopping mid-string or mid-array yields a syntactically valid *prefix*, not a closed JSON document) and **cross-field semantic invariants** that CFGs cannot express (such as `end_time > start_time` or database foreign-key existence). Retain `finish_reason == "stop"` checks and lightweight domain validation while letting constrained decoding eliminate malformed-syntax retries completely.
