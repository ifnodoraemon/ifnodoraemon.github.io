---
title: Context Engineering 实战指南：把上下文窗口当 RAM 管理
slug: context-engineering-guide
date: 2026-06-15
tag: 上下文工程
tagClass: tag-purple
category: AI Agent
series: ai-agent
seriesOrder: 5
description: 2026 年最火的新概念，从 Prompt Engineering 进化到 Context Engineering。详解如何通过 Write/Select/Compress/Isolate 四大策略管理上下文窗口，解决长对话遗忘、幻觉与上下文污染。
extraTags:
  - Context Engineering
  - Memory Management
  - RAG
---

在 2026 年的今天，单纯依靠基础的 [Prompt Engineering（提示工程）](/articles/prompt-engineering-guide/) 已经不足以支撑生产级别的 AI Agent 应用。当开发者面对几千到十万 token 甚至更长的上下文窗口时，最常见的问题不再是“模型不懂我的指令”，而是**长对话遗忘、上下文污染（Context Poisoning）以及随之而来的严重幻觉**。

为了解决这一问题，业界提出了一个核心理念：**Context Engineering（上下文工程）**。它的核心思想是：**不要把上下文窗口当作一个无限塞东西的垃圾桶，而是要把它当作 Agent 的工作内存（RAM）来严格管理。**

本文将深入探讨 Context Engineering 的四大核心策略：**Write（外部化写入）**、**Select（精准检索）**、**Compress（动态压缩）** 和 **Isolate（上下文隔离）**。

## 为什么需要 Context Engineering？

以前，我们习惯于把所有可能的背景资料、全量历史对话和冗长的指导规则都塞给 LLM。这种 "Naive Accumulation（天真累加）" 的方式在短任务中有效，但在长生命周期的 Agent 任务中会面临三个致命问题：

1. **信噪比（SNR）断崖式下跌**：模型在数百页的文档中寻找关键信息的成本急剧增加，注意力被无关内容分散（Context Distraction）。
2. **前后矛盾与上下文污染**：早期的尝试失败记录、被废弃的思考过程如果依然留在上下文中，会极大地干扰模型后续的判断。
3. **成本与延迟失控**：每增加 1K token，不仅 API 费用成倍增长，首字响应延迟（TTFT）也会显著增加。

把上下文看作 RAM，意味着我们需要像操作系统管理内存一样，只把**当前执行帧最需要的“高信噪比”数据**加载到上下文中。

## 四大核心策略：W-S-C-I 框架

### 1. Write：外部化存储，释放 RAM

在长时任务中，Agent 会产生大量的中间数据（例如：下载的临时文件内容、某次 API 调用的百兆级 JSON 响应、长篇的分析草稿）。

**实践原则：**
- **不要将原始大数据直接注入对话历史。**
- 让 Agent 通过工具将数据**写入外部存储**（数据库、文件系统、或者专门的 Long-term Memory 服务），并只在当前上下文中保留数据的**引用 ID 或简短摘要**。

**示例模式：**
当 Agent 调用 `fetch_user_activity_logs(user_id)` 时，如果返回包含一万条日志，工具层面应该将日志保存为 `/tmp/logs_user_X.json`，并向 Agent 返回 `{"status": "success", "file_path": "/tmp/logs_user_X.json", "summary": "Found 10k logs, covers Jan to Jun"}`。如果 Agent 后续需要具体数据，可以调用另一个工具 `query_json_file(file_path, jsonpath)`。

### 2. Select：精准检索，按需加载

这是对传统 [RAG（检索增强生成）](/articles/rag-in-practice/) 概念在 Agent 运行时的延伸。Select 策略要求 Agent 主动去拉取执行当前步骤所必需的信息。

**实践原则：**
- **Tiered Retrieval（分层检索）**：将知识库分级。一级是硬编码在 System Prompt 中的核心规则；二级是通过快速向量检索获得的任务指南；三级是 Agent 主动调用的深度搜索工具。
- 保证拉取到的内容格式高度结构化（例如 Markdown 格式，带有清晰的 H2 标题），以帮助模型更好地分配注意力（Attention）。

