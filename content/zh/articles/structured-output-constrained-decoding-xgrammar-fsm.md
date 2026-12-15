---
title: "结构化输出与约束解码内核剖析：从 Outlines 状态机、XGrammar 下推自动机到投机采样协同"
slug: structured-output-constrained-decoding-xgrammar-fsm
date: 2026-12-12
tag: 约束解码
tagClass: tag-purple
category: 推理系统
series: llm-inference
seriesOrder: 13
description: "深入 BPE 子词词表与字节级语法的对齐难题，拆解 Outlines 正则 FSM 状态爆炸、XGrammar 下推自动机自适应掩码缓存、CPU-GPU 异步重叠及 EAGLE-3/MTP 投机解码协同。"
featured: true
featuredStats:
  - label: 核心自动机
    value: FSM vs XGrammar PDA
  - label: 掩码生成耗时
    value: < 40 μs / Step
  - label: 128K 词表位图
    value: 15.66 KiB / Req
extraTags:
  - XGrammar
  - Constrained Decoding
  - Structured Outputs
  - Pushdown Automaton
  - Speculative Decoding
---

> [!NOTE] 核心速览 (TL;DR)
> - **打破词表与语法的阻抗失配**：Llama-3（$\lvert V \rvert = 128,256$）与 Qwen2.5（$\lvert V \rvert = 152,064$）的 BPE 子词常跨越多个语法终结符或截断 UTF-8 码点；若每步对全词表执行朴素语法扫描，单请求 CPU 耗时高达 **15–50 ms**，直接淹没 **5–15 ms** 的 GPU 解码前向。
> - **从 Outlines DFA 到 XGrammar PDA**：正则 DFA 无法原生表达递归 CFG（如嵌套 JSON `$ref`）且在多工具 Schema 上极易状态爆炸；XGrammar 借助 **字节级 PDA + 词表字符前缀树**，将 **大于 99%** 的上下文无关 Token 预编译进 **自适应掩码缓存（Adaptive Token Mask Cache）**，运行期仅动态校验 **不足 1%** 的弹栈 Token，把单步掩码耗时压至 **`< 40 μs`**。
> - **系统级零开销闭环与投机协同**：采用紧凑 `int32` 位图（128K 词表仅 **`15.66 KiB / Req`**，比 FP32 掩码压缩 32 倍）、GPU Warp 合并访存就地内核、SGLang / vLLM V1 异步 CPU-GPU 重叠调度，并打通 [EAGLE-3 / MTP 投机采样](/articles/speculative-decoding-eagle-guide/) 的 `GrammarMatcher.rollback()` 回退与确定性跳步（Jump-Forward）。

## 一、 词元化与形式语法的阻抗失配：为什么结构化输出是内核级难题？

在多步自治 [Agent 工具调用与函数编排](/articles/advanced-agent-tool-use-and-function-calling/) 中，依赖“Prompt 提示 + 应用层 `json.loads()` 重试”会遭遇严酷的**可靠性复利崩塌**。设自由生成单次 JSON 合法率为 $p$，串联 $N$ 步工具调用的端到端零解析失败概率为 $P_{\text{e2e}}(N) = p^{N}$：即便强指令微调模型达到 $p = 0.985$，12 步工作流的成功率也会跌至 $0.985^{12} \approx 83.4\%$，30 步长链路更骤降至 $0.985^{30} \approx 63.5\%$。更致命的是，将解析报错注入对话历史重试会破坏 KV Cache 前缀连续性，触发高昂的重复 Prefill 并放大 P99 尾延迟。因此，生产引擎必须在每步采样前直接将非法 Token 的 Logits 就地置为 $-\infty$，在数学上锁定 $p = 1.000$（$1.0^{N} = 1.0$）。

### 1.1 BPE 子词词表 vs. 字节级形式语法的双重错位

传统编译器按字符或词法单元步进，而现代 LLM（Llama-3 $\lvert V \rvert = 128,256$、Qwen2.5 $\lvert V \rvert = 152,064$）基于 Byte-Level BPE 输出变长子词，引发两类对齐难题：

1. **跨终结符（Cross-Terminal）合并**：BPE 按共现频次合并字节，完全无视语法边界。诸如 `"},"items":[`、`": "`、`true}`、`")\n` 等高频单 Token，在 1 步解码内即可连续闭合字符串、弹出内层 JSON 对象、消费逗号与新键名并压入新数组，传统词法器根本无法直接校验。
2. **UTF-8 多字节码点截断**：Byte-Level BPE 常将 3 字节中文（如 `中` = `0xE4 0xB8 0xAD`）或 4 字节 Emoji 拆成 `[0xE4, 0xB8]` 与 `[0xAD]` 两个相邻 Token。若自动机基于 Unicode 字符工作，半截码点会被解码为非法替换符 `U+FFFD` 从而误杀合法中文。因此，**约束自动机必须原生工作在字节级（Byte-Level），并内置 RFC 3629 UTF-8 状态转移表**。

### 1.2 朴素逐词扫描的 CPU 延迟灾难

假设解码步 $t$ 对全词表逐一运行通用解析器试探：取 $\lvert V \rvert = 128,256$，平均字节长度 $\bar{l} \approx 4.5\text{ B}$，单请求单步需执行约 $\lvert V \rvert \times \bar{l} \approx 5.77 \times 10^{5}$ 次字节状态转移。即便在 C++ 中每次转移（含栈拷贝与 Cache 缺失）仅耗 `30–80 ns`，单请求掩码耗时也高达 **`17.3–46.2 ms`**（并发场景常见 **`15–50 ms`**）。这直接盖过了 H100/B200 上仅 **`5–15 ms`** 的 GPU 单步前向（TPOT），在 `Batch = 64` 下彻底摧毁连续批处理吞吐。

