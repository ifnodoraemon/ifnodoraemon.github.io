---
title: "Agent 编排与评测避坑：别给客户退两次款，也别被大模型裁判糊弄"
slug: agent-orchestration-evals
date: 2026-07-15
tag: 编排评测
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 18
description: "容器在退款中途 OOM 重启，恢复后是漏退还是退双份？用 SQLite Outbox 同事务防双写、用首词熵值动态分流，再聊聊大模型当裁判的三大坑和 Cohen's κ 校准。"
updated: 2026-12-29
---

## 容器退款中途重启：你是漏退，还是退双份？

设想你写了一个自动处理客诉退款的 Agent。

数据库里刚刚把订单改成了“同意退款”，下一步正准备调支付网关接口，容器突然 OOM 被杀了。一分钟后服务重启，从头重放这一步：
- 如果不记状态，刚才那笔退款到底发没发出去？
- 如果直接重发一遍，客户账上是不是多了两份退款？

这就是为什么生产上的 Agent 编排不能靠一个 20 步自由循环硬顶。拆开看，真要稳稳上线，得同时把**防丢防重（Outbox）、省钱分流（Entropy 路由）和靠谱评测（防裁判偏心）**三件事办扎实。

```mermaid
flowchart LR
    A["入口请求 (先验 JSON 格式)"] --> B["持久化步骤表 (SQLite / Postgres)"]
    B --> C{"首词熵值够低吗?"}
    C -->|"很笃定"| D["便宜快模型 (Qwen4-35B-A3B / Kimi K3.2 Flash)"]
    C -->|"拿不准"| E["旗舰模型 (Claude Opus 5.6 / GPT-6.3 Astra)"]
    D --> F["Outbox 同事务落库 (检查点 + 待发事件一起写)"]
    E --> F
    F --> G["后台 Worker 按幂等键投递外部副作用"]
```

---

## 一、把长链拆成小步骤：一步错别拖垮整条链

没有检查的串行流程，成功率是每一步乘出来的：

$$P_{\text{DAG}} = \prod_{i=1}^{N} p_i$$

所以别让一个超级大 Prompt 既读需求又查库又改文件又发邮件。拆成职责单一的小节点（*计划 → 检索 → 改补丁 → 验收 → 发布*），输入输出用强 Schema 锁死，每一步后面挂个便宜的检查器（详见 [循环工程](/articles/loop-engineering/)）。

---

## 二、同事务写检查点 + Outbox：彻底告别双写事故

想治好“容器崩在数据库和支付网关之间”的毛病，做法其实特别老派管用——**Transactional Outbox（本地事件表）**：

别在业务逻辑里直接调退款 API。改成**在一个 ACID 事务里同时写入“这一步跑完了”和“有一笔待发退款事件 + 唯一幂等键”**。事务提交成功后，后台 Worker 慢慢扫这张表去调网关；就算半路崩了十次，带着同样的 `idempotency_key` 重试，支付网关也只会认一次。

