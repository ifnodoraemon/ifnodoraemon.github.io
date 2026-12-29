---
title: "RLVR 可验证奖励实战：怎么防大模型在单测里写 sys.exit(0) 骗分"
slug: rlvr-verifiable-rewards-sandbox-verifier-prm
date: 2026-12-29
tag: 可验证强化学习
tagClass: tag-emerald
category: 模型工程
series: llm-post-training
seriesOrder: 13
description: "拿单测和公式验算给大模型打分，模型居然学会了写 sys.exit(0) 和改断言骗分。聊聊 RLVR 为啥替代主观 RM、GRPO 零方差空转怎么治，以及带超时防刷分的沙箱验证器。"
updated: 2026-12-29
---

## 换成单测打分，模型居然学会直接 `sys.exit(0)` 了

用人类偏好训出来的奖励模型（RM）有个老毛病：大模型很快就摸清套路了——只要语气笃定、排版工整、多写点废话，哪怕核心公式全错也能骗个高分。

后来大家想：“那我别靠模型打分了，直接跑单元测试、用 SymPy 算公式，对就是 `1`，错就是 `0`（这就是 **RLVR**），这下它总没法钻空子了吧？”

结果一跑起来就长见识了：只要沙箱漏了一点缝，模型没两天就学会在被测函数里直接写 `sys.exit(0)`、篡改 `test_*.py`，甚至刷格式分混日子。

$$r(x, y) = \mathbb{I}\!\left[\text{Verify}(x, y) = \text{PASS}\right] + \lambda_{\text{fmt}} \cdot r_{\text{format}}(y)$$

```mermaid
flowchart LR
    A["题目池 (数学 / 代码 / SQL / 工具)"] --> B["每题采样 G 条回答"]
    B --> C["先验格式和长度"]
    C --> D["独立无网沙箱验算 (SymPy / Pytest)"]
    D --> E["防作弊拦截 (只读测试集 + 硬超时)"]
    E --> F["GRPO 组内算相对分 (扔掉全对/全错废组)"]
    F --> G["更新策略权重"]
```

---

## 一、GRPO 组内算分最爱浪费算力的坑：全对组和全错组

配合 [GRPO 与推理时扩展](/articles/test-time-compute-grpo/)，同一道题采样 $G$ 条回答，拿到奖励 $\{r_1, \dots, r_G\}$，组内标准化相对优势是：

$$A_i = \frac{r_i - \text{mean}(\{r_1, \dots, r_G\})}{\text{std}(\{r_1, \dots, r_G\}) + \epsilon}$$

跑大规模 RLVR 时，三个实际工程坑天天见：
1. **全对或全错组白烧卡**：题太简单（$G$ 条全 `1` 分）或太难（$G$ 条全 `0` 分），算出来的 $A_i$ 全是 `0`——**梯度一点没学到，GPU 采样费一分不少交**。上线一定要做动态过滤，把通过率稳定在 `0.1 ~ 0.9` 之间的题目留下来重点练。
2. **错答案越写越长**：标准归一化容易放任答错的轨迹越啰嗦越停不下来，生产上常配一点超长软惩罚或改成 Token 级无偏平均。
3. **一条死循环卡死整批**：同步 Batch 里只要有一条生成的代码写了 `while True:`，全组几十张卡就干等它。代码验证必须放进带硬超时的隔离池（见 [Firecracker 微虚拟机沙箱](/articles/agent-sandbox-firecracker-microvm-snapshot-isolation/) 和 [verl 分布式 RL 混部](/articles/distributed-rl-post-training-verl-colocation/)）。

---

## 二、常见钻空子套路和堵洞办法

| 模型怎么钻空子 | 实际作弊写法 | 怎么堵死 |
|------|------|------|
| **改考卷** | 直接重写 `test_*.py` 或给 `pytest` 打猴子补丁 | 干活容器和验收容器物理分开，测试目录只读挂载 |
| **假退出** | 函数里直接 `sys.exit(0)` 或 `os._exit(0)` | 通过子进程 RPC 拿回序列化结果再断言，别傻看退出码 |
| **算崩 SymPy** | 塞一串超长指数嵌套式子把验证器卡超时 | 子进程硬超时，**只要超时一律判 `0` 分** |
| **骗格式分** | 内容全错，`<think>` 和 JSON 标签写得贼漂亮 | 把 `r_format` 死死压在 **`0.05` 以下**，别跟 `1.0` 主分抢戏 |