---

## 二、 两代自动机演进：Outlines 正则 DFA vs. XGrammar 字节级 PDA

围绕“微秒级生成 128K+ 词表精确掩码”，业界演化出 **Outlines 正则 DFA**、**XGrammar 字节级 PDA** 与 **`llguidance` 惰性 Earley 解析器**三大路线：

| 架构维度 | 第一代：`Outlines` (Regex DFA) | 第二代：`XGrammar` (Byte-Level PDA) | 演进路线：`llguidance` (Earley + Regex Derivatives) |
| :--- | :--- | :--- | :--- |
| **Chomsky 表达力** | **Type-3 正则语言**；无法原生表达任意递归 CFG（嵌套 `$ref` / AST），需有界展开 | **Type-2 上下文无关文法 (CFG)**；原生支持任意递归 JSON Schema、EBNF 与代码语法 | **Type-2 通用 CFG + Lexer**；支持 Lark / EBNF / JSON Schema 及复杂歧义文法 |
| **词表索引机制** | 正则转最小化 DFA，离线预计算静态表 `dfa_state -> allowed_token_ids` | **字节级 PDA + 词表字符前缀树**；预编译 `>99%` 上下文无关 Token 入自适应缓存，运行期仅验 `<1%` 弹栈词 | 惰性构造正则导数 DFA，运行期在 Earley 项集上结合前缀树动态裁剪 |
| **冷启动编译耗时** | **百毫秒至数十秒**；多工具 `anyOf` 易触发 NFA$\to$DFA 子集构造指数爆炸 | **毫秒至数十毫秒**；按规则独立编译，无全局 DFA 爆炸，支持持久化缓存复用 | **近零冷启动（亚毫秒至数毫秒）**；惰性按需展开避免 upfront 停顿 |
| **内存占用** | 状态爆炸时膨胀至 **数百 MB 至 GB 级** | **数百 KB 至数 MB**；三态自适应编码压缩 **10×–100×** | **极低**；仅缓存实际触发的活跃导数状态 |
| **单步掩码延迟 (128K)** | 查表 $O(1)$，但历史 Python 列表转 Tensor 耗时达毫秒级 | **`< 40 μs / Step`**（紧凑 `int32` 位图直填） | **约 `40–60 μs / Step`**（极深歧义文法下略高） |
| **投机回退 (`rollback`)** | 支持（保存有限状态 ID） | **原生 $O(1)$ 支持**（持久化共享栈指针回滚） | **原生支持**（Earley 解析栈快照回溯） |

### 2.1 第一代 `Outlines` DFA：静态索引与其两大生产天花板

`Outlines` 将 JSON Schema 转为正则再最小化为 DFA，编译期对每个状态 $q$ 枚举词表构建 $\text{Index}[q] = \{v \in V \mid \delta^{*}(q, \text{bytes}(v)) \neq \emptyset\}$，运行期查表仅需 $O(1)$。但它在生产中面临两道硬天花板：
1. **无栈表达力边界**：正则自动机无法配对任意层级的递归嵌套（如含 `$defs` / `$ref` 的树形 Schema 或递归 SQL 子查询），只能强行限定最大深度展开，既损语义又倍增状态数。
2. **NFA $\to$ DFA 状态爆炸**：企业级 Agent 常挂载 30 个工具构成巨型 `anyOf` Union Schema，外加大量可选键与约束。子集构造法（最坏 $O(2^{\lvert Q \rvert})$）会引发数十秒编译停顿与数百 MB 内存膨胀，击穿线上 TTFT SLO。

### 2.2 第二代 `XGrammar`：字节级 PDA、词表前缀树与自适应掩码缓存

Tianqi Chen 与 MLC / CMU 团队在 MLSys 论文 *XGrammar* 中弃用了全局扁平 DFA，转而以**字节级下推自动机（PDA）**将每个非终结符编译为独立局部规则机，用显式调用栈消除全局状态爆炸并解锁完整 CFG 递归能力。

针对“PDA 调用栈组合无穷、无法直接按全栈缓存”的挑战，XGrammar 揭示了一条关键统计规律：**在任意栈顶规则位置 $f$ 上，全词表超过 99% 的 Token 的合法性完全不依赖栈底调用上下文（Context-Independent）**。编译期，XGrammar 将 128K 词表的原始字节建为**词表字符前缀树（Vocab Character Trie）**（共享前缀仅算一次转移，死分支整树剪枝），在栈底压入虚拟哨兵帧 `SENTINEL` 并从 `(SENTINEL, f)` 执行一次剪枝 DFS，精确拆分出三类集合：

- **上下文无关接受集 $V_{\text{acc}}(f)$**：全部字节停留在当前规则 $f$ 内且未触碰 `SENTINEL`，无论栈底嵌套多少层皆无条件合法；
- **上下文无关拒绝集 $V_{\text{rej}}(f)$**：在触碰 `SENTINEL` 前即触发非法字节（或违背规则 Follow-Set），无条件非法；
- **上下文相关弹栈集 $V_{\text{unc}}(f)$**：中途闭合规则 $f$ 并弹出至 `SENTINEL`（如 `}`、`]}`, `",`、`")\n`）。这类 Token 在真实词表中**不足 `1%`**，运行期仅对这几十至数百个候选结合真实持久化 PDA 栈动态校验。

