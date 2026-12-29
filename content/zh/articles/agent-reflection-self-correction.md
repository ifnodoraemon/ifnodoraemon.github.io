---
title: "让 Agent 自己改错：别再空喊“请反思”，上外部检查和剪枝搜索"
slug: agent-reflection-self-correction
date: 2026-07-16
tag: 自省演进
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 4
description: "只让大模型空想“检查一下有没有错”，往往会把对的答案吓改错。聊聊真正管用的做法：先跑编译单测给真报错，再让隔离的 Critic 挑刺，卡住时用带 Token 熔断的剪枝 MCTS 换路试。"
updated: 2026-12-29
---

## 为什么一句“请检查你的回答”，常把对的改错？

早期的 Agent 模板很爱往末尾贴一句：“*请仔细检查一遍刚才的答案，找出错误并改进。*”

听着挺像回事，但你只要在业务里没接编译器、没跑单测、没查库，光让模型干坐着自省，结果经常适得其反——本来写对的代码，被它自己“反思”两轮反而改挂了。

道理很简单：**这就好比让刚交卷的学生，在没有参考书、也没有老师批改痕迹的情况下干瞪眼问“我哪儿做错了”。**

1. **盲区是同一套**：同一个模型权重看自己刚写出来的东西，怎么看都顺眼，很难揪出自己本来就不会的逻辑坑。
2. **容易迎合你瞎编问题**：你既然吩咐它“找出错来”，它为了交差，经常硬挑一个本来没问题的点给推翻掉。
3. **白烧三五倍钱**：转来转去 Token 账单翻了好几倍，质量却没往上走。

真正管用的自我修正，必须把“瞎反思”换成三件实在事：**先拿外部真报错 → 再找没被带偏的 Critic 审查 → 线性死磕不动时用带预算上限的树搜索换条路。**

```mermaid
flowchart TD
    A["Actor 写出候选补丁或动作"] --> B{"先跑便宜又客观的检查"}
    B -->|"语法解析 / 单测 / 报错栈 / SQL EXPLAIN"| C["真实报错日志"]
    C --> D["隔离 Critic (只看原需求 + Diff + 真报错)"]
    D --> E{"过关了吗?"}
    E -->|"过了"| F["提交结果"]
    E -->|"没过且预算够"| G["给分支打分, 砍掉死胡同"]
    G --> A
    E -->|"触及 Token 或深度上限"| H["交回目前最好的一版或喊人"]
```

---

## 一、怎么搭一个真能挑出刺的 Critic？

想让审查环节不跟写作环节一起犯傻，守住两条规矩就够了：

- **别给它看“辩护词”**：喂给 Critic 的东西只有三样——**原始需求、最终改动 Diff、以及客观工具跑出来的报错**。把 Actor 刚才那段“我觉得这里挺合理的”思考过程删掉，免得把 Critic 也带沟里。
- **条件允许就换另一家模型审**：比如让 `Claude Sonnet 5.6` 写代码，换不同家训练出来的 `GPT-6.2 Sol` 或 `Gemini Helium` 来挑边界漏洞，俩模型同时犯同一个盲区错的概率会低不少。

而且千万记住**先便宜、后昂贵**的三道漏斗：
1. **几毫秒静态检查**：`ast.parse`、JSON Schema、`tsc --noEmit`、SQL `EXPLAIN`。
2. **几百毫秒到几秒的沙箱实测**：跑单测、类型检查，把报错核心片段摘出来喂回去。
3. **RAG 场景核对原文**：用重排模型（Reranker）逐句核验回答里的事实能不能在引用片段里找到依据，没出处的直接打回。

> 语法错误和缺字段这种事，几毫秒脚本就拦下来了，别花几分钱请旗舰模型替你当 `flake8`。

---

## 二、为什么只看最终对错（ORM）不如逐步打分（PRM）？

假设一个 8 步修 Bug 任务，模型在第 2 步就选错了数据结构，一路折腾到第 8 步才测试报红。

- **只看终点分（ORM）**：最后只告诉你一个冷冰冰的 `0` 分，根本分不清是第 2 步歪了，还是前 7 步全对、第 8 步手抖漏了个分号。
- **每一步都打分（PRM）**：每走一步就估计一下“照这个状态继续走，最后做对的把握有多大” $V(s_t)$。整条路径的得分往往取最弱一环：

$$S_{\text{traj}}(s_{1:T}) = \min_{1 \le t \le T} V(s_t) \quad \text{或} \quad S_{\text{traj}} = \prod_{t=1}^{T} V(s_t)^{1/T}$$

