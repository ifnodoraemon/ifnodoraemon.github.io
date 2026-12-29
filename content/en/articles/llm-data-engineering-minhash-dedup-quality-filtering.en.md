---
title: "LLM Data Engineering: MinHash LSH Dedup, Quality Filters & Stopping Eval Leaks"
slug: llm-data-engineering-minhash-dedup-quality-filtering
date: 2026-12-29
tag: Data Engineering
tagClass: tag-emerald
category: Model Engineering
series: llm-post-training
seriesOrder: 12
description: "Tuning learning rates for two weeks barely moved 0.5 points; scrubbing 30% template duplicates fixed repetition overnight. Plain walkthrough of 5-stage filtering, MinHash LSH math, Python code, and decontamination."
updated: 2026-12-29
---

## One Afternoon Cleaning Data Beats Two Weeks of Hyperparam Tweaks

Anyone who has trained a model knows this feeling: two weeks nudging learning rates barely budges evals by 0.5 points, then you notice **30% of your scrape is the same template with new dates**. Scrub it in an afternoon and validation loss drops while repetition vanishes.

Whether you run LoRA ([Fine-Tuning Guide](/en/articles/fine-tuning-guide/)) or 4D pre-training ([Distributed 4D Parallelism](/en/articles/distributed-llm-training-4d-parallelism-zero-fsdp2-pp-cp/)), three data bugs kill runs fastest: duplicate templates, junk SEO scrapes, and benchmark leaks.

```mermaid
flowchart LR
    A["Raw Corpus (Web / Code / Synthetic)"] --> B["Fast Rules (Length / Lang / Symbols)"]
    B --> C["Exact Dedup (URL + SHA-256)"]
    C --> D["Fuzzy Dedup (MinHash + LSH + Union-Find)"]
    D --> E["Quality Scorer (FastText / Linear)"]
    E --> F["Decontamination (13-gram + Embeddings)"]
    F --> G["Mix & Pin Immutable Manifest Hash"]
```

---

## 1. Five Cheap-to-Expensive Filters

Never send billions of raw web pages straight to an LLM scorer:
1. **CPU rules (µs/doc)**: language ID, length limits, symbol/digit ratios, repeated-line caps, strip cookie banners.
2. **Exact hash dedup**: `SHA-256` / `xxHash64` nukes identical mirrors and forks instantly.
3. **MinHash LSH fuzzy dedup**: catches clones with swapped headers, timestamps, or footers.
4. **Tiny quality classifier**: train `FastText` on clean seed docs vs random web pages and keep top buckets.
5. **PII & license scrub**: strip secrets/emails and check repo licenses before training.

---

## 2. MinHash LSH Intuition (Without Doing 5×10¹⁵ Pairs)

Slice each document into word shingles and measure **Jaccard similarity**:

$$J(A, B) = \frac{|A \cap B|}{|A \cup B|}$$

Comparing `100M` docs pairwise needs $5\times 10^{15}$ checks. **MinHash** hashes every shingle with $m$ functions and keeps only each minimum hash—creating a short signature where two docs match in any slot with probability equal to $J(A, B)$.

Then **LSH banding** slices `128` signature entries into **`b = 16` bands × `r = 8` rows**. Any pair sharing one identical band enters the candidate bucket:

$$P_{\text{hit}}(s) = 1 - (1 - s^r)^b, \qquad t \approx \left(\frac{1}{b}\right)^{1/r}$$

With $b = 16, r = 8$ ($t \approx 0.707$):
- `80%` near-clones collide **`94.7%`** of the time;
- `50%` overlap docs collide only **`6.1%`** of the time—skipping **`93.9%`** of wasted exact checks.

---

## 3. Runnable Python: MinHash + LSH + Union-Find

(Use Spark, Ray, or Rust `datatrove` for billion-doc corpora; this stdlib script shows every step clearly.)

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
    """Return representative indices kept after LSH bucketing and exact Jaccard verification."""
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

---

## 4. Decontamination & Immutable Manifests

- **13-gram inverted index**: drop training docs sharing any normalized 13-gram with eval sets (use exact/edit-distance rules for prompts shorter than 13 words, and strip comments/whitespace on code tasks).
- **Embedding neighbor audit**: catches paraphrased synthetic leaks.
- **Pin `manifest_sha256`**: record domain mix weights, filter commit SHA, and thresholds so takedowns and regressions stay traceable. Feed clean data straight into [RLVR & Sandbox Verifiers](/en/articles/rlvr-verifiable-rewards-sandbox-verifier-prm/) and compress finished models with our [LLM Quantization Hands-On Guide](/en/articles/quantization-hands-on-guide/).

---

## Frequently Asked Questions (FAQ)

### Q1: Why run exact Jaccard checks after LSH bucketing?
LSH is probabilistic and throws false positives near the threshold. Checking only colliding pairs is tiny CPU work and stops you from deleting unique, useful docs.

### Q2: What Jaccard threshold fits web dedup best?
Start around **`0.7–0.8`**. Lower (`0.4`) collapses distinct API reference pages; higher (`0.95`) lets date-swapped clones slip through. Eyeball 50 merged pairs before scaling.

### Q3: What goes wrong when training heavily on synthetic data?
Two traps: **diversity collapse** across generations (keep human/code anchor data) and **repeated templates** (still run full dedup and verifiers).

### Q4: Do 13-gram checks catch short multiple-choice questions?
No—an 8-word question has zero 13-grams. Pair `13-gram` matching on long items with normalized exact/edit-distance matching on short ones, plus embedding spot checks.
