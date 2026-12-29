---
title: 深度解析 AI Agent 架构演进：从 Prompt 到 Loop 工程
slug: loop-engineering
date: 2026-06-28
tag: 循环工程
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 2
description: "系统拆解 Prompt→Context→Harness→Loop 四层嵌套控制面演进、吸收态马尔可夫复合误差与带验证重试数学模型、五元组收敛控制器及滑动窗口动作指纹 Doom-loop 检测器 Python 实现。"
updated: 2026-12-29
---

## 一、四层嵌套控制面演进：Prompt → Context → Harness → Loop

过去两年，AI 工程界的核心抽象经历了三次外推：从“写好一句话”走向**自治、可收敛、可控成本的闭环运行时**。四层控制面呈严格同心嵌套关系，外层约束内层的失败半径：

```mermaid
flowchart TB
    subgraph L4["Loop Engineering (外环收敛控制器: 停止条件 / 熔断 / 死循环检测)"]
        subgraph L3["Harness Engineering (执行护栏: 沙箱 / 工具契约 / 幂等 / 审批)"]
            subgraph L2["Context Engineering (虚拟内存: W-S-C-I / 前缀稳定性 / 压缩)"]
                subgraph L1["Prompt Engineering (内核指令: 角色 / 约束 / 少样本)"]
                end
            end
        end
    end
    L4 -->|"退出码 / 状态签名 / 预算信号"| OUT["确定性终态 (Converged / Escalated / Aborted)"]
```

| 控制面层级 | 核心管辖对象 | 解决的典型故障 | 关联章节 |
|------|------|------|------|
| **Prompt Engineering** | 单次前向指令与输出格式 | 理解偏差、格式漂移、语气失控 | [大模型提示工程实践](/articles/prompt-engineering-guide/) |
| **Context Engineering** | 跨轮次有限 Token 窗口与外存 | 注意力稀释、前缀缓存失效率、上下文污染 | [Context Engineering 实战指南](/articles/context-engineering-guide/) |
| **Harness Engineering** | 工具接口、沙箱边界、权限与副作用 | 逃逸风险、无幂等重复扣款、脏状态残留 | [Agent 环境缩放与复位](/articles/environment-scaling-agent-guide/) |
| **Loop Engineering** | 多步迭代的收敛性、恢复与停止条件 | **ReAct 四大顽疾：无限死循环、漂移雪崩、成本失控、假完成** | 本文核心 |

## 二、为什么裸 ReAct 会崩？吸收态马尔可夫复合误差数学

假设一个朴素无验证器的 ReAct 链路包含 $T$ 个串行步骤，每步模型**无错误推进**的概率为 $p$。最直观的复合成功率随步数指数坍缩：

$$P_{\text{chain}} = p^T$$

例如单步准确率高达 `p = 0.95`：
- 当 `T = 5` 时，$0.95^5 \approx 77.4\%$；
- 当 `T = 15` 时，$0.95^{15} \approx 46.3\%$；
- 当 `T = 30` 时，$0.95^{30} \approx 21.5\%$（近八成任务必然翻车）。

如果把每一步建模为**带吸收态（Absorbing Markov Chain）的转移过程**：一旦进入“不可逆错误态（如删错文件或写出错误假设污染上下文）”且无外部检验拉回，系统就再也无法自行逃逸。

**Loop Engineering 扭转曲线的核心杠杆是：局部验证器 + 有界重试（Local Retry-with-Verifier）**。假设每次失败都能被确定性验证器（如编译器、单测、Schema 检查）以召回率 $r$ 捕获，且每步最多允许 $k$ 次独立恢复尝试（总尝试上限 $k+1$），则单步有效通过率从 $p$ 跃升为：