为压缩缓存体积，XGrammar 依据 $k = \lvert V_{\text{acc}}(f) \rvert$ 与词表规模 $N = \lvert V \rvert$ 的基数密度构造**自适应 Token 掩码缓存（Adaptive Token Mask Cache）**：
- **允许列表（Allow-List）**：当 $k < N/32$（Llama-3 下 $< 4,008$）存 `int32` 合法 ID 数组（$4k$ B），适用于冒号、枚举、布尔值等窄位置；
- **拒绝列表（Reject-List）**：当 $N - k < N/32$ 存反向非法 ID 数组（$4(N-k)$ B），适用于自由 JSON 字符串内部（仅排除含未转义 `"`、`\` 与控制字节的少数词）；
- **稠密位图（Dense Bitset）**：其余区间存完整 $4\lceil N/32 \rceil$ B 位图。

结合不可变父指针共享的**持久化栈（Persistent Stack）**，XGrammar 将缓存体积压缩 10×–100×，并将单步掩码耗时压入 **`< 40 μs`**。

```mermaid
flowchart TB
    subgraph CompilePhase["编译期 (Compile-Time, Schema 级持久化缓存)"]
        direction TB
        C1["JSON Schema / EBNF 文法"] --> C2["GrammarCompiler 编译字节级 PDA 规则"]
        V1["128K BPE 词表原始字节"] --> V2["构建词表字符前缀树 (Vocab Char Trie)"]
        C2 --> C3["SENTINEL 哨兵 + Trie 剪枝 DFS"]
        V2 --> C3
        C3 --> C4["上下文无关集 (大于 99% 词表)<br/>Adaptive Token Mask Cache<br/>Allow-List / Reject-List / Dense Bitset"]
        C3 --> C5["上下文相关弹栈集 (小于 1% 词表)<br/>如 '}', ']}', 'items:[' 候选 ID"]
    end

    subgraph DecodePhase["解码期 (Decode-Time, 小于 40 us / Step)"]
        direction TB
        D1["GrammarMatcher 持久化 PDA 栈"] --> D2["读取栈顶规则帧 f_top"]
        D2 --> D3["高速拷贝/散射上下文无关缓存"]
        C4 -.->|"O(1) 查表"| D3
        D2 --> D4["仅对小于 1% 弹栈候选执行真实 PDA 校验"]
        C5 -.->|"极小集合"| D4
        D3 --> D5["按位 OR 生成紧凑 int32 Bitmask<br/>(128K 词表 = 4,008 words = 15.66 KiB)"]
        D4 --> D5
    end
```

---

## 三、 紧凑 int32 位图、GPU 融合掩码内核与零开销 CPU-GPU 异步重叠

### 3.1 位图内存账本与 PCIe 带宽核算

每个 Token 的合法性仅需 1 bit。将 32 个连续 Token 打包进 1 个 `int32` 字，每请求字数为 $W = \lceil \lvert V \rvert / 32 \rceil$：

| 掩码格式 | 单 Token 位数 | Llama-3 ($\lvert V \rvert = 128,256$) 单请求 | Llama-3 `Batch = 256` 总流量 | Qwen2.5 ($\lvert V \rvert = 152,064$) 单请求 | PCIe Gen5 x16 有效 DMA (`Batch=256`, ~52 GB/s) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`float32` 偏置** | 32 bits | `501.00 KiB` (`513,024 B`) | `125.25 MiB` (`131.33 MB`) | `594.00 KiB` | `~2,526 μs` (`2.53 ms`) |
| **`uint8` / `bool`** | 8 bits | `125.25 KiB` (`128,256 B`) | `31.31 MiB` (`32.83 MB`) | `148.50 KiB` | `~631 μs` |
| **紧凑 `int32` 位图** | **1 bit** | **`15.66 KiB` (`16,032 B`, 4,008 words)** | **`3.91 MiB` (`4.10 MB`)** | **`18.56 KiB` (4,752 words)** | **`< 80 μs` (约 `78.8 μs`)** |

相比 `float32` 掩码，紧凑 `int32` 位图将内存占用与 H2D 传输量直接压缩 **32 倍**；即便 `Batch = 256` 满载，整批位图仅 `3.91 MiB`（`4.10 MB`），经 Pinned Memory 异步 DMA 不足 `80 μs` 即可落入 GPU HBM，且可常驻 H100 `50 MB` L2 Cache。

### 3.2 GPU Warp 合并访存就地 Logit 位图掩码内核

位图到达 GPU 后，切忌先解包为 `bool` 张量再 `masked_fill_()`，否则会白白浪费刚省下的显存带宽（详见 [GPU 算子编程与 Triton 融合内核实践](/articles/gpu-kernel-engineering-cuda-warp-triton-fused-ops/)）。GPU 的 32 线程 Warp 与 32-bit `int32` 位图天然对齐：同一 Warp 的 32 个 Lane 共享同一次 `bitmask[b, tid >> 5]` 读取，仅需一条位运算 `((word >> (tid & 31)) & 1) == 0` 即可对非法坐标就地写入 `-inf`（跳过全 `1` 合法词以节省 HBM 写带宽）：

```python
import torch
import triton
import triton.language as tl


@triton.jit
def apply_token_bitmask_inplace_kernel(
    logits_ptr,          # [B, vocab_size], FP16 / BF16 / FP32
    bitmask_ptr,         # [B, ceil(vocab_size / 32)], int32
    vocab_size: tl.constexpr,
    logits_row_stride,
    bitmask_row_stride,
    BLOCK_SIZE: tl.constexpr,  # 须为 32 的倍数，如 1024
):
    b_id = tl.program_id(axis=0)
    offs = tl.program_id(axis=1) * BLOCK_SIZE + tl.arange(0, BLOCK_SIZE)
    in_bounds = offs < vocab_size

    # 32 个连续 token_id 共享同一个 int32 位图字，Warp 内天然合并访存
    word = tl.load(
        bitmask_ptr + b_id * bitmask_row_stride + (offs >> 5),
        mask=in_bounds,
        other=0,
    )
    disallowed = ((word >> (offs & 31)) & 1) == 0
    tl.store(
        logits_ptr + b_id * logits_row_stride + offs,
        float("-inf"),
        mask=in_bounds & disallowed,
    )