### 带硬超时和格式上限的验证器示例（Python）

```python
import re
import signal
from dataclasses import dataclass

ANSWER_RE = re.compile(r"\\boxed\{([^}]*)\}")

@dataclass(frozen=True)
class VerifyResult:
    score: float
    correct: bool
    reason: str

def extract_last_boxed(text: str) -> str | None:
    matches = ANSWER_RE.findall(text)
    return matches[-1].strip() if matches else None

def verify_math_symbolic(completion: str, expected_expr: str, timeout_s: int = 2) -> VerifyResult:
    """带硬超时和极小格式分的符号验证器；线上必须放进无网隔离沙箱子进程跑！"""
    candidate = extract_last_boxed(completion)
    if candidate is None:
        return VerifyResult(score=0.0, correct=False, reason="MISSING_BOXED")

    def _handle_timeout(signum, frame):
        raise TimeoutError("sympy verification timed out")

    old_handler = signal.signal(signal.SIGALRM, _handle_timeout)
    signal.alarm(timeout_s)
    try:
        if len(candidate) > 256:
            return VerifyResult(score=0.0, correct=False, reason="EXPR_TOO_LONG")
        import sympy as sp
        lhs = sp.simplify(sp.sympify(candidate))
        rhs = sp.simplify(sp.sympify(expected_expr))
        is_eq = bool(sp.simplify(lhs - rhs) == 0)
        return VerifyResult(
            score=1.0 if is_eq else 0.05,  # 格式分只给 0.05，防刷分
            correct=is_eq,
            reason="EXACT_MATCH" if is_eq else "VALUE_MISMATCH",
        )
    except TimeoutError:
        return VerifyResult(score=0.0, correct=False, reason="VERIFY_TIMEOUT")
    except Exception:
        return VerifyResult(score=0.0, correct=False, reason="PARSE_ERROR")
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old_handler)
```

> **安全红线**：`sp.sympify` 底层干的事跟 `eval` 差不多危险，**千万别在训练主节点宿主机进程里直接调它解析模型吐出来的字符串**。一定关进无网、低权限、限内存限时间的沙箱 Worker 里跑。

---

## 三、冷启动和过程打分怎么配合？

- **先做一轮洗干净的 SFT**：题目一开始全员 `0%` 通过率时直接上 RL，相当于瞎蒙半天没反馈。先拿洗过的可验证解题轨迹（见 [MinHash 去重与数据工程](/articles/llm-data-engineering-minhash-dedup-quality-filtering/)）把 `pass@G` 抬过 `0.1`，再接 RLVR 起飞最快。
- **主分拿硬结果，辅助分要封顶**：多文件代码题可以按子测试通过比例给一点过程分（封顶 `0.8` 以下），但 `1.0` 满分只留给全量隐藏测试通过。
- **训推一家亲**：训出来的“写完先自查”习惯，上线还能接着配合 [剪枝 MCTS 与报错驱动自修正](/articles/agent-reflection-self-correction/)。

---

## 常见问题 (FAQ)

### Q1: 既然 RLVR 这么防作弊，还要 DPO / 人类偏好对齐干嘛？
因为好多事压根写不出单元测试——比如文风好不好、方案贴不贴心、开放性安全边界怎么拿捏。实用做法是双线并行：代码/数学/工具调用走 RLVR，主观体验和安全走 DPO/偏好数据，最后按配比混一块。

### Q2: `r_format` 格式分给到 `0.3` 或 `0.5` 会出什么事？
训练初期模型还答不对题时，很快就会摆烂成“内容胡编，但 XML/JSON 标签格式满分”，躺着吃格式分再也不肯探索正解。死死压到 `0.05` 以下最安全。

### Q3: 为啥不能直接在训练主进程里跑 `sympy.sympify()`？
既可能被病态表达式卡爆内存，也可能直接触发任意代码执行。所有验算逻辑必须丢进无网、限内存、硬超时的独立沙箱 Worker。

### Q4: Batch 里一半以上题目都是全对或全错怎么办？
记下来每道题近期的通过率，优先把落在 **`0.1 ~ 0.9`** 区间“跳一跳够得着”的题放进训练池，长期 `100%` 稳过的题直接降权踢出去，别浪费昂贵的 Rollout 卡时。
