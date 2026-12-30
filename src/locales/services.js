// Verified, public work samples only. Marketplace links must be confirmed
// live and explicitly approved before adding them here.
export const marketplaceLinks = [
  { id: 'upwork', label: 'Upwork', href: 'https://www.upwork.com/services/product/development-it-a-targeted-fix-for-failing-python-or-go-tests-and-ci-2138090440368167099' },
];
export const primaryMarketplace = marketplaceLinks.find(link => link.id === 'upwork');

export const services = {
  en: {
    title: 'AI Backend & CI Repair Services | LLM Systems Architecture',
    description: 'Focused Python and Go bug fixes, CI repair, AI API reliability and inference diagnostics for software teams. Review public patches and test evidence.',
    eyebrow: 'INDEPENDENT SOFTWARE ENGINEERING',
    headline: 'Get your backend and CI working again.',
    intro: 'I help software teams reproduce failures, ship focused fixes and verify them with regression tests. My focus is Python, Go, AI APIs and LLM serving infrastructure.',
    primary: 'Book a repair on Upwork',
    briefCta: 'What to prepare',
    secondary: 'See the evidence',
    proofSignals: ['Small, reviewable patches', 'Reproducible tests', 'Clear acceptance criteria'],
    offersHeading: 'Choose a starting scope',
    offersIntro: 'Choose a fixed-price Upwork package for one repository. We agree on the exact failure, access requirements and acceptance criteria before starting.',
    offers: [
      { name: 'Root cause diagnosis', price: '$99', duration: '3 days', summary: 'One reproducible failure', points: ['Reproduce the issue', 'Identify the root cause', 'Deliver a written report and repair plan'], note: 'Diagnosis only; no code patch.' },
      { name: 'One scoped repair', price: '$249', duration: '5 days', summary: 'One backend or CI issue', points: ['Focused source-code patch', 'Regression test and before/after evidence', 'One revision for agreed scope'], note: 'Best starting point for a concrete bug.', featured: true },
      { name: 'Expanded repair', price: '$499', duration: '8 days', summary: 'Up to two related failures', points: ['Fixes in the same repository', 'Targeted regression coverage and evidence', 'One revision for agreed scope'], note: 'For closely related failures.' }
    ],
    scopeNote: 'These packages do not include production deployment or merging into your main branch. Hardware or paid inference tests, broader refactoring and new features need a separate scope.',
    specialtiesHeading: 'Problems I can help with',
    specialties: [
      { title: 'Backend & CI', desc: 'Failing tests, API regressions, flaky CI, concurrency issues and dependency or configuration failures.' },
      { title: 'LLM APIs & agents', desc: 'Streaming responses, tool calls, structured output, retries, gateway routing and evaluation correctness.' },
      { title: 'Inference diagnostics', desc: 'vLLM and SGLang serving, GPU capacity planning, cache behavior and latency/throughput measurement. Scope separately for your environment.' }
    ],
    proofHeading: 'Public work, not just a skill list',
    proofIntro: 'These are open-source engineering examples, not marketplace client reviews or claims of production results. Each links to its patch and reported validation.',
    evidence: [
      {
        name: 'GPUStack',
        status: 'Merged upstream',
        merged: true,
        title: 'Keep fallback traffic out of primary routes',
        desc: 'Fixed gateway destination grouping so a fallback model does not receive healthy primary traffic.',
        validation: '27 route-grouping tests and 133 fallback/load-balancing tests reported passing; no new dependencies.',
        href: 'https://github.com/gpustack/gpustack/pull/7387',
        linkText: 'Review merged PR #7387'
      },
      {
        name: 'Airoute',
        status: 'Merged in own repository',
        merged: true,
        title: 'Make task polling and pagination reliable',
        desc: 'Persisted video-task state for independent API keys and applied model authorization before history pagination.',
        validation: 'Three reproducible regressions passed after the fix; the PR also records Go tests, 943 frontend tests and a frontend build.',
        href: 'https://github.com/ifnodoraemon/airoute/pull/49',
        linkText: 'Review merged PR #49'
      },
      {
        name: 'agent-bench',
        status: 'Draft PR',
        title: 'Count incomplete streams correctly',
        desc: 'Proposed a fix that stops incomplete SSE responses being counted as successes and distinguishes missing cache metrics from zero.',
        validation: 'Nine focused performance regressions reported passing with a local mock HTTP/SSE service. Not a production inference benchmark.',
        href: 'https://github.com/ifnodoraemon/agent-bench/pull/1',
        linkText: 'Review draft PR #1'
      },
      {
        name: 'openDataAnalysis',
        status: 'Draft PR',
        title: 'Harden ClickHouse connector behavior',
        desc: 'Proposed isolation of a shared-config test race and safer redirect handling and SQL identifier validation.',
        validation: 'The PR reports 19 Go test packages passing with race detection. No production database or customer data was used.',
        href: 'https://github.com/ifnodoraemon/openDataAnalysis/pull/1',
        linkText: 'Review draft PR #1'
      }
    ],
    notesHeading: 'Technical notes',
    notesIntro: 'Selected articles for a closer look at my approach to diagnosis and measurement.',
    notes: [
      { title: 'vLLM production serving', slug: 'vllm-serving-guide', desc: 'Serving configuration, deployment and performance tradeoffs.' },
      { title: 'Inference SLO, goodput and capacity planning', slug: 'llm-inference-slo-goodput-capacity-planning', desc: 'How to size GPU capacity against latency targets rather than peak throughput.' },
      { title: 'Agent tool use and function calling', slug: 'advanced-agent-tool-use-and-function-calling', desc: 'Tool execution, reliability and structured interface design.' }
    ],
    requestHeading: 'Start with a small, reproducible task',
    requestIntro: 'A short brief is enough to evaluate fit. Before sending code, agree on an authorized environment and the data-handling constraints.',
    requestItems: ['The repository language and stack', 'A redacted error or failed test', 'How to reproduce the issue, including relevant commands', 'What passing looks like, deadline and budget', 'Whether AI-assisted processing is allowed and any security constraints'],
    workflowHeading: 'How the work is delivered',
    workflow: ['Agree on scope and reproduce the failure.', 'Prepare the smallest suitable patch, when included in the scope.', 'Return the change, test output and a short handoff report.'],
    dataNote: 'Please do not send credentials, private data or source code in an initial inquiry. AI-assisted tools may be used only with your permission and subject to your confidentiality and data-location requirements.',
    platformNote: 'If you found me on Upwork, Fiverr or Freelancer, please keep messages, contracts and payment on that platform.',
    directCta: 'Email about an independently sourced project',
    marketplaceHeading: 'Order through Upwork',
    bioCta: 'Read the engineering background'
  },
  zh: {
    title: '面向海外团队的 AI 后端与 CI 修复服务 | 智算架构志',
    description: '面向海外软件团队的 Python、Go 故障修复、CI 修复、AI API 可靠性与推理诊断。查看开源补丁和测试证据。',
    eyebrow: '面向海外客户 · 独立软件工程服务',
    headline: '让后端和 CI 恢复正常。',
    intro: '我帮助海外软件团队复现故障、提供范围明确的代码修复，并用回归测试验证。主要关注 Python、Go、AI API 和大模型推理基础设施。',
    primary: '通过 Upwork 预约修复',
    briefCta: '项目需求准备',
    secondary: '查看真实证据',
    proofSignals: ['小范围、可审查的补丁', '可复现测试', '明确验收标准'],
    offersHeading: '从一个明确范围开始',
    offersIntro: '可在 Upwork 选择面向海外团队、同一代码仓库的固定价服务。在开始前确认故障、访问权限与验收标准。',
    offers: [
      { name: '根因诊断', price: '$99', duration: '3 天', summary: '一个可复现故障', points: ['复现问题', '定位根因', '交付诊断报告与修复方案'], note: '仅诊断，不含代码补丁。' },
      { name: '单项修复', price: '$249', duration: '5 天', summary: '一个后端或 CI 问题', points: ['范围明确的源代码补丁', '回归测试及修复前后证据', '约定范围内一次修改'], note: '适合从具体故障开始。', featured: true },
      { name: '扩展修复', price: '$499', duration: '8 天', summary: '最多两个关联故障', points: ['同一代码仓库内修复', '针对性回归测试与证据', '约定范围内一次修改'], note: '用于彼此关联的故障。' }
    ],
    scopeNote: '不包含生产部署或直接合并至主分支。硬件、付费推理测试、大范围重构及新功能需另行确定范围。',
    specialtiesHeading: '可以协助解决的问题',
    specialties: [
      { title: '后端与 CI', desc: '测试失败、API 回归、CI 不稳定、并发问题及依赖或配置问题。' },
      { title: '大模型 API 与 Agent', desc: '流式响应、工具调用、结构化输出、重试、网关路由与评测正确性。' },
      { title: '推理诊断', desc: 'vLLM、SGLang 服务，GPU 容量规划，缓存行为及延迟/吞吐测量。根据具体环境另行确定范围。' }
    ],
    proofHeading: '开源实证，而非技能清单',
    proofIntro: '这些是开源工程案例，不是平台客户评价或生产效果承诺。链接均指向公开补丁与其记录的验证结果。',
    evidence: [
      { name: 'GPUStack', status: '已合并至上游', merged: true, title: '避免主路由误发至回退目标', desc: '修复网关目标分组，避免回退模型收到健康状态下的主路由请求。', validation: 'PR 记录 27 项路由分组测试和 133 项回退/负载均衡测试通过；没有增加依赖。', href: 'https://github.com/gpustack/gpustack/pull/7387', linkText: '查看已合并 PR #7387' },
      { name: 'Airoute', status: '自有仓库已合并', merged: true, title: '修复任务轮询与授权分页', desc: '持久化独立 API Key 对应的视频任务状态，并先应用模型权限再分页。', validation: '三个新增复现回归在修复后通过，PR 还记录了 Go 测试、943 项前端测试和前端构建。', href: 'https://github.com/ifnodoraemon/airoute/pull/49', linkText: '查看已合并 PR #49' },
      { name: 'agent-bench', status: '草稿 PR', title: '正确统计未完成的流式响应', desc: '提出修复：不再把中断的 SSE 响应计作成功，区分缓存指标缺失和真正零命中。', validation: 'PR 记录 9 项针对性性能统计回归通过，使用本地模拟 HTTP/SSE 服务；不是生产推理测试。', href: 'https://github.com/ifnodoraemon/agent-bench/pull/1', linkText: '查看草稿 PR #1' },
      { name: 'openDataAnalysis', status: '草稿 PR', title: '加强 ClickHouse 连接器行为', desc: '提出修复：隔离共享配置测试中的竞态，改进重定向和 SQL 标识符校验。', validation: 'PR 记录 19 个 Go 测试包在竞态检测下通过；未使用生产数据库或客户数据。', href: 'https://github.com/ifnodoraemon/openDataAnalysis/pull/1', linkText: '查看草稿 PR #1' }
    ],
    notesHeading: '技术笔记',
    notesIntro: '以下文章展示我的诊断思路及测量方法。',
    notes: [
      { title: 'vLLM 生产部署', slug: 'vllm-serving-guide', desc: '服务配置、部署及性能权衡。' },
      { title: '推理 SLO、Goodput 与容量规划', slug: 'llm-inference-slo-goodput-capacity-planning', desc: '按延迟目标而非峰值吞吐计算 GPU 资源。' },
      { title: 'Agent 工具使用与函数调用', slug: 'advanced-agent-tool-use-and-function-calling', desc: '工具执行、可靠性与结构化接口设计。' }
    ],
    requestHeading: '先从一个可复现的小任务开始',
    requestIntro: '一份简短需求即可初步评估是否合适。发送代码前，先明确授权环境和数据处理要求。',
    requestItems: ['仓库语言和技术栈', '脱敏错误日志或失败测试', '复现问题的命令与步骤', '通过标准、期限及预算', '是否允许 AI 辅助及安全限制'],
    workflowHeading: '工作交付方式',
    workflow: ['确定范围并复现故障。', '若约定包含修复，提供最小合适补丁。', '交付变更、测试输出与简短交接说明。'],
    dataNote: '请勿在首次咨询中发送凭证、私密数据或源代码。仅在明确授权并满足保密、数据存放地等约束时使用 AI 辅助工具。',
    platformNote: '如果你通过 Upwork、Fiverr 或 Freelancer 找到我，请在相应平台内完成沟通、签约及支付。',
    directCta: '邮件咨询独立来源的海外项目',
    marketplaceHeading: '在 Upwork 下单',
    bioCta: '查看工程技术背景'
  }
};
