---
title: "为什么你的 Agent 总在原地死循环？从写好提示词到管住 Loop"
slug: loop-engineering
date: 2026-06-28
tag: 循环工程
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 2
description: "写过 ReAct 循环的人都踩过死循环烧钱和假装完成的坑。用大白话拆解四层分工、为什么 30 步长任务不加本地检查必崩，以及一套能直接跑的死循环检测器。"
updated: 2026-12-29
---

## 周五启动的 Agent，周一烧光了额度

每个写过 ReAct 循环的工程师，多半都遇到过这种让人血压升高的现场：

周五下班前，你放了一个自动修 Bug 的 Agent 去跑任务，忘了加熔断。周一早上打开日志一看，它在 A 和 B 两种改法之间来回横跳了 140 轮——改过去单测红了，改回来还是红的——最后任务一行没修好，API 账单先烧穿了。

问题出哪儿了？模型本身未必傻，是你把一个**裸 `while` 循环**直接丢进了真实环境。这篇文章不跟你堆名词，就讲清楚一件事：**怎么用四层简单的防护，把爱发疯的 Agent 循环管住。**

---

## 一、从“写好一句话”到“外层盯梢兜底”

把这两年大家折腾 Agent 的经验扒开看，其实就是从里往外套了四层壳：

```mermaid
flowchart TB
    subgraph L4["Loop 层 (外层盯梢: 限步数 / 抓死循环 / 定死结束条件)"]
        subgraph L3["Harness 层 (手脚护栏: 沙箱 / 工具权限 / 防重复写)"]
            subgraph L2["Context 层 (管好内存: 别乱塞日志 / 保住缓存 / 做摘要)"]
                subgraph L1["Prompt 层 (写清指令: 你是谁 / 别干嘛 / 啥格式)"]
                end
            end
        end
    end
    L4 -->|"退出码 / 状态快照 / 花费"| OUT["明确收场 (真完成 / 转人工 / 硬中止)"]
```

用大白话翻一下这四层各自管什么：

| 层级 | 大白话职责 | 不管这层会怎样 | 延伸阅读 |
|------|------|------|------|
| **Prompt 层** | 把话讲明白 | 模型理解跑偏、JSON 格式乱飞 | [提示工程指南](/articles/prompt-engineering-guide/) |
| **Context 层** | 把窗口当内存管 | 报错日志撑爆上下文、缓存全失效 | [Context Engineering 实战](/articles/context-engineering-guide/) |
| **Harness 层** | 给工具戴上手铐 | 删错文件、重复退款、容器关不掉 | [Agent 环境缩放与复位](/articles/environment-scaling-agent-guide/) |
| **Loop 层** | 在外面盯着它收工 | **死循环、越改越偏、烧穿预算、假装完成** | 本文核心 |

---

## 二、算一笔吓人的账：为什么 30 步长任务不加检查几乎必崩？

很多人觉得：“我用的是顶级模型，每一步成功率都有 `95%`，够稳了吧？”

把 30 步串起来乘一遍就笑不出来了：

$$P_{\text{chain}} = p^T$$

- 只走 **5 步**：$0.95^5 \approx 77.4\%$，看着还行；
- 走到 **15 步**：$0.95^{15} \approx 46.3\%$，一半概率翻车；
- 走到 **30 步**：$0.95^{30} \approx 21.5\%$——**每五个任务就挂四个**。

原因很简单：一旦中间某一步写坏了个文件，或者冒出一个错误假设，后面每一步都在错地基上盖楼，没人喊停的话它自己爬不出来。

怎么扭转这笔账？**别等 30 步全跑完再看结果，在每一步后面挂个便宜又客观的检查器**（比如 `ast.parse`、类型检查、单元测试、JSON 校验）。一旦这步出错，拦下来让它盯着真报错重来最多 $k$ 次。

假设检查器能拦住 $r$ 比例的错，重来一次有 $p'$ 概率修好，那这一步的实际通过率就变成了：

