# 说人话写作规范（Human-Engineer Voice）

撰写或重构任何中英文技术文章时，对标站内标杆章节（如 `pagedattention-memory-virtualization.md`、`ai-history-choices.md`、`network-fundamentals-bits-cables-hubs-switches-mac-arp.md`），读起来必须像一位有实战经验的工程师在白板前给同行讲清楚问题，而不是念 PPT 或抄论文摘要：

1. **痛点现场开篇（Scene Before Definition）**
   - 严禁第一段就背定义或写“本文将系统梳理…的工程边界”。
   - 必须从一个真实踩坑现场、一笔反直觉的账或一条具体报错开场，30 秒内让读者明白“不搞懂这件事会怎么翻车”。

2. **砍掉装门面的伪公式（No Decorative Math）**
   - 严禁用花体字母把普通配置项或流程包装成“五元组 $\mathcal{L}=(\dots)$”或“七元组 $\mathcal{M}=(\dots)$”。
   - 只保留真正用来算账（显存字节、带宽延迟、成本）或揭示非线性规律（串联错误衰减、Roofline、LSH 碰撞率）的公式，且每个公式后必须紧跟具体数字算一遍账。

3. **禁用 PPT 黑话与 80 字翻译腔长定语（Plain Verbs Over Noun Stacks）**
   - 禁用“范式 / 赋能 / 外推 / 预算包络 / 控制面外推 / 视角隔离与证据落地 / 单位经济模型 / 心智模型 / 阻抗失配 / 正交演进 / 锚点”等抽象名词堆砌。
   - 中文单句尽量控制在 50 字以内，多用短句与具体动词（怎么崩的、怎么拦住、怎么算账）。

4. **先讲人话直觉，再给硬核机制与代码（Intuition → Mechanism → Code）**
   - 遇到硬核术语（如 `BGMV/SGMV`、`Transactional Outbox`、`PFC Deadlock`、`DRA ResourceSlice`），先用一句接地气的系统类比说透本质，再给出精确架构图与可运行代码，绝不阉割技术深度。

5. **英文版采用直接利落的一线工程博客口吻（Direct Engineering English）**
   - 对标 Cloudflare / Fly.io 工程博客：主动语态、短句直给，剔除空洞学术套话（如 *"paradigm shift"*、*"orthogonally"*、*"holistic"*）。
