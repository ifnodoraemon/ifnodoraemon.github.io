---
title: "Agent 反思与自我修正：从批评到 MCTS"
slug: agent-reflection-self-correction
date: 2026-07-16
tag: 自省演进
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 4
description: "拆解纯文本自我反思的确认偏误失效机制，构建基于 AST/Traceback/Rerank 的隔离 grounded Actor-Critic、ORM 与 PRM 过程打分及带 Token 熔断器的 PUCT 剪枝 MCTS 实现。"
updated: 2026-12-29
---

## 一、为什么“纯文本自我反思”经常越改越错？

许多早期的 Agent 框架喜欢给模型加一句提示词：“*请检查你的答案是否有错误，并给出更好的版本*”。在没有外部信号接入的真实业务里，这种**盲目内在自省（Intrinsic Self-Correction without External Feedback）**往往不仅无效，反而会让本来正确的答案被改错。

根本原因在于**相关性幻觉与确认偏误（Correlated Errors）**：
1. 同一权重分布对相同错误模式具有高先验置信度，Critique 模型用同一视角审查自己生成的代码，大概率重复同样的盲区。
2. 当没有编译器、单元测试或检索证据作为硬约束时，反思循环会退化成“礼貌地推翻正确答案”——即模型为了响应“请找出问题”的指令而强行编造缺陷。
3. 多轮盲目自省把 Token 成本放大 $3\sim 5$ 倍，却缺乏单调收敛保证。

因此，现代工业界已把自我修正升级为三层硬约束体系：**外部 Grounded 反馈 → 隔离 Actor-Critic → 带预算熔断的树搜索（MCTS）**。

```mermaid
flowchart TD
    A["Actor 生成候选动作/补丁"] --> B{"外部确定性工具验证"}
    B -->|"AST / 单测 / Traceback / SQL EXPLAIN"| C["结构化错误信号 (Grounded Signal)"]
    C --> D["隔离 Critic (仅见原始需求 + Diff + 证据)"]
    D --> E{"是否通过门限?"}
    E -->|"通过"| F["提交终态产物"]
    E -->|"失败且未触及熔断"| G["PR/MCTS 节点打分与分支回溯"]
    G --> A
    E -->|"触及 Token/深度熔断"| H["返回最优候选或转交人工"]
```

## 二、隔离 Grounded Actor-Critic：用外部证据打破同源盲区

想让 Critic 真正纠错，必须同时满足**信息隔离**与**证据落地（Grounding）**：

- **视角隔离**：给 Critic 传入的上下文只能包含**原始任务约束、候选最终 Diff、以及客观工具执行结果**，剔除 Actor 充满诱导性的自我辩护思维链（防止锚定效应）。
- **异构模型交叉审查**：若延迟预算允许，让不同模型家族分别扮演 Actor 与 Critic（例如 `Claude Sonnet 5.6` 生成代码，由不同权重先验的 `GPT-6.2 Sol` 或 `Gemini Helium` 复核边界条件）。
- **三级确定性验证漏斗（先廉价后昂贵）**：
  1. **静态解析层（<10ms）**：Python `ast.parse`、JSON Schema 校验、TypeScript `tsc --noEmit`、SQL `EXPLAIN`。
  2. **动态沙箱层（数百 ms ~ 数 s）**：单元测试、类型检查、属性测试（Property-based Testing），把完整 `Traceback` 与断言差异压缩后喂给 Critic。
  3. **检索重排验证层（RAG 场景）**：用交叉编码器（Reranker）核验每句事实声明是否被引用文档片段蕴含，剔除无源幻觉。

> 只有在廉价确定性验证全部通过后，才调用昂贵的 LLM Critic 审查语义边界与架构副作用，避免让大模型当昂贵的语法检查器。

## 三、从结果奖励（ORM）到过程奖励（PRM）

在多步代码修改或长链路推导中，反馈稀疏性决定了搜索能否收敛：

- **结果奖励模型（ORM, Outcome Reward Model）**：只在轨迹终点 $y_T$ 给出单一标量 $r \in \{0, 1\}$。如果一个 8 步计划在第 2 步选错数据结构、第 8 步才测试失败，ORM 很难把负梯度精确归因到第 2 步（**Credit Assignment Problem**）。
- **过程奖励模型（PRM, Process Reward Model）**：对中间每个推理或动作状态 $s_t$ 估计其最终通往正确解的成功概率 $V(s_t) = P(\text{Pass} \mid s_0, \dots, s_t)$。结合外部确定性信号，整条轨迹的聚合分常用最小木桶值或几何平均：

$$S_{\text{traj}}(s_{1:T}) = \min_{1 \le t \le T} V(s_t) \quad \text{或} \quad S_{\text{traj}} = \prod_{t=1}^{T} V(s_t)^{1/T}$$

最小木桶聚合 $\min_t V(s_t)$ 在工程上尤为实用——**只要某一步出现了致命语法错误、未捕获异常或事实篡改，整个候选分支立刻被剪枝**，不会浪费预算继续展开。关于如何用可验证沙箱训练这类验证信号，请参阅 [推理时扩展 (Test-Time Compute) 与 GRPO 强化学习实战](/articles/test-time-compute-grpo/)。

## 四、带 PUCT 与 Token 熔断器的剪枝 MCTS