def apply_bitmask_triton(logits: torch.Tensor, bitmask: torch.Tensor) -> None:
    B, V = logits.shape
    grid = (B, triton.cdiv(V, 1024))
    apply_token_bitmask_inplace_kernel[grid](
        logits, bitmask, vocab_size=V,
        logits_row_stride=logits.stride(0),
        bitmask_row_stride=bitmask.stride(0),
        BLOCK_SIZE=1024,
    )
```

在 H100 上，对 `Batch = 256, vocab = 128,256` 的 BF16 Logits 执行该内核仅耗 **`20–35 μs`**，且静态 Grid 形状可原生纳入 **CUDA Graph** 捕获。

### 3.3 零开销 CPU-GPU 异步重叠（SGLang Overlap Scheduler & vLLM V1）

即使单请求位图仅需 `35 μs`，在 `Batch = 256` 下若放在采样前同步阻塞，依然会在每步砸出 `1+ ms` 气泡。现代引擎（见 [SGLang 与 vLLM 架构对比](/articles/sglang-vs-vllm-architecture/) 及 [推理引擎核心调度剖析](/articles/inference-engines-core-architecture-internals/)）利用了一个本质事实：**Step $t+1$ 的语法位图仅依赖 Step $t$ 的采样 Token，与 Step $t+1$ 的 Transformer 前向毫无依赖**。

因此，SGLang Overlap Scheduler 与 vLLM V1 在 Step $t$ 采样结束后立即发射 Step $t+1$ 的 GPU 前向（`5–15 ms`），同时异步 D2H 传回 `1 KiB` 的 `token_ids(t)`，由 CPU 多线程池在 GPU 前向阴影内并行跑完 `accept_token` + `fill_next_token_bitmask`（8 核约 `1.0 ms`），再通过独立 Copy Stream 异步 DMA（`< 80 μs`）把位图提前送入 HBM，令 GPU 采样前 `StreamWaitEvent` 真正零等待：

```mermaid
sequenceDiagram
    participant CPU as "CPU Grammar Pool (8 Threads)"
    participant Copy as "CUDA H2D/D2H Copy Stream"
    participant GPU as "GPU Compute Stream (Transformer + Sampler)"

    Note over GPU: "Step t 完成采样, 产出 token_ids(t)"
    GPU->>Copy: "异步 D2H 拷贝 token_ids(t) (1 KiB)"
    activate GPU
    Note over GPU: "立即发射 Step t+1 Transformer Forward (8~12 ms, 零等待)"
    Copy->>CPU: "token_ids(t) 就绪"
    activate CPU
    Note over CPU: "并行 accept_token + fill_next_token_bitmask (~1.0 ms)"
    CPU->>Copy: "提交 Pinned Memory 紧凑位图 (3.91 MiB)"
    deactivate CPU
    activate Copy
    Note over Copy: "异步 H2D DMA (小于 80 us) + Record Event"
    Copy-->>GPU: "Event Signaled (已提前落入 HBM)"
    deactivate Copy
    Note over GPU: "lm_head 完成 -> StreamWaitEvent(0 us) -> Bitmask Kernel -> 采样"
    deactivate GPU