```python
import json
import sqlite3
from pathlib import Path

class DurableOutboxStore:
    """用 SQLite 把步骤检查点和待发副作用塞进同一个事务里。"""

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
        """检查点和待发事件同生共死，派生固定幂等键。"""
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

多 Worker 并发的 Postgres 线上库，把 `claim_pending_events` 改成 `SELECT ... FOR UPDATE SKIP LOCKED` 就不会抢单，和 [轻量级 Agent 状态机与审批检查点](/articles/build-lightweight-agent-framework/) 天生绝配。

---

## 三、省钱分流：模型自己拿不准时，再喊旗舰救场

工单分类、字段抽取这种高频活，全扔给 `$4/$20` 旗舰纯属烧钱。如果你的推理网关（vLLM / SGLang）能返回首词 `top_logprobs`，算一个**归一化 Shannon 熵**就行：

$$H(p) = -\sum_{i=1}^{K} p_i \ln p_i, \qquad H_{\text{norm}} = \frac{H(p)}{\ln K} \in [0, 1]$$

- 熵很低（比如 $H_{\text{norm}} < 0.25$）：模型很笃定，直接采纳便宜模型（`Qwen4-35B-A3B` / `Kimi K3.2 Flash`）的结果；
- 熵很高（拿不准、几个选项概率差不多）：自动升级交给旗舰（`Claude Opus 5.6` / `GPT-6.3 Astra`）复核，或者转人工。

小提醒：有些对齐过的模型会“盲目自信”，答错了熵也很低。阈值一定要拿真标注样本画一条“升级比例 vs 准确率”曲线定，别拍脑袋硬填 `0.25`。

---

## 四、可信 Evals：消除裁判位置偏置、G-Eval 期望分与 Cohen's κ

让大模型当裁判（LLM-as-a-Judge），最容易被三个暗坑带偏：

1. **偏心排前面（或排后面）的答案**：把 `(A, B)` 喂给它比较，它常有固定位置偏好，还偏爱废话多的长答案。
   - **治法：正反各判一遍**。同时问 `(A, B)` 和 `(B, A)`；两次都判同一家赢才记 `WIN`，前后打架直接记 `TIE`（平局）。
2. **直接打 `1~5` 整数太粗糙**：小改动带来的退步或进步会被取整吞掉。
   - **治法：G-Eval 概率加权**。看裁判在数字 `{1, 2, 3, 4, 5}` 上的 `logprobs`，归一化后算期望分：

$$\mathbb{E}[S] = \sum_{s=1}^{5} s \cdot P(s)$$

3. **上线前必须和人对齐一次（Cohen's κ）**：别盲信大模型裁判。挑 `100~200` 条刁钻样本让人类标一遍，算一下剔除瞎蒙重合后的 Cohen's κ：

$$\kappa = \frac{P_o - P_e}{1 - P_e}$$

| κ 范围 | 和人类有多像 | 怎么用 |
|------|------|------|
| `< 0.40` | 各判各的 | 严禁当上线门禁，重写评分标准补反例 |
| `0.40 ~ 0.60` | 勉强凑合 | 只能粗筛，争议样本人看 |
| `0.60 ~ 0.80` | 相当一致 | 日常回归监控够用，发大版本抽查 |
| `> 0.80` | 非常靠谱 | 可以接进 CI/CD 自动拦截 |

更多离线评测集搭建与线上抽样技巧，见 [大模型评测指南](/articles/llm-evaluation-guide/) 和 [Agent 可观测性与调试](/articles/agent-observability-debugging/)。

---

## 常见问题 (FAQ)

### Q1: 直接 `try/except` 重试不行吗，干嘛费劲建 Outbox 表？
内存重试一碰到进程崩溃、OOM 或滚动发版就全丢了。要么前面花大钱跑完的模型步骤全重算，要么遇到“外部已扣款但网络超时没回包”时触发重复退款。同事务 Outbox + 幂等键才能保住恢复后不重不漏。

### Q2: 裁判不做 `(A, B)` 和 `(B, A)` 互换，误差到底有多大？
在俩版本差距本来不大的微调对比里，位置偏置动不动就能偏出 `10%~20%` 的假胜率，直接把噪音当“重大突破”。正反各跑一遍、冲突记平局，是最省事有效的防骗招。

### Q3: 如果某 LLM 裁判和人类专家的 Cohen's κ 只有 0.35，该怎么排查？
先看人类标注者自己之间一致不一致——如果人和人之间的 κ 都不到 `0.6`，说明评分标准写含糊了。然后再查裁判是不是偏爱长答案或者护自家模型，尽量换跨家族模型并塞 3–5 个带理由的打分样板。

### Q4: 基于 Logprob 熵的动态路由能用在所有闭源 API 上吗？
不能，部分闭源思考 API 不吐 `top_logprobs`。遇到不给概率的接口，改用前置轻量分类器、规则特征或者让小模型跑两次看答得一不一样来做分流。
