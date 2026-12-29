---
title: "LLM Data Engineering: MinHash LSH Dedup, Quality Filtering & Decontamination"
slug: llm-data-engineering-minhash-dedup-quality-filtering
date: 2026-12-29
tag: Data Engineering
tagClass: tag-emerald
category: Model Engineering
series: llm-post-training
seriesOrder: 12
description: "Build reproducible pre-training and post-training data pipelines: heuristic filters, MinHash LSH S-curve math, runnable Python LSH dedup with Union-Find, quality classifiers, and 13-gram decontamination."
updated: 2026-12-29
---

## 1. Why Data Engineering Caps Post-Training Quality

Whether running LoRA SFT ([Fine-Tuning Guide](/en/articles/fine-tuning-guide/)) or 4D distributed pre-training ([Distributed 4D Parallelism Guide](/en/articles/distributed-llm-training-4d-parallelism-zero-fsdp2-pp-cp/)), model ceilings are far more sensitive to **duplication rates, noise density, and eval leakage** than to optimizer micro-tweaks:
- **Near-duplicate memorization**: `30%+` boilerplate templates cause rapid overfitting, bouncing validation loss, and verbatim regurgitation.
- **Noise dilution**: SEO spam, broken HTML, and truncated snippets erode effective gradient signal.
- **Benchmark contamination**: leaking test items invalidates every downstream eval metric.

```mermaid
flowchart LR
    A["Raw Corpus (Web / Code / Synthetic)"] --> B["Heuristic Filters (Length / Lang / Symbol Ratios)"]
    B --> C["Exact Dedup (URL + SHA-256)"]
    C --> D["Fuzzy Dedup (MinHash + LSH + Union-Find)"]
    D --> E["Quality Scoring (FastText / PPL / Classifiers)"]
    E --> F["Decontamination (13-gram + Embedding Check)"]
    F --> G["Domain Mixing & Immutable Manifest Hash"]
```

## 2. Five-Stage Funnel: Microseconds Before GPUs

Never run expensive LLM scorers over raw billions of web pages. Cascade from cheapest to priciest:
1. **CPU heuristics (µs/doc)**: language ID, length bounds, punctuation/symbol ratios, repeated-line/n-gram caps, boilerplate stripping.
2. **Exact hash dedup**: `SHA-256` / `xxHash64` removes identical mirrors and forked files.
3. **MinHash LSH fuzzy dedup**: collapses pages that only differ in headers, timestamps, or footers.
4. **Lightweight quality classifiers**: `FastText` / linear scorers trained on curated positive seeds vs raw negative web samples to bucket and upsample clean text.
5. **PII redaction & license filtering**: regex/NER scrubbing of keys, emails, and disallowed source licenses.

## 3. MinHash LSH S-Curve Math

Representing documents as $k$-shingle sets $A, B$ (e.g., 5-word or 13-char shingles), **Jaccard similarity** is:

$$J(A, B) = \frac{|A \cap B|}{|A \cup B|}$$

Exact pairwise comparison across $N = 10^8$ documents requires $5 \times 10^{15}$ pairs. **MinHash** hashes each shingle across $m$ independent hash functions such that:

$$\Pr\left[\min_{a \in A} h_i(a) = \min_{b \in B} h_i(b)\right] = J(A, B)$$

Splitting $m = b \cdot r$ signatures into **$b$ bands** of **$r$ rows** flags any pair colliding on at least one band. The hit probability follows a sharp **S-curve**:

$$P_{\text{hit}}(s) = 1 - (1 - s^r)^b, \qquad t \approx \left(\frac{1}{b}\right)^{1/r}$$

With $m = 128$, choosing **$b = 16, r = 8$** puts the threshold at $t \approx 0.707$: pairs at $s = 0.8$ collide with **`94.7%`** probability while pairs at $s = 0.5$ drop to **`6.1%`**, slashing downstream exact comparisons.

## 4. Runnable Python: MinHash + LSH + Union-Find Dedup

(Scale billion-doc corpora with Spark, Ray, or Rust `datatrove`; this dependency-free script demonstrates the exact logic including false-positive verification.)