```

---

## 四、 约束解码 × 投机采样（EAGLE-3 / MTP）与确定性跳步协同

### 4.1 无语法引导草稿为何会让投机接受率崩塌？

在 [EAGLE-3 与 MTP 投机采样](/articles/speculative-decoding-eagle-guide/) 中，草稿 Token $x_k$ 的无损拒绝采样接受率为 $\alpha(x_k) = \min(1, p(x_k) / q(x_k))$。若仅对目标大模型应用语法掩码（$p_{\text{masked}}$）而放任草稿头输出无约束分布 $q_{\text{raw}}$，只要草稿在格式细节上发生微小漂移（多吐换行、猜错 Schema 字段顺序、夹带 Markdown 围栏），就会触发 $p_{\text{masked}}(x_k) = 0 \implies \alpha = 0$ 的硬拒绝，瞬间作废后续整条草稿链！

### 4.2 双侧同步掩码与 `GrammarMatcher.rollback(n_rejected)` 零拷贝回退

正确做法是**草稿与验证双侧施加严格一致的位图，并依托 PDA 持久化栈实现 $O(1)$ 状态回退**。一旦草稿头同步加载语法掩码，JSON 骨架键名与标点的条件熵大幅坍缩，平均接受长度 $\tau$ 反而高于自由文本：

1. **草稿步 $k = 1 \dots K$**：调用 `fill_next_token_bitmask()` 生成并缓存位图 $M_k$，就地屏蔽草稿 Logits $q_k$ 后采样合法 Token $x_k$，并试探调用 `matcher.accept_token(x_k)`；
2. **并行验证**：目标模型单次前向产出 $K+1$ 位 Logits，直接复用 $M_1 \dots M_K$（加尾部新位图 $M_{K+1}$）批量屏蔽，使 $p_{\text{masked}}$ 与 $q_{\text{masked}}$ 共享完全相同的合法支撑集 $\mathcal{S}_k \subseteq V$，严格维持无损等价性；
3. **验证结算与回退**：若前 $m$ 个草稿获批且产出奖励 Token $y_{\text{bonus}}$，则调用 **`matcher.rollback(K - m)`** 在 $O(1)$ 时间内回卷持久化历史游标（即使跨越嵌套 JSON 对象的压弹栈也能瞬间精确复原），再调用 `matcher.accept_token(y_bonus)`。

> [!TIP]
> **EAGLE-2/3 动态树（Tree Attention）与线性 MTP 的差异**：线性 MTP 只需线性回滚 `rollback(K - m)`；而 EAGLE-2/3 在单步展开数十个候选树节点，借助 XGrammar 持久化不可变栈，每个树节点分叉只需 $O(1)$ 复制父栈帧指针而非深拷贝整栈，验证确定胜出叶节点后直接切换活跃指针即可。

### 4.3 确定性跳步（Jump-Forward / Compressed FSM）与 KV Prefill 批量追赶

结构化输出中常有 30%–50% 的 Token 属于零熵强制骨架（如 `", "tool_call_id": "`）。SGLang 提出的 **Compressed FSM 与 Jump-Forward Decoding** 将状态图中出度为 1 的连续奇异边压缩为单次字符串跳转：自动机步入该边时直接注入全部 $L$ 个确定性 Token，跳过 $L$ 次显存带宽受限的串行 Decode（节省 `L × TPOT`）。由于注入 Token 尚未生成 KV Cache，调度器在下一轮把这 $L$ 个 Token 打包为**单次计算密集型迷你 Prefill（Extend Batch）**，仅搬运 1 次模型权重即补齐全部 KV（配合 RadixAttention 或 [分层前缀 KV 缓存](/articles/tiered-kv-cache-offloading-lmcache-mooncake-gds/) 还能跨请求复用公共骨架 KV）。工程落地须严防 **BPE 跨边界重分词偏移**：禁止直接把跳步字符拼到上一 Token 尾部重分词，以免合并产生新 Token 破坏既有 KV 前缀一致性。

---

## 五、 工程实战：XGrammar 接入、完整纯 Python PDA 引擎与三大生产深坑

### 5.1 核验版 `xgrammar` 核心 API 接入闭环

```python
import json
import torch
import xgrammar as xgr
from transformers import AutoConfig, AutoTokenizer

# 1. 启动期一次性构建 TokenizerInfo（内含词表前缀树）与多线程 Compiler
model_id = "meta-llama/Llama-3.1-8B-Instruct"
tokenizer = AutoTokenizer.from_pretrained(model_id)
config = AutoConfig.from_pretrained(model_id)
tokenizer_info = xgr.TokenizerInfo.from_huggingface(tokenizer, vocab_size=config.vocab_size)
compiler = xgr.GrammarCompiler(tokenizer_info, max_threads=8)

# 2. 编译 JSON Schema（注意：rationale 严格排在 verdict 之前！）
schema = {
    "type": "object",
    "properties": {
        "rationale": {"type": "string"},
        "verdict": {"type": "string", "enum": ["approve", "reject"]},
        "confidence": {"type": "number"},
    },
    "required": ["rationale", "verdict", "confidence"],
    "additionalProperties": False,
}
compiled_grammar = compiler.compile_json_schema(json.dumps(schema))

# 3. 初始化有状态 Matcher 与紧凑 int32 位图缓冲 (128256 -> [B, 4008] int32)
matcher = xgr.GrammarMatcher(compiled_grammar)
token_bitmask = xgr.allocate_token_bitmask(batch_size=1, vocab_size=tokenizer_info.vocab_size)


def decode_step(logits_gpu: torch.Tensor, seq_idx: int = 0) -> int:
    matcher.fill_next_token_bitmask(token_bitmask, seq_idx)
    bitmask_gpu = token_bitmask.to(logits_gpu.device, non_blocking=True)
    xgr.apply_token_bitmask_inplace(logits_gpu, bitmask_gpu)
    next_tid = int(torch.argmax(logits_gpu[seq_idx]).item())
    assert matcher.accept_token(next_tid)
    return next_tid


def on_spec_verify(m: xgr.GrammarMatcher, drafted: int, accepted: int, bonus: int) -> None:
    if drafted > accepted:
        m.rollback(drafted - accepted)
    assert m.accept_token(bonus)
```

### 5.2 零依赖可运行纯 Python 字节级 PDA + 自适应位图 + 投机回退参考引擎

以下代码仅依赖 Python 3 标准库（已实测通过），完整复现了 **词表字节前缀树**、**递归 JSON CFG 下推自动机（含 `FOLLOW` 剪枝）**、**三态自适应掩码缓存**、**紧凑 32-bit 位图就地屏蔽**、**跨终结符弹栈子词（`b'},"items":['`、`b'20]}'`）** 以及 **投机采样 `rollback(3)` 校验**：

```python
from __future__ import annotations
import json, math
from dataclasses import dataclass
from typing import Dict, List, Set, Tuple

Frame = Tuple[str, int]
Stack = Tuple[Frame, ...]
StateSet = Set[Stack]
FOLLOW_VAL = frozenset({",", "}", "]"})

class TrieNode:
    __slots__ = ("children", "token_ids")
    def __init__(self) -> None:
        self.children: Dict[int, TrieNode] = {}
        self.token_ids: List[int] = []

