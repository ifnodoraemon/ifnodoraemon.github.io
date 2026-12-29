---
title: "大模型洗数据实战：MinHash LSH 去重、质量打分与防题库泄漏"
slug: llm-data-engineering-minhash-dedup-quality-filtering
date: 2026-12-29
tag: 数据工程
tagClass: tag-emerald
category: 模型工程
series: llm-post-training
seriesOrder: 12
description: "调两周学习率涨不了 0.5 分，花一下午洗掉 30% 重复模板页，复读机毛病当场消失。拆解五级省钱漏斗、MinHash LSH 数学直觉、可运行 Python 去重脚本和 13-gram 防泄漏。"
updated: 2026-12-29
---

## 调两周超参不如花一下午洗数据

训过大模型的同学多半有这个体会：盯着学习率、优化器参数调了俩礼拜，评测分纹丝不动；回过头一查语料，发现里面混着 **30% 改了日期、换了页脚的重复采集页**。花一下午把这批水货洗掉，验证集 Loss 稳稳往下走，复读机毛病当场少了一大半。

不管是做 [微调与 LoRA](/articles/fine-tuning-guide/)，还是跑 [4D 分布式预训练](/articles/distributed-llm-training-4d-parallelism-zero-fsdp2-pp-cp/)，数据脏了后面全白搭。最常见的三种翻车：
- **重复太多**：模型背模板，不泛化，说话老复读；
- **垃圾页太多**：导航栏、乱码、截断代码把好梯度稀释没了；
- **题库混进来了**：评测题（或改写版）漏进训练集，离线跑分看着吓人，上线一用就露馅。

```mermaid
flowchart LR
    A["原始语料 (网页 / 代码 / 合成)"] --> B["规则快筛 (长度 / 语言 / 标点比例)"]
    B --> C["精确去重 (URL + SHA-256)"]
    C --> D["模糊去重 (MinHash + LSH + 并查集)"]
    D --> E["质量打分 (FastText / 轻量分类器)"]
    E --> F["题库去污染 (13-gram + 向量复查)"]
    F --> G["配比混合并锁定数据清单哈希"]
```

---

## 一、五级漏斗：先把几微秒能干完的活干掉

千万别上来就把几亿篇原始网页全喂给大模型打分，显卡费能把人看哭。按从便宜到贵排五道筛子：

1. **CPU 土法规则（微秒/篇）**：语言识别、长度上下限、标点和乱码占比、重复行太多直接丢、顺手扒掉 cookie 弹窗和菜单栏。
2. **精确哈希去重**：算 `SHA-256`（或 `xxHash64`），一秒钟扫掉完全一样的镜像页和克隆仓库。
3. **MinHash LSH 模糊去重**：把删了两句话、换了个时间戳的“换皮重复页”抓出来。
4. **小分类器挑好文章**：拿一小撮高质量好文当正样本、随机网页当负样本，训个极快的 `FastText` 分类器给全量打分，差的全砍掉、好的适当多采点。
5. **擦掉隐私和侵权代码**：正则 + 轻量 NER 洗掉密钥、手机号、邮箱，顺便核对代码仓库开源协议。

---

## 二、MinHash LSH 人话直觉：怎么不用两两比对抓出相似页？

把每篇文章切成连续词块（shingles），两篇文章有多像，看 **Jaccard 相似度**：

$$J(A, B) = \frac{|A \cap B|}{|A \cup B|}$$

真要拿 `1 亿` 篇文章两两硬比，要比 $5 \times 10^{15}$ 次，地老天荒都跑不完。

**MinHash** 想了个贼聪明的偷懒法：准备 $m$ 个不同的哈希函数，对每篇文章每个词块算哈希、只留最小值，凑出一张固定长度的“浓缩指纹”。神奇的地方在于：**俩文章指纹某一位撞上的概率，正好等于它们的 Jaccard 相似度**。

接着玩 **LSH 分桶**：把比如 `128` 位指纹切成 **`b = 16` 条、每条 `r = 8` 位**。规定“只要有任意一条完全相同，它俩就扔进同一个候选桶复查”。撞桶概率长成一条很陡的 S 曲线：