```python
import hashlib
import random
import re
from collections import defaultdict

PRIME = (1 << 61) - 1

def word_shingles(text: str, k: int = 3) -> set[bytes]:
    tokens = re.findall(r"[a-z0-9\u4e00-\u9fff]+", text.lower())
    if len(tokens) < k:
        return {" ".join(tokens).encode("utf-8")}
    return {" ".join(tokens[i : i + k]).encode("utf-8") for i in range(len(tokens) - k + 1)}

def minhash_signature(shingles: set[bytes], seeds: list[tuple[int, int]]) -> list[int]:
    hashes = [int.from_bytes(hashlib.blake2b(s, digest_size=8).digest(), "big") for s in shingles]
    return [min((a * h + b) % PRIME for h in hashes) for a, b in seeds]

def dedup_minhash_lsh(docs: list[str], bands: int = 8, rows: int = 4, jaccard_thresh: float = 0.7) -> list[int]:
    """Return representative document indices kept after LSH bucketing and exact Jaccard verification."""
    rng = random.Random(42)
    seeds = [(rng.randrange(1, PRIME - 1), rng.randrange(0, PRIME - 1)) for _ in range(bands * rows)]
    shingle_sets = [word_shingles(d) for d in docs]
    sigs = [minhash_signature(ss, seeds) for ss in shingle_sets]

    buckets: dict[tuple[int, tuple[int, ...]], list[int]] = defaultdict(list)
    for idx, sig in enumerate(sigs):
        for band_idx in range(bands):
            start = band_idx * rows
            buckets[(band_idx, tuple(sig[start : start + rows]))].append(idx)

    parent = list(range(len(docs)))
    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    checked: set[tuple[int, int]] = set()
    for members in buckets.values():
        if len(members) < 2:
            continue
        for i in range(len(members)):
            for j in range(i + 1, len(members)):
                u, v = sorted((members[i], members[j]))
                if (u, v) in checked:
                    continue
                checked.add((u, v))
                inter = len(shingle_sets[u] & shingle_sets[v])
                union = len(shingle_sets[u] | shingle_sets[v])
                if union > 0 and (inter / union) >= jaccard_thresh:
                    ru, rv = find(u), find(v)
                    if ru != rv:
                        parent[rv] = ru

    return sorted({find(i) for i in range(len(docs))})

if __name__ == "__main__":
    sample = [
        "distributed llm training with fsdp2 zero3 and context parallelism on h100 clusters",
        "distributed llm training with fsdp2 zero3 and context parallelism on h100 gpu clusters",
        "kubernetes dra resourceclaim scheduling with gpu topology aware gang placement",
    ]
    print("kept indices:", dedup_minhash_lsh(sample, bands=8, rows=4, jaccard_thresh=0.65))
```

## 5. Decontamination & Immutable Provenance

Before locking a training release:
- **13-gram inverted index**: match normalized 13-grams against internal holdouts and public suites (using shorter `8-gram` / edit-distance checks for brief math or multiple-choice items).
- **AST-normalized code hashing**: strip comments and whitespace before hashing code tasks.
- **Embedding neighbor audit**: catch paraphrased synthetic leaks that evade exact n-gram rules.
- **Immutable dataset manifest**: pin `manifest_sha256`, domain mix ratios, filter commit SHA, and dedup thresholds so regressions or takedowns stay traceable. Pair curated data with verifiable RL pipelines in [RLVR, Verifiable Rewards & Sandbox Verifiers](/en/articles/rlvr-verifiable-rewards-sandbox-verifier-prm/) and post-training compression in [LLM Quantization Hands-On Guide](/en/articles/quantization-hands-on-guide/).

---

## Frequently Asked Questions (FAQ)

### Q1: Why run exact Jaccard verification after MinHash LSH collisions?
LSH is probabilistic and emits false positives near the threshold. Exact checks only run on colliding candidate pairs, keeping compute tiny while avoiding accidental deletion of unique high-value documents.

### Q2: What Jaccard threshold works best for fuzzy web deduplication?
General web corpora typically sit at **`0.7–0.8`**. Lower values (`0.4`) merge distinct API reference pages or legal clauses; higher values (`0.95`) miss boilerplate clones with tweaked dates or authors. Manually inspect samples across buckets before scaling.

### Q3: What is the biggest risk when mixing large volumes of synthetic data?
Two risks dominate: **model collapse** (eroding tail diversity across generations) and **template duplication**. Anchor synthetic mixes with high-quality human/code data, run full fuzzy dedup, and filter with deterministic verifiers.

### Q4: Does 13-gram decontamination catch short benchmark prompts?
No—prompts shorter than 13 tokens bypass exact 13-gram indexing. Use length-aware rules: `13-gram` overlap for long items, normalized exact/edit-distance matching for short items, plus embedding nearest-neighbor audits.