class VocabCharTrie:
    """将全部 BPE 子词的原始 UTF-8 字节构建为共享前缀树。"""
    def __init__(self, vocab: List[bytes]) -> None:
        self.vocab, self.vocab_size, self.root = vocab, len(vocab), TrieNode()
        for tid, raw in enumerate(vocab):
            if not raw:  # 跳过特殊控制 Token（如 EOS）
                continue
            node = self.root
            for b in raw:
                node = node.children.setdefault(b, TrieNode())
            node.token_ids.append(tid)

def _step_byte(stack: Stack, b: int) -> Tuple[StateSet, bool]:
    """字节级递归 JSON CFG PDA 单步转移，精确识别 SENTINEL 弹栈边界。"""
    ch, work, seen, nxt, hit_sentinel = chr(b), [stack], set(), set(), False
    while work:
        st = work.pop()
        if not st or st in seen:
            continue
        seen.add(st)
        (rule, pos), rest = st[-1], st[:-1]
        if rule == "__SENTINEL__":
            hit_sentinel = True
            continue

        def finish_rule() -> None:
            nonlocal hit_sentinel
            if rest and rest[-1][0] == "__SENTINEL__":
                hit_sentinel = True
            else:
                nxt.add(rest)

        if rule == "VALUE" and pos == 0:
            work.extend(rest + ((sub, 0),) for sub in ("OBJ", "ARR", "STR", "BOOL", "INT"))
        elif rule == "OBJ":
            if pos == 0 and ch == "{": nxt.add(rest + (("OBJ", 1),))
            elif pos == 1 and ch == "}": finish_rule()
            elif pos == 1: work.append(rest + (("OBJ", 2), ("PAIR", 0)))
            elif pos == 2 and ch == ",": nxt.add(rest + (("OBJ", 2), ("PAIR", 0)))
            elif pos == 2 and ch == "}": finish_rule()
        elif rule == "PAIR":
            if pos == 0: work.append(rest + (("PAIR", 1), ("STR", 0)))
            elif pos == 1 and ch == ":": nxt.add(rest + (("VALUE", 0),))
        elif rule == "ARR":
            if pos == 0 and ch == "[": nxt.add(rest + (("ARR", 1),))
            elif pos == 1 and ch == "]": finish_rule()
            elif pos == 1: work.append(rest + (("ARR", 2), ("VALUE", 0)))
            elif pos == 2 and ch == ",": nxt.add(rest + (("ARR", 2), ("VALUE", 0)))
            elif pos == 2 and ch == "]": finish_rule()
        elif rule == "STR":
            if pos == 0 and ch == '"': nxt.add(rest + (("STR", 1),))
            elif pos == 1 and ch == '"': finish_rule()
            elif pos == 1 and 0x20 <= b <= 0x7E and ch not in ('"', "\\"):
                nxt.add(rest + (("STR", 1),))
        elif rule == "BOOL":
            if pos == 0 and ch in ("t", "f"):
                nxt.add(rest + (("BOOL", 1 if ch == "t" else 11),))
            elif pos in (1, 2, 3) and ch == "true"[pos]:
                finish_rule() if pos == 3 else nxt.add(rest + (("BOOL", pos + 1),))
            elif pos in (11, 12, 13, 14) and ch == "false"[pos - 10]:
                finish_rule() if pos == 14 else nxt.add(rest + (("BOOL", pos + 1),))
        elif rule == "INT":
            if "0" <= ch <= "9": nxt.add(rest + (("INT", 1),))
            elif pos == 1 and ch in FOLLOW_VAL:
                if rest and rest[-1][0] == "__SENTINEL__": hit_sentinel = True
                elif rest: work.append(rest)  # 自定界整数把分隔符重放给父帧
    return nxt, hit_sentinel

def advance_byte(states: StateSet, b: int) -> Tuple[StateSet, bool]:
    out, any_s = set(), False
    for st in states:
        n, h = _step_byte(st, b)
        out.update(n); any_s |= h
    return out, any_s

def advance_token(states: StateSet, raw: bytes) -> StateSet:
    cur = states
    for b in raw:
        cur, _ = advance_byte(cur, b)
        if not cur: break
    return cur

@dataclass
class AdaptiveMaskEntry:
    encoding: str
    payload: List[int]
    ctx_dep_ids: List[int]
    bytes_used: int

class AdaptiveTokenMaskCache:
    """编译期 Trie 剪枝 DFS：拆分 >99% 上下文无关词与 <1% 弹栈上下文相关词。"""
    def __init__(self, trie: VocabCharTrie) -> None:
        self.trie, self.vocab_size = trie, trie.vocab_size
        self.num_words = (self.vocab_size + 31) // 32
        self.cache: Dict[Frame, AdaptiveMaskEntry] = {}

    def compile_frame(self, frame: Frame) -> AdaptiveMaskEntry:
        if frame in self.cache:
            return self.cache[frame]
        acc_ci, ctx_dep = [], []
        def dfs(node: TrieNode, states: StateSet, dep: bool) -> None:
            for tid in node.token_ids:
                if dep: ctx_dep.append(tid)
                elif states: acc_ci.append(tid)
            for b, child in node.children.items():
                if dep: dfs(child, set(), True)
                else:
                    nxt, hit = advance_byte(states, b)
                    if nxt or hit: dfs(child, nxt, hit)

        dfs(self.trie.root, {(("__SENTINEL__", 0), frame)}, False)
        thresh = self.vocab_size / 32.0
        if len(acc_ci) < thresh:
            entry = AdaptiveMaskEntry("allow_list", acc_ci, ctx_dep, 4 * (len(acc_ci) + len(ctx_dep)))
        elif self.vocab_size - len(acc_ci) < thresh:
            acc_set = set(acc_ci)
            rej = [t for t in range(self.vocab_size) if t not in acc_set]
            entry = AdaptiveMaskEntry("reject_list", rej, ctx_dep, 4 * (len(rej) + len(ctx_dep)))
        else:
            words = [0] * self.num_words
            for t in acc_ci: words[t >> 5] |= 1 << (t & 31)
            entry = AdaptiveMaskEntry("dense_bitmask", words, ctx_dep, 4 * (self.num_words + len(ctx_dep)))
        self.cache[frame] = entry
        return entry