### 3. Compress：动态压缩，淘汰冗余状态

类似于操作系统的垃圾回收，Agent 的上下文也需要定期清理。长时间的交互会产生大量的闲聊、中间确认和报错重试的痕迹。

**实践原则：**
- **Rolling Window & Summarization（滚动窗口与总结）**：当对话轮次超过设定阈值，触发一个后台任务，将前 N 轮对话交给一个小模型（如 Gemini 3.1 Flash-Lite）进行提炼，生成一个 `Current State & Goals Summary`，用这段几百 token 的总结替换掉数千 token 的原始对话日志。
- **Squashing Tool Calls（折叠工具调用）**：如果 Agent 为了解决一个 bug 连续调用了 10 次报错的终端命令，最终在第 11 次成功了。在后续的上下文中，应该把前 10 次失败的细节折叠为一条："*Failed 10 times due to syntax errors, ultimately resolved by doing X.*"

### 4. Isolate：上下文隔离，防火墙机制

在复杂任务中，Agent 经常需要身兼数职（例如：既要规划任务，又要写代码，还要审查代码）。如果让这些角色的上下文混杂在一起，极易出现**Context Clash（上下文冲突）**。

**实践原则：**
- **Sub-Agent 模式**：当你需要执行一个容易产生大量噪音的子任务时，应该唤起一个新的 Sub-Agent 实例（全新的干净上下文，甚至不同的 System Prompt）。
- 主 Agent 仅向 Sub-Agent 传递明确的指令和有限的上下文；Sub-Agent 执行完毕后，仅向主 Agent 返回结果报告，而将其冗杂的思考过程丢弃。这种架构不仅降低了成本，更极大地提升了稳定性。

## 总结：从 Prompt 到 Architecture

Context Engineering 标志着 AI 应用开发从“玄学的提示词微调”走向了“严谨的信息架构设计”。

在 2026 年，优秀的 Agent 开发者也是优秀的 **Context 架构师**。记住：**最好的上下文不是包含了一切，而是只包含了恰到好处的关键线索。** 通过 W-S-C-I（写入、检索、压缩、隔离）四大策略管理你的 Agent RAM，你将能够构建出真正适应长周期、复杂场景的生产级 AI 系统。

---

## 常见问题 (FAQ)

### Q1: Context Engineering（上下文工程）与传统的 Prompt Engineering（提示工程）有什么本质区别？
Prompt Engineering 聚焦于单次请求中指令词句的表达优化（如角色设定、Few-Shot 示例构造，详见 [大模型提示工程实践指南](/articles/prompt-engineering-guide/)）；而 Context Engineering 关注系统运行时全生命周期的信息流架构，将上下文视为有限的工作内存，负责动态调度、外部持久化、状态压缩与隔离，两者是从“指令调优”向“系统工程”的范式跃迁。

### Q2: 当 Agent 面临海量背景信息与长对话轮次时，如何防止上下文溢出与信噪比退化？
不能盲目依赖模型标称的百万 Token 窗口，应严格遵循 W-S-C-I 框架中的写入与检索策略。将长文本和中间执行产物交由外部存储与 [RAG 检索增强架构](/articles/rag-in-practice/) 按需切片拉取，同时限制单次加载的上下文长度，彻底规避“迷失在中间（Lost in the Middle）”与上下文污染。

### Q3: 什么时候应该使用子智能体（Sub-Agent）隔离上下文，而不是在单次会话中滚动压缩？
当某个子任务会产生大量高噪声中间产物（如大规模日志扫描、多轮编译排错或独立代码审查），或者需要截然不同的角色职责边界时，滚动摘要仍可能残留上下文冲突（Context Clash）。此时应按 Isolate 策略拉起具备独立干净上下文的 Sub-Agent 执行子任务，仅将最终结构化结论汇回主 Agent（分层记忆协同详见 [AI Agent 记忆系统设计](/articles/agent-memory-architecture/)）。
