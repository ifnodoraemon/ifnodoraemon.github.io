---
title: "大模型数据工程：MinHash LSH 去重、质量过滤与基准防污染实战"
slug: llm-data-engineering-minhash-dedup-quality-filtering
date: 2026-12-29
tag: 数据工程
tagClass: tag-emerald
category: 模型工程
series: llm-post-training
seriesOrder: 12
description: "系统拆解预训练与后训练数据漏斗：启发式清洗、MinHash LSH S 曲线数学与可运行 Python 分桶去重实现、模型质量分类打分、n-gram 基准去污染与数据谱系配比。"
updated: 2026-12-29
---

## 一、Garbage In, Garbage Out：为什么数据工程决定后训练天花板？

无论使用 [微调实战指南](/articles/fine-tuning-guide/) 的 SFT/LoRA，还是大规模 [分布式 4D 并行预训练](/articles/distributed-llm-training-4d-parallelism-zero-fsdp2-pp-cp/)，模型性能的隐形上限往往不取决于优化器超参，而取决于**重复样本率、噪声密度与评测泄漏**：
- **重复样本灾难**：Web 抓取与合成数据中若存在 `30%+` 近重复模板文本，模型会在少数高重复片段上迅速记忆过拟合，验证集 Loss 反弹、生成复读机率飙升；
- **低质污染**：SEO 垃圾页、乱码、导航栏碎片与截断代码会直接稀释有效梯度信号；
- **基准泄漏（Contamination）**：一旦评测题（或其改写变体）混入训练集，离线分数再漂亮也毫无生产参考价值。

```mermaid
flowchart LR
    A["原始语料 (Web / Repo / Synthetic)"] --> B["启发式规则过滤 (长度 / 语言 / 符号比)"]
    B --> C["精确去重 (URL + SHA-256 文档哈希)"]
    C --> D["模糊去重 (MinHash + LSH 分桶 + 并查集)"]
    D --> E["质量打分与分类 (FastText / 困惑度 / LLM 打分)"]
    E --> F["基准去污染 (13-gram 精确匹配 + 子串校验)"]
    F --> G["配比混合与数据谱系版本化 (Manifest + Hash)"]
```

## 二、分层过滤漏斗：先花微秒规则，再花 GPU 打分

切忌一开始就把原始亿级文档全量送入 LLM 打分！按计算单价递增设计五级漏斗：
1. **CPU 规则层（微秒/篇）**：语言识别、最小/最大字符数、标点与数字比例、重复行/重复 n-gram 占比（典型 FineWeb / Dolma 启发式规则）、去除模板页脚与 cookie 横幅。
2. **精确哈希去重**：对规范化文本计算 `SHA-256`（或 `xxHash64`），毫秒级消除完全一致镜像页与多份仓库 Fork。
3. **MinHash LSH 模糊去重**：捕获删改了标题、时间戳或页脚的近重复文档。
4. **轻量分类器质量筛选**：用小型 `FastText` / 线性回归分类器（配合极小比例高质量种子集与负样本训练）给全量语料打质量分，结合分位阈值截断或按质量分层上采样。
5. **合规脱敏与 PII 擦除**：正则 + 轻量 NER 移除密钥、邮箱、手机号与受限许可代码片段（如严格核查仓库开源许可证）。

## 三、MinHash 与 LSH 分桶 S 曲线数学

两篇文档经 $k$-shingling（通常取词级 5-gram 或字符级 13-gram）转换为集合 $A, B$ 后，**Jaccard 相似度**定义为：

$$J(A, B) = \frac{|A \cap B|}{|A \cup B|}$$

直接两两比较 $N = 10^8$ 篇文档需要 $5 \times 10^{15}$ 次集合运算——完全不可行。**MinHash** 利用独立哈希函数族 $h_1, \dots, h_m$ 构造签名向量，满足无偏估计性质：

$$\Pr\left[\min_{a \in A} h_i(a) = \min_{b \in B} h_i(b)\right] = J(A, B)$$

接着把长度为 $m = b \cdot r$ 的签名切分成 **$b$ 个桶段（Bands）**，每段含 **$r$ 行（Rows）**。只要任意一个 Band 完全碰撞，两篇文档就成为候选重复对。碰撞概率呈陡峭的 **S 曲线**：

$$P_{\text{hit}}(s) = 1 - (1 - s^r)^b$$

转折阈值近似落在：

$$t \approx \left(\frac{1}{b}\right)^{1/r}$$

例如常用配置 $m = 128$：取 **$b = 16, r = 8$** 时，$t \approx (1/16)^{1/8} \approx 0.707$；在 $s = 0.8$ 时命中概率高达 **`94.7%`**，而在 $s = 0.5$ 时命中率压低至 **`6.1%`**，极大压缩了后续精确 Jaccard 复核的计算量！

## 四、可运行 Python 实现：MinHash + LSH 分桶与并查集去重

下面这段纯标准库 Python 实现展示完整的 **Shingle → MinHash 签名 → LSH 分桶 → 精确 Jaccard 复核 → 并查集聚类保留代表文档** 流水线（十亿级生产语料可无缝迁至 Spark / Ray / Rust `datatrove` 执行）：