class GrammarMatcher:
    def __init__(self, cache: AdaptiveTokenMaskCache, eos_id: int) -> None:
        self.cache, self.vocab = cache, cache.trie.vocab
        self.vocab_size, self.num_words, self.eos_id = cache.vocab_size, cache.num_words, eos_id
        self.states: StateSet = {(("OBJ", 0),)}
        self.history: List[StateSet] = [self.states]

    def fill_next_token_bitmask(self) -> Tuple[List[int], int]:
        bitmask, dyn_ids = [0] * self.num_words, set()
        for st in self.states:
            if not st:
                bitmask[self.eos_id >> 5] |= 1 << (self.eos_id & 31)
                continue
            e = self.cache.compile_frame(st[-1])
            if e.encoding == "allow_list":
                for t in e.payload: bitmask[t >> 5] |= 1 << (t & 31)
            elif e.encoding == "reject_list":
                tmp = [0xFFFFFFFF] * self.num_words
                for t in e.payload: tmp[t >> 5] &= ~(1 << (t & 31))
                for w in range(self.num_words): bitmask[w] |= tmp[w]
            else:
                for w in range(self.num_words): bitmask[w] |= e.payload[w]
            dyn_ids.update(e.ctx_dep_ids)
        for tid in dyn_ids:
            if advance_token(self.states, self.vocab[tid]):
                bitmask[tid >> 5] |= 1 << (tid & 31)
        if rem := self.vocab_size & 31:
            bitmask[-1] &= (1 << rem) - 1
        return bitmask, len(dyn_ids)

    def accept_token(self, tid: int) -> bool:
        if tid == self.eos_id and () in self.states:
            self.states = set(); self.history.append(self.states); return True
        nxt = advance_token(self.states, self.vocab[tid])
        if not nxt: return False
        self.states = nxt; self.history.append(self.states); return True

    def rollback(self, k: int) -> None:
        if k > 0:
            del self.history[-k:]
            self.states = self.history[-1]

def apply_bitmask_inplace(logits: List[float], bitmask: List[int]) -> None:
    for tid in range(len(logits)):
        if ((bitmask[tid >> 5] >> (tid & 31)) & 1) == 0:
            logits[tid] = -math.inf

if __name__ == "__main__":
    vocab = [
        b"", b"{", b"}", b"[", b"]", b":", b",", b'"',
        b'{"', b'tool":', b'"sql",', b'"meta":{"', b'ok":true',
        b'},"items":[', b'10', b'20]}', b'false', b'ok":false',
    ] + [f"w{i:04d}".encode("ascii") for i in range(1006)]  # |V| = 1024

    cache = AdaptiveTokenMaskCache(VocabCharTrie(vocab))
    matcher = GrammarMatcher(cache, eos_id=0)
    for fr in [("OBJ", 0), ("OBJ", 1), ("STR", 1), ("PAIR", 1), ("INT", 1)]:
        e = cache.compile_frame(fr)
        print(f"[Compile] {str(fr):<12} enc={e.encoding:<11} {e.bytes_used:>3}B  ctx_dep={len(e.ctx_dep_ids)}/1024")

    emitted = []
    for tid in [8, 9, 10, 11]:  # '{"', 'tool":', '"sql",', '"meta":{"'
        bm, _ = matcher.fill_next_token_bitmask()
        logits = [1.0] * len(vocab); apply_bitmask_inplace(logits, bm)
        assert not math.isinf(logits[tid]) and matcher.accept_token(tid)
        emitted.append(tid)

    # 投机草稿 K=3 在第 0 位被拒 -> O(1) rollback(3) 精准复原 PDA 栈
    saved = matcher.states.copy()
    for d_tid in [17, 13, 14]:  # 'ok":false', '},"items":[', '10'
        bm, _ = matcher.fill_next_token_bitmask()
        assert ((bm[d_tid >> 5] >> (d_tid & 31)) & 1) == 1 and matcher.accept_token(d_tid)
    matcher.rollback(3)
    assert matcher.states == saved
    print("[SpecDecode] Rolled back 3 rejected draft tokens -> exact PDA stack restored.")

    for tid in [12, 13, 14, 6, 15]:  # 'ok":true', '},"items":[', '10', ',', '20]}'
        bm, dyn = matcher.fill_next_token_bitmask()
        logits = [0.5] * len(vocab); apply_bitmask_inplace(logits, bm)
        assert not math.isinf(logits[tid]) and matcher.accept_token(tid)
        emitted.append(tid)
        print(f"[Decode] {vocab[tid]!r:<14} dynamic_ctx_dep={dyn}/1024")

    bm_end, _ = matcher.fill_next_token_bitmask()
    assert ((bm_end[0] >> 0) & 1) == 1 and matcher.accept_token(0)
    out = b"".join(vocab[t] for t in emitted).decode("utf-8")
    print(f"[Success] {out} -> parsed={json.loads(out)}")