$$p_{\text{eff}} = p + (1 - p)\cdot r \cdot \left[1 - (1 - p')^k\right]$$

代入 $p = 0.95$、恢复单次成功率 $p' = 0.60$、验证器拦截率 $r = 0.95$、最多重试 $k = 2$ 次：

$$p_{\text{eff}} = 0.95 + 0.05 \times 0.95 \times (1 - 0.4^2) = 0.95 + 0.0399 \approx 0.9899$$

此时即便拉长到 `T = 30` 步，整链成功率也从 **`21.5%` 跃升至 `0.9899^30 ≈ 73.7%`**！这就是**把验证闭环下沉到内层循环**的数学威力——但前提是验证器本身必须真实客观，且不能放任重试无限制空转。

## 三、ReAct 裸循环的四大生产顽疾

1. **Doom-Loop（动作原地打转）**：连续调用完全相同的参数或反复在 A↔B 两个补丁间来回翻转（A→B→A→B）。
2. **Goal Drift（目标偏移）**：第 8 步修了一个次要 lint 警告，第 12 步开始顺手重构无关模块，彻底遗忘最初的验收指标。
3. **Budget Runaway（账单失控）**：没有硬上限，遇到第三方 API `429` 或异常堆栈时疯狂重放 100K 上下文。
4. **Premature Victory（假性完成）**：遇到 `exit_code == 0` 的空测试或部分输出就立刻宣告 `"Task Completed"`，跳过最终不变量校验。

## 四、五元组收敛控制器（Convergence Controller）

一个生产级 Agent Loop 必须把控制逻辑抽象为可配置、可审计的五元组：

$$\mathcal{L} = (\mathcal{B}, \mathcal{V}, \mathcal{D}, \mathcal{R}, \mathcal{E})$$

- **预算包络 $\mathcal{B}$**：`max_steps`、`max_wall_seconds`、`max_total_tokens`、`max_cost_usd` 四维硬上限，任一触顶立即中断。
- **停机验证器 $\mathcal{V}$**：区分“模型声称完成”与“独立确定性验收通过”，只有通过 $\mathcal{V}(s)$ 才允许进入 `CONVERGED`。
- **死循环检测器 $\mathcal{D}$**：基于滑动窗口动作指纹 + 观测状态哈希，识别单步重复与周期性 `A→B→A→B` 震荡。
- **分级恢复策略 $\mathcal{R}$**：连续失败 1 次 → 注入精准 Traceback；连续 2 次无进展 → 切换反思视角/模型档位或回滚至上一合法检查点（参见 [Agent 反思与自我修正](/articles/agent-reflection-self-correction/)）。
- **明确逃生出口 $\mathcal{E}$**：拒绝静默吞错！所有非成功退出必须携带结构化原因码（`STEP_BUDGET`、`DOOM_LOOP`、`COST_CAP`、`VERIFIER_REJECT`、`HUMAN_ESCALATION`）与最后检查点快照。

## 五、可运行实战：滑动窗口动作指纹 Doom-Loop 检测器

下面这段无外部依赖的 Python 代码同时捕获三种死循环：**连续相同动作（Period-1）**、**A↔B 震荡（Period-2/3）**、与**连续无状态进展（Stagnation）**：

```python
from collections import deque
import hashlib
import json
from typing import Any, Optional

class DoomLoopDetector:
    """基于滑动窗口动作指纹与观测状态哈希的死循环检测器。"""

    def __init__(self, window_size: int = 12, max_repeat: int = 3, max_stagnant: int = 4) -> None:
        self.window: deque[tuple[str, str]] = deque(maxlen=window_size)
        self.max_repeat = max_repeat
        self.max_stagnant = max_stagnant
        self.stagnant_steps = 0
        self.last_state_hash: Optional[str] = None

    @staticmethod
    def _digest(payload: Any) -> str:
        raw = json.dumps(payload, sort_keys=True, ensure_ascii=False, default=str)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    def record(self, tool_name: str, tool_args: dict[str, Any], state_snapshot: Any) -> Optional[str]:
        """返回命中的死循环原因码；正常进展返回 None。"""
        action_fp = self._digest({"tool": tool_name, "args": tool_args})
        state_fp = self._digest(state_snapshot)
        self.window.append((action_fp, state_fp))

        # 1. 检测完全相同的 (action, state) 在滑动窗口内反复出现
        matches = sum(1 for item in self.window if item == (action_fp, state_fp))
        if matches >= self.max_repeat:
            return f"REPEATED_ACTION_STATE(count={matches}, tool={tool_name})"

        # 2. 检测周期为 2 或 3 的往返震荡（如 A -> B -> A -> B）
        items = list(self.window)
        for period in (2, 3):
            if len(items) >= period * 2 and items[-period:] == items[-period * 2 : -period]:
                return f"OSCILLATION_LOOP(period={period})"

        # 3. 检测连续多步工具执行但外部状态哈希毫无变化（空转）
        if self.last_state_hash == state_fp:
            self.stagnant_steps += 1
            if self.stagnant_steps >= self.max_stagnant:
                return f"STATE_STAGNATION(steps={self.stagnant_steps})"
        else:
            self.stagnant_steps = 0
            self.last_state_hash = state_fp

        return None
```

将其挂载进轻量状态机（参见 [从零构建轻量级 Agent 框架](/articles/build-lightweight-agent-framework/)）的每步 `post_tool_hook` 后，一旦触发非 `None` 原因码，控制器立刻冻结当前工具执行、保存检查点并升级处理策略（例如强制注入“禁止重复上述动作”的系统提示，或直接转交人工审批），并把事件上报至可观测链路（见 [Agent 可观测性与调试](/articles/agent-observability-debugging/)）。

## 六、上线验收检查清单

- 是否把 `max_steps`、`max_cost_usd` 与 `max_wall_seconds` 设为外部配置而非硬编码常量？
- 工具副作用是否有幂等键保护，防止 Loop 重试引发重复写入？
- 停止条件是否由外部独立测试或业务不变量裁决，而非模型口头输出 `"DONE"`？
- 每次触发 `DOOM_LOOP` 或 `COST_CAP` 时是否落盘完整轨迹用于后续离线回归？

---

## 常见问题 (FAQ)

### Q1: 既然新一代旗舰模型推理能力越来越强，还需要外层 Loop Engineering 吗？
需要。更强的模型提高了单步准确率 $p$，但在长链路（20–50 步）、真实外部噪声与可逆/不可逆副作用面前，没有局部验证、死循环检测与四维预算熔断的裸循环仍会因概率乘积衰减和偶发卡死烧穿账单。

### Q2: 滑动窗口死循环检测会不会误杀合法的轮询操作（例如等待构建完成）？
会，如果直接把无参数 `check_build_status` 当成普通动作计入 `STATE_STAGNATION`。正确做法是对**显式声明为幂等轮询的工具**单独设置指数退避轮询槽位与最长等待上限，仅对变更型或查询型决策动作启用严格指纹去重。

### Q3: 在 30 步长任务里，提高单步准确率 `p` 和加确定性局部验证器哪个 ROI 更高？
往往是**先加廉价确定性验证器**收益陡增：把无验证的 `p = 0.95` 直接提升到 `0.98` 需要换更贵数倍的旗舰模型，而在关键节点插入毫秒级 AST/单测/Schema 校验配合 2 次有界重试，即可将复合成功率从 `21.5%` 推升至 `70%+`，同时大幅压低整体延迟与成本。

### Q4: 发生 Doom-Loop 触发后，应该直接报错退出还是提示模型“换个思路”？
建议分两级处理：首次命中（如 `period=2`）先触发**一次受控纠偏升级**（注入已失败动作黑名单、可选切换更高推理预算模型或压缩上下文）；若第二次依然触发，立刻按 `DOOM_LOOP_ABORT` 硬熔断并保留检查点转交人工，禁止无限宽容重试。