当单条线性重试连续撞墙时，可以在关键决策点把“测试时计算（Test-Time Compute）”分配给**受限树搜索（Pruned MCTS）**，避免重复踩同一死胡同。

相比经典 UCT，带策略先验的 **PUCT** 能优先探索高概率、高价值的候选动作：

$$a^* = \arg\max_{a \in \mathcal{A}(s)} \left[ Q(s, a) + c_{\text{puct}} \cdot P(s, a) \cdot \frac{\sqrt{\sum_b N(s, b)}}{1 + N(s, a)} \right]$$

其中：
- $Q(s, a)$：该动作子树的平均过程验证得分（来自沙箱单测 + PRM / Rerank）；
- $P(s, a)$：模型对该候选补丁或步骤的归一化先验概率（可由 `logprobs` 或 Critic 初筛得出）；
- $N(s, a)$：该分支被访问展开的次数，确保探索与利用平衡。

下面是一段可直接运行的轻量 Python 骨架，演示**状态指纹去重、PUCT 选路、沙箱剪枝与全局 Token 熔断器**：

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
        self.expand_fn = expand_fn      # 返回 [(next_state, prior, tokens_used)]
        self.verify_fn = verify_fn      # 返回 (score in [0,1], is_terminal_pass, tokens_used)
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
                break  # 硬性 Token 熔断，禁止失控烧钱

            # 1. Selection
            node = root
            while node.children:
                next_node = self._select_child(node)
                if next_node is None:
                    node.pruned = True
                    break
                node = next_node
            if node.pruned:
                continue

            # 2. Expansion + 状态指纹去重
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

            # 3. Grounded Evaluation & Pruning
            for child in added:
                score, passed, tok = self.verify_fn(child.state)
                self.tokens_used += tok
                if score > best_score:
                    best_score = score
                    best_node = child
                if score <= 0.0:
                    child.pruned = True  # 硬约束失败（如 AST/单测全崩）立即剪枝
                self._backpropagate(child, score)
                if passed:
                    return child, True
                if self.tokens_used >= self.max_tokens:
                    return best_node, False

        return best_node, False
```

这段代码的三个生产防线缺一不可：
1. **SHA-256 状态指纹去重**：防止 Agent 在树中反复微调空格或回退成已经失败的同一补丁；
2. **零分立即剪枝**：确定性验证失败的节点标记 `pruned = True`，且当全部子节点被剪光时向上级联剪枝；
3. **全局 `max_tokens` 熔断**：无论树展开多深，一旦消耗触顶立刻返回当前历史最高分候选 `best_node`，配合外层 [循环工程控制面](/articles/loop-engineering/) 执行兜底或人工转交。

## 五、何时不该用 MCTS？延迟与成本账本

树搜索不是银弹，按场景严格分层才能守住 ROI：

| 任务特征 | 推荐策略 | 典型倍率成本 | 适用条件 |
|------|------|------|------|
| 低风险格式化 / 单轮问答 | 单次生成 + Schema 校验重试 | `1.0× ~ 1.2×` | 强延迟 SLA（`<1s`） |
| 常规代码修补 / 工具调用 | Grounded Actor-Critic（最多 2 轮） | `1.5× ~ 3.0×` | 有明确 Traceback / 测试输出 |
| 高价值离线 Bug 修复 / 数学证明 | 剪枝 MCTS + PRM / 沙箱打分 | `5× ~ 20×` | 有廉价可复现验证器、允许分钟级异步执行 |

生产环境中，务必同时把 `max_branching`（如 `3`）、`max_depth`（如 `4`）与 `max_wall_seconds` 纳入配置，并把每棵搜索树记录到分布式 Trace 中，便于后续复盘哪个验证器误杀了好分支，详见 [Agent 可观测性与调试](/articles/agent-observability-debugging/)。

---

## 常见问题 (FAQ)

### Q1: 为什么不直接让同一个大模型“自我反思三次”，反而要加外部工具？
在没有编译器、测试结果、数据库 `EXPLAIN` 或检索证据注入的情况下，同一模型的反思与初次生成共享相同的参数偏误，容易在错误方向上反复合理化，甚至把原本正确的答案改错。外部确定性信号是打破相关性幻觉的必要条件。

### Q2: Actor 和 Critic 应该使用相同模型还是不同模型？
如果业务允许跨厂商调用且延迟不敏感，优先让不同模型家族分别担任 Actor 与 Critic，以降低同源盲区重叠；同时**务必对 Critic 隐藏 Actor 的自我辩护思维链**，只提供需求、最终 Diff 与客观工具日志。

### Q3: MCTS 搜索中 `c_puct` 调大了会有什么现象？
`c_puct` 越大，算法越偏向探索高先验概率 `P(s, a)` 但访问次数 `N(s, a)` 少的分支，搜索变宽、Token 账单上升且收敛变慢；调得过小则容易过早沉迷于前几个得分尚可的局部最优分支。工程上通常从 `1.0 ~ 1.5` 起步，结合离线回归集上的 **Pass@1 vs Tokens** 曲线调优。

### Q4: 为什么 PRM 过程评分比 ORM 结果评分更适合长链路 Agent 调试？
ORM 只在终态给出单一二值信号，无法区分“前 7 步都对、最后一步拼写错”和“第 1 步就选错方向”两种失败，导致树搜索无法有效剪枝。PRM 为每一步提供中间成功概率，配合沙箱硬断言可以在错误萌芽阶段立即剪枝省钱。
