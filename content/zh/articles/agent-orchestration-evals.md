---
title: "Agent 编排与 Evals：控制链路复合误差"
slug: agent-orchestration-evals
date: 2026-07-15
tag: 编排评测
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 18
description: "拆解 DAG 复合误差分解、Durable Execution + Transactional Outbox + 幂等键 SQLite 实战、基于 Logprob 熵的动态路由，以及消除位置偏置的 Swap 裁判、G-Eval 期望分与 Cohen's κ 校准。"
updated: 2026-12-29
---

## 一、从串行长链到可审计 DAG：控制复合误差

如果把所有推理、检索、改写与副作用写操作塞进同一个 20 步自由循环里，任何微小误差都会沿链路指数放大。假设每个阶段成功率为 $p_i$，串行无检验 DAG 的总体端到端成功率是各关键路径节点之积：

$$P_{\text{DAG}} = \prod_{i=1}^{N} p_i$$

工程上降低复合误差只有三条正交路径：
1. **缩小单节点爆炸半径**：把自由长链拆成职责单一、输入输出带强 JSON Schema 的 DAG 子节点（如 *Planner → Retriever → Patcher → Verifier → Publisher*），把非确定性 LLM 隔离在纯函数节点里。
2. **并行冗余与局部校验**：对无副作用高错节点启用确定性校验器 + 有界重试（详见 [循环工程控制面](/articles/loop-engineering/)）。
3. **持久化编排（Durable Execution）**：网络超时或容器重启后，绝不重跑已成功的昂贵推理节点，也不允许重复触发外部副作用（如发两次邮件、扣两次款）。

```mermaid
flowchart LR
    A["Intake (Schema 校验)"] --> B["Durable Workflow (SQLite/Postgres 检查点)"]
    B --> C{"Logprob 熵路由器"}
    C -->|"低熵 (确定性强)"| D["轻量模型 (Qwen4-35B-A3B / Kimi K3.2 Flash)"]
    C -->|"高熵 (不确定性高)"| E["旗舰模型 (Claude Opus 5.6 / GPT-6.3 Astra)"]
    D --> F["Transactional Outbox (业务写入 + 幂等事件同事务)"]
    E --> F
    F --> G["独立异步 Worker (按 idempotency_key 投递外部副作用)"]
```

## 二、Durable Execution + Transactional Outbox：拒绝“发两次退款”

企业级 Agent 编排最隐蔽的 Bug 是**双写不一致**：数据库已把订单标为“已提交退款”，但紧接着调用支付网关前进程 OOM 崩溃；重启重放节点后，若无稳定幂等键与 Outbox 表，要么丢消息，要么重复退款。

正确姿势是把**检查点状态推进**与**待发副作用事件**放进同一个 ACID 数据库事务（Transactional Outbox 模式），再由独立 Relay Worker 读取并携 `idempotency_key` 幂等投递：

```python
import json
import sqlite3
from pathlib import Path

class DurableOutboxStore:
    """结合步骤检查点与 Transactional Outbox 的最小 SQLite 持久化编排存储。"""

    def __init__(self, db_path: str | Path) -> None:
        self.conn = sqlite3.connect(str(db_path))
        self.conn.execute("PRAGMA journal_mode=WAL;")
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS step_checkpoints (
                run_id TEXT NOT NULL,
                node_name TEXT NOT NULL,
                output_json TEXT NOT NULL,
                PRIMARY KEY (run_id, node_name)
            );
            CREATE TABLE IF NOT EXISTS outbox_events (
                idempotency_key TEXT PRIMARY KEY,
                run_id TEXT NOT NULL,
                topic TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'PENDING'
            );
            """
        )

    def get_checkpoint(self, run_id: str, node_name: str) -> dict | None:
        row = self.conn.execute(
            "SELECT output_json FROM step_checkpoints WHERE run_id=? AND node_name=?",
            (run_id, node_name),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def commit_node_and_effect(
        self, run_id: str, node_name: str, output: dict, topic: str, effect_payload: dict
    ) -> str:
        """原子提交：检查点与待执行副作用事件同生共死，派生确定性幂等键。"""
        idem_key = f"{run_id}:{node_name}:{topic}"
        with self.conn:
            self.conn.execute(
                "INSERT OR IGNORE INTO step_checkpoints(run_id, node_name, output_json) VALUES (?, ?, ?)",
                (run_id, node_name, json.dumps(output, sort_keys=True, ensure_ascii=False)),
            )
            self.conn.execute(
                "INSERT OR IGNORE INTO outbox_events(idempotency_key, run_id, topic, payload_json) "
                "VALUES (?, ?, ?, ?)",
                (idem_key, run_id, topic, json.dumps(effect_payload, sort_keys=True, ensure_ascii=False)),
            )
        return idem_key

    def claim_pending_events(self, limit: int = 10) -> list[tuple[str, str, dict]]:
        rows = self.conn.execute(
            "SELECT idempotency_key, topic, payload_json FROM outbox_events WHERE status='PENDING' LIMIT ?",
            (limit,),
        ).fetchall()
        return [(k, t, json.loads(p)) for k, t, p in rows]

    def mark_dispatched(self, idem_key: str) -> None:
        with self.conn:
            self.conn.execute("UPDATE outbox_events SET status='DONE' WHERE idempotency_key=?", (idem_key,))
```