$$p_{\text{eff}} = p + (1 - p)\cdot r \cdot \left[1 - (1 - p')^k\right]$$

代几个接地气的数进去看看：单步原成功率 `p = 0.95`，检查器拦住 `r = 95%` 的错，最多允许重来 `k = 2` 次，每次重来有 `p' = 60%` 把握改对：

$$p_{\text{eff}} = 0.95 + 0.05 \times 0.95 \times (1 - 0.4^2) = 0.95 + 0.0399 \approx 0.9899$$

再算 30 步总成功率：**`0.9899^30 ≈ 73.7%`**。没换更贵的模型，只是每步多跑了几毫秒本地检查、给两次改错机会，成功率直接从 **`21.5%` 翻到了 `73.7%`**。

---

## 三、裸 ReAct 循环最爱犯的四个毛病

1. **原地打转（Doom Loop）**：拿一模一样的参数反复调同一个工具，或者在改法 A 和改法 B 之间来回切。
2. **干着干着跑偏（Goal Drift）**：本来让你修一个登录接口报错，第 8 步顺手看到个警告，第 12 步开始重构整个日志库，最后正事全忘了。
3. **账单失控（Budget Runaway）**：上游接口返回 `429` 或异常，外层没设死花费上限，它就抱着 100K 上下文一遍遍重发。
4. **提前开香槟（Premature Victory）**：跑了个空测试套件看到 `exit_code == 0`，或者模型嘴上说一句 `"已全部修复"`，流程就直接放行了。

---

## 四、给循环装上五道保险

写生产级 Agent 循环时，别把停止逻辑藏在提示词里，直接写成代码里的五道硬关卡：

1. **四维硬上限**：配置文件里写死 `max_steps`、`max_wall_seconds`、`max_total_tokens`、`max_cost_usd`。碰任何一条，立刻停机。
2. **真检查才准收工**：模型说“我改好了”不算数，只有独立单测或业务校验脚本返回通过，才标为完成。
3. **滑动窗口抓死循环**：记下最近十几步“调了什么工具+参数”和“外部环境变成了啥样”，一旦重复或来回震荡，当场抓现行。
4. **失败分层处理**：第 1 次失败就把精简后的真实报错喂回去重试；连续 2 次毫无进展，换个视角做检查或回滚到上一个好检查点（见 [Agent 反思与自我修正](/articles/agent-reflection-self-correction/)）。
5. **死也要死明白**：中止时绝不静默吞错，统一吐出明确退出码（`STEP_BUDGET`、`DOOM_LOOP`、`COST_CAP`、`VERIFIER_REJECT`、`HUMAN_ESCALATION`）和最后现场快照，方便事后复盘。

---

## 五、能直接抄走用的死循环检测器（Python）

下面这段代码不依赖任何第三方库，同时能抓三种原地空转：**同一招反复使**、**A→B→A→B 来回横跳**、以及**连续干了好几步但环境一点没变**：

```python
from collections import deque
import hashlib
import json
from typing import Any, Optional

class DoomLoopDetector:
    """盯住最近几步的动作和环境哈希，抓死循环与原地空转。"""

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
        """撞上死循环时返回原因字符串，正常推进返回 None。"""
        action_fp = self._digest({"tool": tool_name, "args": tool_args})
        state_fp = self._digest(state_snapshot)
        self.window.append((action_fp, state_fp))

        # 1. 一模一样的动作 + 一模一样的状态反复出现
        matches = sum(1 for item in self.window if item == (action_fp, state_fp))
        if matches >= self.max_repeat:
            return f"REPEATED_ACTION_STATE(count={matches}, tool={tool_name})"

        # 2. 周期为 2 或 3 的来回震荡（比如 A -> B -> A -> B）
        items = list(self.window)
        for period in (2, 3):
            if len(items) >= period * 2 and items[-period:] == items[-period * 2 : -period]:
                return f"OSCILLATION_LOOP(period={period})"

        # 3. 连续几步都在调工具，但外部状态哈希一点没动
        if self.last_state_hash == state_fp:
            self.stagnant_steps += 1
            if self.stagnant_steps >= self.max_stagnant:
                return f"STATE_STAGNATION(steps={self.stagnant_steps})"
        else:
            self.stagnant_steps = 0
            self.last_state_hash = state_fp

        return None
```

把它挂进状态机（见 [从零写轻量级 Agent 框架](/articles/build-lightweight-agent-framework/)）的每步工具调用后面。一旦返回了非 `None` 原因，先停下来存档并把事件报进监控链路（见 [Agent 可观测性与调试](/articles/agent-observability-debugging/)），再决定是提醒模型“别试这招了”还是直接喊人接手。

---

## 六、上线前花两分钟核对这四件事

- `max_steps`、`max_cost_usd`、`max_wall_seconds` 是不是放在外部配置里，随时能调？
- 会改库、发消息、花钱的工具，重试时是不是带了防重复执行的唯一键？
- 判定任务“真完成”的是外部测试脚本，还是模型自己说了句 `"DONE"`？
- 每次因为 `DOOM_LOOP` 或 `COST_CAP` 中止，有没有把现场轨迹存下来供下周复盘？

---

## 常见问题 (FAQ)

### Q1: 现在模型都这么聪明了，还需要外面套这些死循环检测和预算限制吗？
需要。强模型只是把单步成功率 `p` 往上抬了一截，遇到 20–50 步长任务和抽风的外部接口，没有局部检查、抓死循环和花费封顶，早晚还是会碰上那一次“一夜烧光额度”的倒霉夜晚。

### Q2: 这个检测器会不会把正常等 CI 构建的轮询误杀掉？
会，如果你直接把 `check_build_status` 算进空转计数里。正确做法是把**只读轮询工具**单独拎出来，给它一套带退避和超时上限的等待逻辑，别混进变更型和决策型动作的指纹窗口里。

### Q3: 30 步的任务，先砸钱换更贵旗舰模型，还是先加本地检查脚本？
先加本地检查脚本，性价比高得多。把裸成功率从 `0.95` 硬拉到 `0.98` 得换贵几倍的模型；而在关键步骤后加个几毫秒的语法/单测/Schema 检查，给两次重试，就能把整链成功率从 **`21.5%` 拉到 `73.7%`**。

### Q4: 抓到死循环以后，直接报错退出好，还是再劝模型换个思路？
分两档最合适：第一次抓到（比如 `period=2` 横跳）先给一次“换条路”的机会——把刚失败过的动作列进黑名单提醒它，或者切一档更强的模型；要是第二次又撞回来，立刻按 `DOOM_LOOP` 硬中止、保留现场转人工，别无限宽容。