```

实测运行输出清晰印证了三态自适应编码的压缩效果与 `< 1%` 动态验栈比例：

```text
[Compile] ('OBJ', 0)   enc=allow_list    8B  ctx_dep=0/1024
[Compile] ('OBJ', 1)   enc=allow_list   16B  ctx_dep=2/1024
[Compile] ('STR', 1)   enc=reject_list  68B  ctx_dep=8/1024
[Compile] ('PAIR', 1)  enc=allow_list    4B  ctx_dep=0/1024
[Compile] ('INT', 1)   enc=allow_list   24B  ctx_dep=5/1024
[SpecDecode] Rolled back 3 rejected draft tokens -> exact PDA stack restored.
[Decode] b'ok":true'    dynamic_ctx_dep=8/1024
[Decode] b'},"items":[' dynamic_ctx_dep=2/1024
[Decode] b'10'          dynamic_ctx_dep=2/1024
[Decode] b','           dynamic_ctx_dep=5/1024
[Decode] b'20]}'        dynamic_ctx_dep=4/1024
[Success] {"tool":"sql","meta":{"ok":true},"items":[10,20]} -> parsed={'tool': 'sql', 'meta': {'ok': True}, 'items': [10, 20]}
```

### 5.3 生产环境三大隐形深坑

1. **推理模型（`[think]...[/think]`）与全局 JSON Schema 对撞**：慢思考模型高度依赖 [测试时计算与思维链展开](/articles/reasoning-test-time-compute-inference-future/)。若从 Token 0 直接硬锁 JSON Schema，思考起始标签的 Logit 会被抹成 $-\infty$，强行切断推理过程导致复杂任务语义准确率暴跌 15%–40%。

> [!WARNING]
> **必须使用两阶段 `StructuralTag` / `--reasoning-parser` 切换**：在思考区间解除 JSON 约束，仅当引擎捕获闭合标签 `[/think]` 后再即时激活 XGrammar JSON Schema PDA！

```mermaid
stateDiagram-v2
    [*] --> Reasoning: "进入思考段 [think]"
    Reasoning --> Reasoning: "无约束自由推演 (释放思维链)"
    Reasoning --> Trigger: "命中闭合标记 [/think]"
    Trigger --> JsonPDA: "激活 XGrammar JSON PDA"
    JsonPDA --> JsonPDA: "每步 int32 Bitmask (小于 40 us)"
    JsonPDA --> [*]: "根对象闭合 -> 解锁 [EOS]"
```

2. **Schema 字段顺序引发的自回归概率畸变**：因果模型从左到右逐 Token 生成。若把 `"verdict": {"enum": ["approve", "reject"]}` 排在 `"rationale": {"type": "string"}` 之前，掩码会在模型尚未生成任何分析 Token 时就强行把概率重归一化到二选一，随后的 `"rationale"` 只能沦为“事后圆谎”。

> [!TIP]
> **黄金键序铁律**：在 `properties` 与 `required` 中永远将 `rationale` / `analysis` 排在 `verdict` / `tool_args` 之前，既保住自回归推理质量，又提升 Jump-Forward 跳步收益。

3. **无限空白循环与 `GrammarCompiler` 冷启动抖动**：标准 JSON 的 `\s*` 在高温或长上下文退化时容易陷入连续吐空格/换行的合法死循环直到耗尽 `max_tokens` 导致截断；同时大 Schema 同步首编译会刺穿 TTFT。生产中应开启紧凑空白模式（`any_whitespace=False` 或限定最大空白长度），并在服务 Readiness 就绪前对热点 Schema 批量预热 `GrammarCompiler` LRU 缓存。

---

## 常见问题 (FAQ)

### Q1: `XGrammar` 和 `llguidance` 在生产中应如何选型？

两者核心差异在**编译策略与文法通用性**。对于高并发、热点 Schema 可复用的 JSON 输出与企业级 Agent 工具调用，**`XGrammar`** 是 vLLM 与 SGLang 的默认主力，其自适应缓存配合异步重叠能稳定压在 `< 40 μs / Step`；若每条请求都在动态拼接完全不重复的复杂自定义 EBNF / Lark 文法且极度敏感于首次编译延迟，采用惰性正则导数与 Earley 解析的 **`llguidance`** 往往具备更平稳的冷启动 TTFT。

### Q2: 开启约束解码后为什么有时业务准确率反而下降？

绝大多数情况不是位图算法 Bug，而是两类分布偏移所致：一是**键序倒置或屏蔽了 `[think]` 思维链**，强迫模型未思先答；二是**过度压缩空白字符导致 BPE 分词路径偏离模型预训练分布**（如强行禁用高频 `": "` 迫使模型走罕见词元组合）。采用“先 `rationale` 后 `verdict`”、推理模型两阶段切换并贴合模型习惯的 JSON 格式即可彻底消除。

### Q3: 开启 EAGLE-3 / MTP 投机解码后，CPU 掩码生成会成为新瓶颈吗？

在合理复用位图的架构下不会。线性 $K$ 步投机只需在草稿阶段计算 $K$ 张位图并直接复用于目标并行验证，总 CPU 耗时仅百微秒级，远低于单次目标前向（`6–18 ms`）。但对超大并发下的宽推测树（如 60+ 节点），必须依赖持久化共享栈避免深拷贝，并按 CPU 核数动态限制树宽。

### Q4: 约束解码保证 100% 合法 JSON，应用层还需要解析兜底吗？

**仍然需要。** 约束解码仅在生成完整抵达 `[EOS]` 时保证语法合法。线上仍可能遭遇 **`max_tokens` 提前截断**（产生合法但不完整的 JSON 前缀），以及 CFG 无法表达的**跨字段业务语义约束**（如 `end_time > start_time`、外键存在性）。应用层需保留 `finish_reason == "stop"` 检查与轻量语义校验，而约束解码则帮你把 99% 的畸形格式重试彻底清零。