在多 Worker 并发消费的 Postgres 生产环境，只需将 `claim_pending_events` 替换为 `SELECT ... FOR UPDATE SKIP LOCKED` 即可安全水平扩展，并与 [轻量 Agent 状态机与审批检查点](/articles/build-lightweight-agent-framework/) 无缝协同。

## 三、动态模型路由：用 Logprob 熵值替代拍脑袋分流

面对高频分类、抽取或首轮工单分诊，全量走旗舰模型成本过高。当推理网关或开源引擎（vLLM / SGLang）返回候选首词 `top_logprobs` 时，可计算**归一化 Shannon 熵**量化模型自身的不确定性：

$$H(p) = -\sum_{i=1}^{K} p_i \ln p_i, \qquad H_{\text{norm}} = \frac{H(p)}{\ln K} \in [0, 1]$$

- 当 $H_{\text{norm}} < 0.25$（高置信度）：直接采纳轻量模型（如 `Qwen4-35B-A3B` / `Kimi K3.2 Flash`）输出，省下 90%+ 推理费用；
- 当 $H_{\text{norm}} \ge 0.25$（模棱两可、分布平坦）：自动升级路由至旗舰模型（如 `Claude Opus 5.6` / `GPT-6.3 Astra`）复核或触发人工审批。

> **校准提示**：部分 RLHF 后模型存在**过度自信（Calibration Drift）**，即错误答案依然输出低熵。因此阈值必须用真实标注验证集画出 **Escalation Coverage vs Accuracy** 曲线校准，绝不能仅凭直觉硬编码。

## 四、可信 Evals：消除裁判位置偏置、G-Eval 期望分与 Cohen's κ

用大模型给 Agent 轨迹打分（LLM-as-a-Judge）时，最容易踩中三个统计学陷阱：

1. **位置偏置（Position Bias）**：成对比较 `(A, B)` 时，许多裁判模型天然偏爱先出现的 `A`（或偏爱后出现的 `B`）以及更冗长的回复。
   - **解法：双向互换裁判（Position-Swap Consistency）**——同时评测 `(A, B)` 与 `(B, A)`；只有两次指向同一胜者才计为 `WIN`，若自相矛盾则判定为 `TIE`！
2. **离散整数打分方差大（如直接输出 `1~5`）**：
   - **解法：G-Eval 概率加权期望分**——读取裁判模型在评分数字 Token `{1, 2, 3, 4, 5}` 上的 `logprobs`，归一化为概率 $P(s)$ 后求连续期望：

$$\mathbb{E}[S] = \sum_{s=1}^{5} s \cdot P(s)$$

相比直接 `argmax` 取整，期望分对微小的 Prompt 回归灵敏度高出一个量级，显著压缩评测噪声。
3. **裁判与人类评审一致性校验（Cohen's $\kappa$）**：
   绝不能“未经人类金标校准就上线 LLM 裁判”。在 `100~200` 条覆盖边界场景的人工标注样本上计算 Cohen's $\kappa$（剔除随机巧合一致率 $P_e$）：

$$\kappa = \frac{P_o - P_e}{1 - P_e}$$

| $\kappa$ 区间 | 一致性判定 | 工程建议 |
|------|------|------|
| `< 0.40` | 弱一致 | 禁止用于上线门禁；重写评分 Rubric 并补齐反例 |
| `0.40 ~ 0.60` | 中等一致 | 仅作粗筛参考，需人工复核争议样本 |
| `0.60 ~ 0.80` | 高度一致 | 可作日常回归监测，重要发布抽样复核 |
| `> 0.80` | 极强一致 | 适合接入 CI/CD 自动阻断门禁 |

更多端到端评测基准设计与离线指标见 [大模型系统化评测指南](/articles/llm-evaluation-guide/) 与 [Agent 可观测性与调试](/articles/agent-observability-debugging/)。

---

## 常见问题 (FAQ)

### Q1: 为什么不能直接用普通 `try/except` 重试来代替 Durable Execution？
普通内存重试在进程崩溃、容器 OOM 或发布滚动重启时会彻底丢失已完成步骤状态；要么导致全部昂贵 LLM 步骤重算，要么在“外部调用已成功但 ACK 超时”时引发重复扣款/重复发信。Transactional Outbox + 确定性 `idempotency_key` 才能保证崩溃恢复后 Exactly-Once 语义。

### Q2: Pairwise LLM-as-a-Judge 不做 `(A, B) / (B, A)` 互换会带来多大偏差？
在微弱差距的模型对比中，位置偏置常导致 `10%~20%` 的假胜率倾斜，直接把无统计显著性的 Prompt 抖动误判为“重大提升”。双向互换并将矛盾样本记为 `TIE` 是最廉价有效的去偏防线。

### Q3: 如果某 LLM 裁判和人类专家的 Cohen's κ 只有 0.35，该怎么排查？
首先核对人类标注者自身之间的一致性（若人类 $\kappa < 0.6$，说明 Rubric 定义本身含糊）；其次检查裁判是否受到长度偏置或同家族模型自夸偏置影响，尽量改用异构模型家族裁判并补充 3~5 个带判分依据的锚点示例（Anchor Examples）。

### Q4: 基于 Logprob 熵的动态路由能用于所有商用闭源 API 吗？
不能。部分闭源推理 API 不返回 `top_logprobs`（或仅对非思考文本返回）。对于不暴露 `logprobs` 的端点，可改用前置轻量分类器模型、规则复杂度特征或双模型一致性校验（Self-Consistency）作为分流信号。