```python
import hashlib
import re
from collections import defaultdict

PRIME = (1 << 61) - 1  # Mersenne prime

def word_shingles(text: str, k: int = 3) -> set[bytes]:
    tokens = re.findall(r"[a-z0-9\u4e00-\u9fff]+", text.lower())
    if len(tokens) < k:
        return {" ".join(tokens).encode("utf-8")}
    return {" ".join(tokens[i : i + k]).encode("utf-8") for i in range(len(tokens) - k + 1)}

def minhash_signature(shingles: set[bytes], seeds: list[tuple[int, int]]) -> list[int]:
    hashes = [int.from_bytes(hashlib.blake2b(s, digest_size=8).digest(), "big") for s in shingles]
    sig = []
    for a, b in seeds:
        sig.append(min((a * h + b) % PRIME for h in hashes))
    return sig

def dedup_minhash_lsh(docs: list[str], bands: int = 8, rows: int = 4, jaccard_thresh: float = 0.7) -> list[int]:
    """返回应保留的文档下标列表（精确复核消除 LSH 假阳性）。"""
    import random
    rng = random.Random(42)
    seeds = [(rng.randrange(1, PRIME - 1), rng.randrange(0, PRIME - 1)) for _ in range(bands * rows)]
    shingle_sets = [word_shingles(d) for d in docs]
    sigs = [minhash_signature(ss, seeds) for ss in shingle_sets]

    # LSH 分桶收集候选对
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

    # 每个等价簇仅保留代表元
    return sorted({find(i) for i in range(len(docs))})

if __name__ == "__main__":
    sample = [
        "distributed llm training with fsdp2 zero3 and context parallelism on h100 clusters",
        "distributed llm training with fsdp2 zero3 and context parallelism on h100 gpu clusters",
        "kubernetes dra resourceclaim scheduling with gpu topology aware gang placement",
    ]
    print("kept indices:", dedup_minhash_lsh(sample, bands=8, rows=4, jaccard_thresh=0.65))
```

## 五、基准去污染（Decontamination）：守住评测公信力

在最终落盘前，必须与内部留存测试集及公开基准集（如 MMLU、GSM8K、SWE-bench 等）执行严格去污染：
- **13-gram 精确倒排索引**：把每道评测题切分为规范化词级 `13-gram`；若某篇训练文档命中任意 `13-gram`（或短题采用 `8-gram` + 子串重合率 `>= 80%`），标记并整段剔除或隔离审计。
- **代码基准按文件/函数 AST 去污染**：不仅检查字符串，还要剥离注释与变量空白后比对哈希，防范“仅改了缩进的泄露代码”。
- **严禁把 Synthetic 合成扩写绕过检测**：若合成数据基于评测题改写，字符串 `13-gram` 可能漏检，需额外叠加**向量近邻相似度召回复核**。

## 六、数据配比（Mixing）与谱系可追溯

高质量训练依赖**数据清单不可变版本化（Dataset Manifest）**：每次训练运行必须锁定 `manifest_sha256`、各子域采样权重（如通用 Web / 代码 / 数学推理 / 多语种 / 工具轨迹）、过滤脚本 Commit Hash 与去重阈值。若上线后出现某域能力骤降或合规撤稿请求，只有完整谱系才能定位污染批次并快速重训或退回，相关后训练阶段衔接参见 [RLVR 可验证奖励与沙箱验证器工程](/articles/rlvr-verifiable-rewards-sandbox-verifier-prm/) 与 [大模型量化实战指南](/articles/quantization-hands-on-guide/)。

---

## 常见问题 (FAQ)

### Q1: 为什么 MinHash LSH 去重后还要再做一次精确 Jaccard 复核？
LSH 分桶是概率近似算法，在阈值附近同时存在**假阳性（碰撞但实际相似度偏低）**与**假阴性**。精确复核只针对碰撞桶内的极少数候选对运行，算力开销极小却能避免误删大量独特高质量文档。

### Q2: 模糊去重的 Jaccard 阈值通常设多少合适？
常见通用网页语料阈值落在 **`0.7 ~ 0.8`** 之间。设太低（如 `0.4`）会误删同一API文档库里的不同接口页面或标准法律条款；设太高（如 `0.95`）又会放过大量改了日期/作者栏的镜像模板页。建议抽样人工复核每个阈值区间的合并样例。

### Q3: 合成数据（Synthetic Data）大量混入训练集时，最容易踩什么坑？
两个核心隐患：一是**模式坍缩（Model Collapse）**导致语言多样性逐代退化，必须保留高比例经过严格清洗的人类高质量与代码/可验证数据作为锚点；二是**近重复模板爆炸**，合成数据同样必须经过精确 + MinHash 去重与独立验证器过滤。

### Q4: 13-gram 去污染对短题（如一句简短选择题或数学公式题）有效吗？
单纯 `13-gram` 会漏掉总长度不足 13 个词的短题。工程上应对短题采用**分层策略**：长度 `>= 13` 词走 `13-gram` 倒排索引，长度 `< 13` 词改用规范化全句精确/编辑距离匹配，并辅以语义 Embedding Top-K 人工抽检。