$$P_{\text{hit}}(s) = 1 - (1 - s^r)^b, \qquad t \approx \left(\frac{1}{b}\right)^{1/r}$$

代入 $b = 16, r = 8$（分界线大约在 $0.707$）：
- 相似度 `0.8` 的抄袭换皮页：撞桶抓到的概率高达 **`94.7%`**；
- 相似度只有 `0.5` 的正常文章：误撞概率只有 **`6.1%`**（剩下 `93.9%` 直接放过，压根不用再算精确交并集）。

---

## 三、能直接跑的 Python 代码（MinHash + LSH + 并查集）

真到十亿级语料，直接上 Spark / Ray / Rust `datatrove`；下面这段纯标准库代码让你一眼看穿“切词 → 指纹 → 分桶 → 精确复核 → 并查集合并”的每一步：

```python
import hashlib
import random
import re
from collections import defaultdict

PRIME = (1 << 61) - 1  # 大质数

def word_shingles(text: str, k: int = 3) -> set[bytes]:
    tokens = re.findall(r"[a-z0-9\u4e00-\u9fff]+", text.lower())
    if len(tokens) < k:
        return {" ".join(tokens).encode("utf-8")}
    return {" ".join(tokens[i : i + k]).encode("utf-8") for i in range(len(tokens) - k + 1)}

def minhash_signature(shingles: set[bytes], seeds: list[tuple[int, int]]) -> list[int]:
    hashes = [int.from_bytes(hashlib.blake2b(s, digest_size=8).digest(), "big") for s in shingles]
    return [min((a * h + b) % PRIME for h in hashes) for a, b in seeds]

def dedup_minhash_lsh(docs: list[str], bands: int = 8, rows: int = 4, jaccard_thresh: float = 0.7) -> list[int]:
    """返回保留下来的代表文档下标（撞桶后精确复核，防误删好文章）。"""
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

## 四、防题库泄漏 & 数据留底

入库训练前别漏掉最后两步：
- **13-gram 倒排查重**：把所有评测题切成 13 个词的滑窗，训练文只要撞上任何一段就剔掉（不到 13 个词的短题改用规范化全句/编辑距离比对）；代码题顺便剥掉注释和空白再算哈希，防“只改了个缩进的漏题”；如果是合成改写数据，再加一道向量近邻抽查。
- **锁定数据清单哈希**：每次训练存死 `manifest_sha256`、各域配比权重、脚本 Commit SHA 和去重阈值。万一哪天模型变蠢或者遇到版权下架要求，马上能顺藤摸瓜定位到那批脏数据。洗干净的数据后续正好喂进 [RLVR 可验证奖励与沙箱验证器](/articles/rlvr-verifiable-rewards-sandbox-verifier-prm/) 做强化后训练，再接上 [大模型量化实战](/articles/quantization-hands-on-guide/) 压小上线。

---

## 常见问题 (FAQ)

### Q1: 既然 LSH 都分完桶了，干嘛还要再算一遍精确 Jaccard？
LSH 是概率近似，阈值附近难免有“看着撞了桶、其实没那么像”的误撞。精确复核只在撞到一起的那一小撮候选对上算，花不了多少 CPU，却能防止误删一堆宝贵好文档。

### Q2: 网页模糊去重，Jaccard 阈值定多少最合适？
一般通用网页落在 **`0.7 ~ 0.8`**。设太低（`0.4`）会把同一套 API 文档的不同接口页错合掉；设太高（`0.95`）又抓不住换了个日期的模板页。上线前抽 50 对合并样本人工瞄一眼最踏实。

### Q3: 大量混入大模型合成数据时，最容易踩什么坑？
两个坑：一是**近亲繁殖越训越呆**（词汇和句式慢慢缩水），得留足比例的优质人类文本和可验证代码撑住多样性；二是合成数据一样满是重复模板，照样得过一遍去重和验证器。

### Q4: 13-gram 去污染抓得住短选择题吗？
抓不住——题目总共就 8 个词，哪来的 13-gram。长题走 `13-gram`，短题切全句精确/编辑距离匹配，再抽查一点向量近邻，两头堵死才放心。