实际干活时，“取最小值 $\min$”特别好用——**只要某一步语法炸了或者单测挂了，当场给 `0` 分把这条分支砍掉**，后面几步的钱直接省下来。想看怎么批量造出这类可验证训练信号，参考 [GRPO 与推理时扩展](/articles/test-time-compute-grpo/)。

---

## 三、线性重试撞墙时，用带熔断的剪枝 MCTS 换路试

平时修小 Bug，盯着报错改一两轮就行。可遇到特别绕的并发 Bug 或数学推导，一条路反复重试容易一直钻牛角尖。这时候可以把预算花在**剪枝树搜索（MCTS）**上——一次展开几个不同思路，谁有进展就往谁那边多试几步。

挑下一步先试哪个分支，常用 **PUCT** 公式：

$$a^* = \arg\max_{a \in \mathcal{A}(s)} \left[ Q(s, a) + c_{\text{puct}} \cdot P(s, a) \cdot \frac{\sqrt{\sum_b N(s, b)}}{1 + N(s, a)} \right]$$

公式看着长，拆开就两项在打架：
- **$Q(s, a)$（吃老本）**：这条分支目前验证得分高不高；
- **后面那一串（探新路）**：模型觉得它靠谱（先验概率 $P$ 高）、而且还没试过几次（访问次数 $N$ 少），就多给它点机会。

下面这段 Python 代码可以直接跑，里面放好了三道保命机制：**状态哈希去重**、**0 分死路立即剪枝**、和**全局 Token 硬熔断**：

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
        self.expand_fn = expand_fn      # 返回 [(新状态, 模型先验概率, 花掉的 token)]
        self.verify_fn = verify_fn      # 返回 (0~1 得分, 是否彻底通过, 花掉的 token)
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
                break  # 到了 Token 上限立刻收手

            # 1. 挑一条最有希望的活分支
            node = root
            while node.children:
                next_node = self._select_child(node)
                if next_node is None:
                    node.pruned = True
                    break
                node = next_node
            if node.pruned:
                continue

            # 2. 展开候选方案，用哈希挡掉重复补丁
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

            # 3. 跑外部验证，0 分直接砍掉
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

上线时记得把它接在外层 [Loop 控制器](/articles/loop-engineering/) 里面，同时限制 `max_branching=3`、`max_depth=4` 和总耗时。

---

## 四、什么时候别用 MCTS？算清楚性价比

树搜索很烧钱，别什么活都往里塞：

| 任务类型 | 建议做法 | 大概费用倍率 | 适用场合 |
|------|------|------|------|
| 格式转换 / 简单问答 | 跑一次 + Schema 重试 | `1.0× ~ 1.2×` | 要求 1 秒内出结果 |
| 普通修 Bug / 工具调用 | 外部报错 + 隔离 Critic（最多 2 轮） | `1.5× ~ 3.0×` | 有明确 Traceback 或单测 |
| 难啃的离线 Bug / 数学证明 | 剪枝 MCTS + 过程打分 | `5× ~ 20×` | 有便宜验证器，能接受异步跑几分钟 |

把每次搜索树展开的节点记录进 Trace（见 [Agent 可观测性与调试](/articles/agent-observability-debugging/)），事后能一眼看出是不是哪个检查脚本误杀了好分支。

---

## 常见问题 (FAQ)

### Q1: 为什么不直接让同一个大模型“自我检查三遍”，非要接外部工具？
没有报错日志、单测输出或检索证据垫底时，模型自己审自己只是把同一套盲区又看了一遍，甚至被“找出错误”的指令逼着把对的改错。外部真信号是打断这种瞎循环的唯一解。

### Q2: Actor 和 Critic 用一个模型还是俩模型？
延迟和合规允许的话，尽量换两家模型交叉审，降低同时漏看同一类坑的概率。而且不管用几个模型，**都别把 Actor 的解释话术喂给 Critic**，只给需求、Diff 和真实工具输出。

### Q3: `c_puct` 调太大或太小会怎样？
调太大，它老爱去开新支线，搜索铺得特别宽、Token 烧得飞快但迟迟不收敛；调太小，它抓着头一个“还凑合”的分支就不撒手了。一般从 `1.0 ~ 1.5` 起步，拿着离线题库画一条“通过率 vs 花费”曲线再微调。

### Q4: 为什么 PRM 过程打分比只看终点的 ORM 更省钱？
ORM 只有跑完全程才给分，第一步走歪了也要陪着白跑到最后；PRM 每走一步就打分，发现哪步崩了当场剪掉，省下后面一整串无效尝试的预算。
