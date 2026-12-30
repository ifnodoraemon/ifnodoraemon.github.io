#!/usr/bin/env node
/**
 * Build Articles — converts Markdown files to HTML pages
 *
 * Reads:   content/{zh,en}/articles/*.md
 * Outputs: articles/{slug}/index.html
 *          en/articles/{slug}/index.html
 *          .temp_build/public/{search-index,sitemap,feed,og/...}
 */

import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { marked } from 'marked';
import matter from 'gray-matter';
import markedKatex from './marked-katex.js';
import markedCjkCompat from './marked-cjk-compat.js';
import hljs from 'highlight.js';
import { renderStaticNav, renderStaticFooter } from './render-components.js';
import { extractMarkdownTargets } from './markdown-targets.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BUILD_OUT_DIR = path.join(ROOT, '.temp_build');
const PUBLIC_DIR = path.join(ROOT, 'public');
const SITE_URL = 'https://blog.llmgo.top';
const REQUIRED_FRONTMATTER = ['title', 'slug', 'date', 'tag', 'description'];
const STATIC_ROUTES = new Set([
  '/',
  '/about/',
  '/models/',
  '/projects/',
  '/services/',
  '/tools/',
  '/articles/',
  '/en/',
  '/en/about/',
  '/en/models/',
  '/en/projects/',
  '/en/services/',
  '/en/tools/',
  '/en/articles/',
]);

const zhLocales = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'locales', 'zh.json'), 'utf-8'));
const enLocales = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'locales', 'en.json'), 'utf-8'));

const SERIES_DEFINITIONS = {
  'llm-inference': {
    id: 'llm-inference',
    titleZh: '《大模型推理系统全栈：从算子内核、压缩加速到超节点部署》',
    titleEn: 'Full-Stack LLM Inference Systems: Kernels, Compression, and Supernode Serving',
    badgeZh: '推理系统专栏',
    badgeEn: 'Inference Systems Series',
    descZh: '以第一性原理贯通现代大模型推理全栈：从 GPU 驱动栈、Roofline 物理边界、PagedAttention 与连续批处理，深入 CUDA/Triton 融合算子、FlashAttention/FlashInfer、MLA 与 KDA/CSA 百万上下文缓存，再到 FP8/INT4 量化、EAGLE-3 投机解码、XGrammar 约束解码内核、MoE 专家并行、P/D 分离、LMCache/Mooncake 分层 KV 池化卸载、四大引擎源码与 DeepInfer 超节点生产落地。',
    descEn: 'First-principles mastery of full-stack LLM inference: GPU driver stacks, Roofline bounds, PagedAttention, continuous batching, CUDA/Triton fused kernels, FlashAttention/FlashInfer, MLA & KDA/CSA caches, FP8/INT4 quantization, EAGLE-3 speculative decoding, XGrammar constrained decoding, MoE EP, P/D disaggregation, LMCache/Mooncake tiered KV offloading, and multi-node production serving.',
    articles: [
      'nvidia-gpu-package-architecture',
      'inference-roofline-prefill-decode',
      'pagedattention-memory-virtualization',
      'continuous-batching-chunked-prefill-guide',
      'prefix-caching-radix-attention-internals',
      'gpu-kernel-engineering-cuda-warp-triton-fused-ops',
      'flashattention-flashinfer-kernel-evolution',
      'mha-gqa-mla-matrix-absorption-inference-engine',
      'kimi-kda-deepseek-mla-architecture',
      'quantization-precision-guide',
      'quantization-hands-on-guide',
      'speculative-decoding-eagle-guide',
      'structured-output-constrained-decoding-xgrammar-fsm',
      'moe-expert-parallelism-inference-engine',
      'pd-disaggregation-distributed-kv-cache',
      'tiered-kv-cache-offloading-lmcache-mooncake-gds',
      'inference-engines-core-architecture-internals',
      'sglang-vs-vllm-architecture',
      'vllm-serving-guide',
      'multi-lora-serving-slora-punica-bgmv-sgmv',
      'llm-inference-slo-goodput-capacity-planning',
      'deepseek-v4-kimi-k3-deployment-guide',
      'deepinfer-deepseek-recipe-architecture',
      'heterogeneous-npu-llm-serving-ascend-mindie-migration',
      'reasoning-test-time-compute-inference-future',
    ],
  },
  'llm-post-training': {
    id: 'llm-post-training',
    titleZh: '《大模型分布式训练、强化学习对齐与评估工程手册》',
    titleEn: 'Distributed LLM Training, RL Post-Training, and Evaluation Engineering',
    badgeZh: '训练与对齐专栏',
    badgeEn: 'Training & RL Series',
    descZh: '打通从基础对齐到万卡容错强化学习的模型工程闭环：涵盖提示词与多模态基线、企业级 RAG、SFT/LoRA 微调数学、ZeRO/FSDP2/TP/PP/CP 4D 分布式训练第一性原理、GRPO 算法推导、基于 verl 的训推混部与异步 Rollout、异步内存 Checkpoint 与 NCCL Flight Recorder/SDC 集群自愈，以及严谨的 Eval 门禁与前沿模型选型。',
    descEn: 'End-to-end model engineering from SFT to hyperscale fault-tolerant RL: prompting & multimodal baselines, enterprise RAG, LoRA/QLoRA fine-tuning, 4D distributed training (ZeRO/FSDP2, TP/SP, 1F1B/DualPipe, Context Parallelism), GRPO math, verl rollout-training colocation, async in-memory checkpointing & NCCL Flight Recorder / SDC fault tolerance, rigorous Evals, and frontier benchmarks.',
    articles: [
      'prompt-engineering-guide',
      'multimodal-guide',
      'rag-in-practice',
      'fine-tuning-guide',
      'llm-data-engineering-minhash-dedup-quality-filtering',
      'distributed-llm-training-4d-parallelism-zero-fsdp2-pp-cp',
      'test-time-compute-grpo',
      'rlvr-verifiable-rewards-sandbox-verifier-prm',
      'distributed-rl-post-training-verl-colocation',
      'fault-tolerant-llm-training-async-checkpoint-nccl-sdc',
      'llm-evaluation-guide',
      'model-comparison-2026',
      'domestic-llm-comparison-2026',
      'ai-trends-2026',
      'ai-history-choices',
    ],
  },
  'ai-agent': {
    id: 'ai-agent',
    titleZh: '《AI Agent 生产级架构师手册》',
    titleEn: 'The Production AI Agent Architect Handbook',
    badgeZh: 'AI Agent 架构师专栏',
    badgeEn: 'AI Agent Architect Series',
    descZh: '按架构师五阶路径系统掌握生产级 AI Agent：从 Loop 控制面演进、有限状态机与 MCTS 自修正，到 Context RAM 管理与分层记忆，再到 MCP/Skills 协议、Firecracker 微虚机毫秒级快照沙箱、间接提示注入与 CaMeL 污点安全防御、自研多智能体并发框架、CLI Coding Agent 与 Bubblewrap 本地受治理 Agent OS，最终落地 Environment Scaling 评估治理。',
    descEn: 'Progressive 5-stage handbook for production AI Agents: deterministic FSM control loops & MCTS reflection, Context Engineering & hierarchical memory, MCP/Skills protocols, sub-15ms Firecracker MicroVM sandboxes, indirect prompt-injection & CaMeL taint security, custom concurrent frameworks, CLI Coding Agents & Bubblewrap local governed Agent OS, and Environment Scaling.',
    articles: [
      'build-ai-agent',
      'loop-engineering',
      'agent-loop-state-machine',
      'agent-reflection-self-correction',
      'context-engineering-guide',
      'agent-memory-architecture',
      'mcp-guide',
      'skills-guide',
      'advanced-agent-tool-use-and-function-calling',
      'agent-sandbox-firecracker-microvm-snapshot-isolation',
      'agent-security-prompt-injection-mcp-permission-governance',
      'build-lightweight-agent-framework',
      'multi-agent-collaboration-and-concurrency',
      'browser-use-agent-architecture',
      'ai-coding-mastery',
      'cli-coding-agent-governed-agent-os-architecture',
      'agent-runtime-practices',
      'agent-orchestration-evals',
      'agent-observability-debugging',
      'environment-scaling-agent-guide',
    ],
  },
  'container-k8s': {
    id: 'container-k8s',
    titleZh: '《从 Docker 到 Kubernetes：云原生容器与 AI 智算编排指南》',
    titleEn: 'From Docker to Kubernetes: Cloud-Native & AI Inference Orchestration Handbook',
    badgeZh: '容器与 K8s 专栏',
    badgeEn: 'Container & K8s Series',
    descZh: '从底层内核直达云原生 AI 智算编排：剖析 Linux Namespace/cgroups v2、veth 网桥、SwarmKit Raft 与 K8s 控制面原理；深入 gRPC 平滑切流与本地 NVMe Fencing；进阶定制 Scheduling Framework Gang 插件、NRI/Kata 运行时与聚合 APIServer；最终会师 GPU Operator、LeaderWorkerSet 多机编排与 KV 缓存感知推理网关。',
    descEn: 'From Linux namespaces, cgroups v2, and K8s control-plane reconciliation to zero-downtime gRPC drains, local NVMe fencing, custom Gang Scheduling plugins, NRI/Kata runtimes, Aggregated APIServers, GPU Operator MIG, multi-node LeaderWorkerSet (LWS), and KV-cache-aware Inference Gateways.',
    articles: [
      'docker-internals-namespace-cgroups-overlayfs',
      'container-networking-veth-bridge-iptables',
      'docker-swarm-architecture-raft-routing-mesh',
      'k8s-control-plane-declarative-reconciliation',
      'k8s-networking-cni-cilium-ebpf-gateway-api',
      'k8s-storage-csi-statefulset-deep-dive',
      'k8s-application-networking-grpc-service-mesh-zero-downtime',
      'k8s-database-storage-local-nvme-tuning-fencing',
      'k8s-scheduling-framework-custom-plugin-gang-scheduling',
      'k8s-runtime-nri-kata-gvisor-kernel-tuning',
      'k8s-control-plane-hacking-aggregated-apiserver-apf-etcd',
      'k8s-operator-pattern-kubebuilder-crd',
      'k8s-gpu-operator-ai-inference-scheduling',
      'k8s-batch-scheduling-kueue-dra-gpu-topology',
      'k8s-ai-inference-gateway-lws-kv-cache-routing',
    ],
  },
  'computer-networking': {
    id: 'computer-networking',
    titleZh: '《深入浅出计算机网络：从以太网原理到万卡 InfiniBand 与超节点实战》',
    titleEn: 'Computer Networking Masterclass: Ethernet Principles to InfiniBand & NVL72 SuperPoDs',
    badgeZh: '计算机网络专栏',
    badgeEn: 'Networking Series',
    descZh: '零基础直通万卡智算与机柜级超节点：从电光信号、交换机 MAC/ARP、IP/CIDR 二进制推导、VLAN/NAT，到 DNS/Socket、TCP 状态机与 BBR/QUIC、Linux 内核 NAPI/XDP、数据中心 Leaf-Spine EVPN-VXLAN，最终登顶 RoCEv2 无损网络、纯血 InfiniBand 胖树/SHARP/NCCL 与 GB200 NVL72 铜缆/全光超节点集合通信。',
    descEn: 'Ground-zero to hyperscale AI fabrics: physical layer & MAC/ARP, bitwise IP/CIDR, VLAN/NAT, DNS/Sockets, TCP & BBR/QUIC, Linux NAPI/sk_buff/XDP, Leaf-Spine EVPN-VXLAN, lossless RoCEv2, InfiniBand NDR/XDR Fat-Trees & SHARP, and rack-scale GB200 NVL72 / optical SuperPoD NCCL collectives.',
    articles: [
      'network-fundamentals-bits-cables-hubs-switches-mac-arp',
      'ip-addressing-subnet-mask-cidr-default-gateway-routing',
      'enterprise-lan-vlan-8021q-dhcp-nat-port-forwarding',
      'transport-bridge-dns-sockets-ports-udp-vs-tcp',
      'network-layer-transport-layer-ip-routing-tcp-state-machine',
      'tcp-congestion-control-reno-cubic-bbr-quic-http3',
      'linux-kernel-networking-napi-ring-buffer-skbuff-xdp',
      'datacenter-network-clos-leaf-spine-bgp-evpn-vxlan',
      'rdma-kernel-bypass-zero-copy-queue-pair-rocev2-lossless',
      'lossless-ethernet-rocev2-dcqcn-pfc-deadlock-uec',
      'infiniband-architecture-hardware-rates-credit-flow-subnet-manager',
      'infiniband-fat-tree-rail-optimized-topology-adaptive-routing-sharp',
      'infiniband-production-deployment-opensm-ofed-nccl-tuning',
      'rack-scale-superpod-nvl72-nccl-collectives',
    ],
  },
};

marked.setOptions({
  gfm: true,
  breaks: false,
});

const renderer = new marked.Renderer();
renderer.code = function ({ text, lang }) {
  if (lang === 'mermaid') {
    return `<pre class="mermaid">
${text}
</pre>
`;
  }

  const validLang = hljs.getLanguage(lang) ? lang : 'plaintext';
  let highlighted = text;
  try {
    highlighted = hljs.highlight(text, { language: validLang }).value;
  } catch(e) {}

  const langBadgeHtml = (validLang && validLang !== 'plaintext')
    ? `<span class="code-lang-label">${escapeHtml(validLang.toUpperCase())}</span>`
    : '';

  return `<div class="code-block-wrapper">
  ${langBadgeHtml}
  <button class="copy-code-btn copy-btn" aria-label="Copy code">
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
  </button>
  <pre><code class="hljs language-${validLang}">${highlighted}</code></pre>
</div>
`;
};

renderer.link = function ({ href, title, text }) {
  const isExternal = /^https?:\/\//i.test(href) && !href.startsWith(SITE_URL) && !href.startsWith('https://blog.llmgo.top');
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
  if (isExternal) {
    return `<a href="${href}"${titleAttr} target="_blank" rel="noopener noreferrer" class="external-link">${text}</a>`;
  }
  return `<a href="${href}"${titleAttr}>${text}</a>`;
};

renderer.image = function ({ href, title, text }) {
  let out = `<img src="${href}" alt="${escapeHtml(text || '')}" loading="lazy" decoding="async"`;
  if (title) {
    out += ` title="${escapeHtml(title)}"`;
  }
  out += '>';
  return out;
};

let currentToc = [];
let headingIdCounts = new Map();
renderer.heading = function ({ text, depth }) {
  const plainText = text.replace(/<[^>]+>/g, '');
  const baseId = plainText
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, '-')
    .replace(/(^-|-$)/g, '');
  const count = (headingIdCounts.get(baseId) || 0) + 1;
  headingIdCounts.set(baseId, count);
  const id = count === 1 ? baseId : `${baseId}-${count}`;

  // Heading text is raw Markdown, not trusted HTML. Escape comparison signs
  // and other HTML metacharacters in both the visible heading and its TOC.
  const safeText = escapeHtml(text);
  if (depth === 2 || depth === 3) {
    currentToc.push({ text: safeText, depth, id });
  }

  return `<h${depth} id="${id}">${safeText}</h${depth}>\n`;
};

renderer.blockquote = function (token) {
  const text = token.text || '';
  const match = text.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\n|\s*)([\s\S]*)$/i);
  if (match) {
    const type = match[1].toLowerCase();
    const title = match[1].toUpperCase();
    const bodyText = match[2];
    const bodyHtml = marked.parse(bodyText);
    return `<div class="markdown-alert markdown-alert-${type}">
  <p class="markdown-alert-title">${title}</p>
  <div class="markdown-alert-content">${bodyHtml}</div>
</div>\n`;
  }
  const bodyHtml = this.parser ? this.parser.parse(token.tokens) : text;
  return `<blockquote>\n${bodyHtml}\n</blockquote>\n`;
};

marked.use({ renderer });
marked.use(markedCjkCompat());
marked.use(markedKatex({ throwOnError: false }));

const templatePath = path.join(ROOT, 'src', 'templates', 'article.html');
const template = fs.readFileSync(templatePath, 'utf-8');

const contentDirZh = path.join(ROOT, 'content', 'zh', 'articles');
const contentDirEn = path.join(ROOT, 'content', 'en', 'articles');

const rawArticles = loadRawArticles();
console.log(`📝 Found ${rawArticles.length} articles\n`);

validateArticlesOrExit(rawArticles);

try {
  console.log('🎨 Generating per-article raster OG images (1200x630)...');
  const ogScript = path.join(__dirname, 'generate-article-og.py');
  try {
    execSync(`python3 "${ogScript}"`, { stdio: 'inherit' });
  } catch {
    execSync(`uv run --with pillow "${ogScript}"`, { stdio: 'inherit' });
  }
} catch (e) {
  console.warn('⚠️ Could not run generate-article-og.py:', e.message);
}

const zhRawArticles = rawArticles
  .filter(article => !article.isEn)
  .sort((a, b) => new Date(b.fm.date) - new Date(a.fm.date));
const enRawArticles = rawArticles
  .filter(article => article.isEn)
  .sort((a, b) => new Date(b.fm.date) - new Date(a.fm.date));

const gitDates = getArticleGitDates();
const articles = prepareArticles(zhRawArticles, false, gitDates);
const articlesEn = prepareArticles(enRawArticles, true, gitDates);

const outZhArticlesDir = path.join(BUILD_OUT_DIR, 'articles');
const outEnArticlesDir = path.join(BUILD_OUT_DIR, 'en', 'articles');
if (fs.existsSync(outZhArticlesDir)) {
  fs.rmSync(outZhArticlesDir, { recursive: true, force: true });
}
if (fs.existsSync(outEnArticlesDir)) {
  fs.rmSync(outEnArticlesDir, { recursive: true, force: true });
}

writeArticles(articles, false);
writeArticles(articlesEn, true);

generateListingPage(articles, false);
generateListingPage(articlesEn, true);
generateSitemap([...articles, ...articlesEn]);
generateRssFeed(articles, false);
generateRssFeed(articlesEn, true);
generateSearchIndex(articles, articlesEn);
generateLlmsTxt(articles, articlesEn);

console.log(`\n✅ Done! Generated ${articles.length} zh articles, ${articlesEn.length} en articles`);

function loadRawArticles() {
  const filesZh = fs.existsSync(contentDirZh)
    ? fs.readdirSync(contentDirZh).filter(file => file.endsWith('.md'))
    : [];
  const filesEn = fs.existsSync(contentDirEn)
    ? fs.readdirSync(contentDirEn).filter(file => file.endsWith('.md'))
    : [];

  const fileEntries = [
    ...filesZh.map(file => ({ file, isEn: false, dir: contentDirZh })),
    ...filesEn.map(file => ({ file, isEn: true, dir: contentDirEn })),
  ];

  return fileEntries.map(({ file, isEn, dir }) => {
    const raw = fs.readFileSync(path.join(dir, file), 'utf-8');
    const { data: fm, content: mdContent } = matter(raw);

    return {
      file,
      dir,
      isEn,
      langKey: isEn ? 'en' : 'zh',
      fm,
      mdContent,
    };
  });
}

function validateArticlesOrExit(articleEntries) {
  const errors = [];
  const slugsByLang = {
    zh: new Map(),
    en: new Map(),
  };
  const knownRoutes = buildKnownRoutes(articleEntries);

  articleEntries.forEach(entry => {
    validateFrontmatter(entry, errors);

    const slugMap = slugsByLang[entry.langKey];
    if (entry.fm.slug) {
      if (slugMap.has(entry.fm.slug)) {
        errors.push(`[${entry.langKey}] duplicate slug "${entry.fm.slug}" in ${entry.file} and ${slugMap.get(entry.fm.slug)}`);
      } else {
        slugMap.set(entry.fm.slug, entry.file);
      }
    }

    validateMarkdownTargets(entry, knownRoutes, errors);
  });

  validateBilingualConsistency(articleEntries, errors);

  if (errors.length > 0) {
    console.error('❌ Article validation failed:\n');
    errors.forEach(error => console.error(`  - ${error}`));
    process.exit(1);
  }
}

function validateFrontmatter(entry, errors) {
  const { file, fm, langKey } = entry;

  REQUIRED_FRONTMATTER.forEach(field => {
    if (!fm[field]) {
      errors.push(`[${langKey}] ${file}: missing required frontmatter "${field}"`);
    }
  });

  const dateValue = new Date(fm.date);
  if (!fm.date || Number.isNaN(dateValue.valueOf())) {
    errors.push(`[${langKey}] ${file}: invalid date "${fm.date}"`);
  }

  for (const field of ['updated', 'lastmod']) {
    if (fm[field] != null && Number.isNaN(new Date(fm[field]).valueOf())) {
      errors.push(`[${langKey}] ${file}: invalid date "${field}"`);
    }
  }

  if (fm.extraTags && (!Array.isArray(fm.extraTags) || fm.extraTags.some(tag => typeof tag !== 'string'))) {
    errors.push(`[${langKey}] ${file}: extraTags must be an array of strings`);
  }

  if (fm.featuredStats) {
    const invalidFeaturedStats = !Array.isArray(fm.featuredStats)
      || fm.featuredStats.some(item => typeof item !== 'object' || !item.label || !item.value);

    if (invalidFeaturedStats) {
      errors.push(`[${langKey}] ${file}: featuredStats must be an array of { label, value } objects`);
    }
  }

  if (fm.image) {
    if (!/^https?:\/\//.test(fm.image) && !fm.image.startsWith('/')) {
      errors.push(`[${langKey}] ${file}: image must be a site-absolute path or remote URL`);
    }

    if (fm.image.startsWith('/')) {
      const resolvedImage = resolveSiteAssetPath(fm.image);
      if (!resolvedImage) {
        errors.push(`[${langKey}] ${file}: image path not found "${fm.image}"`);
      }
    }
  }
}

function validateMarkdownTargets(entry, knownRoutes, errors) {
  const targets = extractMarkdownTargets(entry.mdContent);

  targets.forEach(target => {
    if (!target || isExternalTarget(target)) return;

    const cleanTarget = stripQueryAndHash(target);
    if (!cleanTarget) return;

    if (cleanTarget.startsWith('/')) {
      if (hasFileExtension(cleanTarget)) {
        if (!resolveSiteAssetPath(cleanTarget)) {
          errors.push(`[${entry.langKey}] ${entry.file}: missing site asset "${cleanTarget}"`);
        }
      } else if (!knownRoutes.has(normalizeRoute(cleanTarget))) {
        errors.push(`[${entry.langKey}] ${entry.file}: missing internal route "${cleanTarget}"`);
      }
      return;
    }

    if (!hasFileExtension(cleanTarget)) return;

    const resolvedRelativePath = path.resolve(entry.dir, cleanTarget);
    if (!fs.existsSync(resolvedRelativePath)) {
      errors.push(`[${entry.langKey}] ${entry.file}: missing relative asset "${cleanTarget}"`);
    }
  });
}

function validateBilingualConsistency(articleEntries, errors) {
  const zhBySlug = new Map(articleEntries.filter(entry => !entry.isEn).map(entry => [entry.fm.slug, entry]));
  const enBySlug = new Map(articleEntries.filter(entry => entry.isEn).map(entry => [entry.fm.slug, entry]));
  const allSlugs = new Set([...zhBySlug.keys(), ...enBySlug.keys()]);

  allSlugs.forEach(slug => {
    const zhArticle = zhBySlug.get(slug);
    const enArticle = enBySlug.get(slug);

    if (!zhArticle || !enArticle) {
      const missingLang = zhArticle ? 'en' : 'zh';
      errors.push(`bilingual consistency: slug "${slug}" is missing ${missingLang} article`);
      return;
    }

    const comparableFields = ['date', 'tagClass', 'image'];
    comparableFields.forEach(field => {
      const zhValue = normalizeComparableFrontmatterValue(field, zhArticle.fm[field]);
      const enValue = normalizeComparableFrontmatterValue(field, enArticle.fm[field]);
      if (zhValue !== enValue) {
        errors.push(`bilingual consistency: slug "${slug}" has mismatched "${field}" (${zhValue || 'empty'} vs ${enValue || 'empty'})`);
      }
    });

    if (Boolean(zhArticle.fm.featured) !== Boolean(enArticle.fm.featured)) {
      errors.push(`bilingual consistency: slug "${slug}" has mismatched "featured" flag`);
    }
  });
}

function buildKnownRoutes(articleEntries) {
  const knownRoutes = new Set(STATIC_ROUTES);

  articleEntries.forEach(entry => {
    const prefix = entry.isEn ? '/en/articles/' : '/articles/';
    knownRoutes.add(normalizeRoute(`${prefix}${entry.fm.slug || ''}/`));
  });

  return knownRoutes;
}

function getArticleGitDates() {
  const dates = {};
  try {
    const zhDir = path.join(ROOT, 'content', 'zh', 'articles');
    const enDir = path.join(ROOT, 'content', 'en', 'articles');
    if (fs.existsSync(zhDir)) {
      for (const f of fs.readdirSync(zhDir).filter(f => f.endsWith('.md'))) {
        try {
          const out = execSync(`git log -1 --format=%cI -- content/zh/articles/${f}`, { cwd: ROOT, encoding: 'utf-8' }).trim();
          if (out) dates[`zh/${f}`] = out.split('T')[0];
        } catch (_) {}
      }
    }
    if (fs.existsSync(enDir)) {
      for (const f of fs.readdirSync(enDir).filter(f => f.endsWith('.md'))) {
        try {
          const out = execSync(`git log -1 --format=%cI -- content/en/articles/${f}`, { cwd: ROOT, encoding: 'utf-8' }).trim();
          if (out) dates[`en/${f}`] = out.split('T')[0];
        } catch (_) {}
      }
    }
  } catch (_) {}
  return dates;
}

function prepareArticles(list, isEn, gitDates = {}) {
  return list.map(entry => {
    const { file, fm, mdContent } = entry;
    currentToc = [];
    headingIdCounts = new Map();

    const htmlContent = marked.parse(mdContent);
    const isoDate = new Date(fm.date).toISOString().split('T')[0];
    const dateFormatted = isoDate.replace(/-/g, '.');
    const gitKey = `${isEn ? 'en' : 'zh'}/${file}`;
    const gitModifiedDate = gitDates[gitKey];
    const modifiedIsoDate = new Date(fm.lastmod || fm.updated || gitModifiedDate || isoDate)
      .toISOString().split('T')[0];
    const imagePath = fm.image || generateOgImage({
      title: fm.title,
      description: fm.description,
      tag: fm.tag,
      dateFormatted,
      slug: fm.slug,
      isEn,
    });

    const plainText = mdContent.replace(/[#*`_\[\]()]/g, '').replace(/\n/g, ' ');
    const wordCount = plainText.trim().split(/\s+/).filter(Boolean).length + (plainText.match(/[\u4e00-\u9fa5]/g) || []).length;
    const readingTime = Math.max(1, Math.ceil(wordCount / 250));

    const faqSchema = generateFaqSchema(mdContent, fm.faq);
    const langSegment = isEn ? 'en' : 'zh';
    const ogPngPath = `/og/${langSegment}/${fm.slug}.png`;
    const ogImageUrl = (fm.image && !fm.image.endsWith('.svg'))
      ? toSiteUrl(fm.image)
      : `${SITE_URL}${ogPngPath}`;

    return {
      ...fm,
      file,
      isEn,
      isoDate,
      modifiedIsoDate,
      dateFormatted,
      htmlContent,
      tocHtml: buildTocHtml(currentToc, isEn),
      imagePath,
      imageUrl: toSiteUrl(imagePath),
      ogImageUrl,
      keywords: [fm.tag, ...(fm.extraTags || []), isEn ? 'AI Agent' : 'AI智能体', fm.slug.replace(/-/g, ' ')].filter(Boolean).join(','),
      category: fm.category || (isEn ? 'Evaluation & Trends' : '评测与趋势'),
      wordCountNumber: wordCount,
      readingTimeNumber: readingTime,
      wordCountText: isEn ? `${wordCount} words` : `约 ${wordCount} 字`,
      readingTimeText: isEn ? `${readingTime} min read` : `预计阅读 ${readingTime} 分钟`,
      meta: isEn ? enLocales.meta : zhLocales.meta,
      faqSchema,
      rawContent: mdContent,
    };
  });
}

function writeArticles(list, isEn) {
  list.forEach((article, index) => {
    const prevNextHtml = buildPrevNextHtml(list, index, isEn);
    const relatedArticlesHtml = buildRelatedArticlesHtml(article, list, isEn);
    const seriesCardTop = buildSeriesCardTop(article, list, isEn);
    const seriesCardBottom = buildSeriesCardBottom(article, list, isEn);

    const seriesId = (article.series && SERIES_DEFINITIONS[article.series] && SERIES_DEFINITIONS[article.series].articles.includes(article.slug)) ? article.series : null;
    const seriesDef = seriesId ? SERIES_DEFINITIONS[seriesId] : null;
    const seriesPartOfJson = seriesDef ? `,
      {
        "@type": "CreativeWorkSeries",
        "name": ${JSON.stringify(isEn ? seriesDef.titleEn : seriesDef.titleZh)},
        "url": "${SITE_URL}${isEn ? '/en' : ''}/articles/"
      }` : '';

    const hasMermaid = article.htmlContent.includes('class="mermaid"');
    const mermaidScript = hasMermaid ? `  <script type="module">
    import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@12.0.0/dist/mermaid.esm.min.mjs';
    mermaid.initialize({
      startOnLoad: true,
      theme: 'dark',
      themeVariables: {
        darkMode: true,
        background: '#0a0a1a',
        mainBkg: '#1a1a2e',
        nodeBorder: '#6366f1',
        clusterBkg: 'rgba(99,102,241,0.06)',
        clusterBorder: 'rgba(99,102,241,0.2)',
        titleColor: '#a5b4fc',
        nodeTextColor: '#e2e8f0',
        primaryColor: '#1e1e3a',
        primaryTextColor: '#e2e8f0',
        primaryBorderColor: '#6366f1',
        lineColor: '#818cf8',
        secondaryColor: '#1a1a2e',
        tertiaryColor: '#1a1a2e',
        fontFamily: 'Inter, Noto Sans SC, sans-serif',
        fontSize: '14px',
      }
    });
  </script>` : '';

    const tagList = [article.tag, article.category, ...(article.extraTags || []), article.slug.replace(/-/g, ' ')]
      .filter(Boolean);
    const uniqueTags = [...new Set(tagList)];
    const articleTagsMeta = uniqueTags
      .map(t => `  <meta property="article:tag" content="${escapeHtml(t)}">`)
      .join('\n');

    const escapedTitle = escapeHtml(article.title);
    const escapedDescription = escapeHtml(article.description);
    const escapedKeywords = escapeHtml(article.keywords);
    const escapedTag = escapeHtml(article.tag);

    const navbarHtml = renderStaticNav({
      isEn,
      activePage: 'articles',
      currentRoute: isEn ? `/en/articles/${article.slug}/` : `/articles/${article.slug}/`
    });
    const footerHtml = renderStaticFooter({ isEn, style: 'full' });

    const html = applyTemplate(template, {
      title: escapedTitle,
      rawTitle: article.title,
      jsonTitle: JSON.stringify(article.title),
      slug: article.slug,
      description: escapedDescription,
      rawDescription: article.description,
      jsonDescription: JSON.stringify(article.description),
      date: article.isoDate,
      isoDate: article.isoDate,
      modifiedIsoDate: article.modifiedIsoDate || article.isoDate,
      dateFormatted: article.dateFormatted,
      tag: escapedTag,
      tagClass: article.tagClass || '',
      keywords: escapedKeywords,
      image: article.imageUrl,
      ogImage: article.ogImageUrl,
      wordCountNumber: article.wordCountNumber,
      readingTimeNumber: article.readingTimeNumber,
      toc: article.tocHtml,
      content: article.htmlContent,
      wordCountText: article.wordCountText,
      readingTimeText: article.readingTimeText,
      seriesCardTop,
      seriesCardBottom,
      seriesPartOfJson,
      prevNextHtml,
      faqSchema: article.faqSchema || "",
      relatedArticlesHtml,
      mermaidScript,
      navbarHtml,
      footerHtml,
      rssFeedPath: isEn ? '/en/feed.xml' : '/feed.xml',
      lang: isEn ? 'en' : 'zh-CN',
      home_link: isEn ? '/en/' : '/',
      home_text: isEn ? 'Home' : '首页',
      articles_link: isEn ? '/en/articles/' : '/articles/',
      articles_prefix: isEn ? '/en' : '',
      encodedTitle: encodeURIComponent(article.title),
      encodedUrl: encodeURIComponent(`${SITE_URL}${isEn ? '/en' : ''}/articles/${article.slug}/`),
      canonicalArticleUrl: `${SITE_URL}${isEn ? '/en' : ''}/articles/${article.slug}/`,
      breadcrumb_articles: isEn ? 'Articles' : '文章',
      return_text: isEn ? '← Back to Articles' : '← 返回文章列表',
      ogLocale: isEn ? 'en_US' : 'zh_CN',
      articleTagsMeta,
      'meta.siteName': isEn ? enLocales.meta.siteName : zhLocales.meta.siteName,
    });

    let finalHtml = html;
    finalHtml = finalHtml.replace(
      /<nav id="navbar" class="navbar"[^>]*>([\s\S]*?)<\/nav>/,
      `<nav id="navbar" class="navbar" aria-label="${isEn ? 'Main navigation' : '主导航'}">${navbarHtml}</nav>`
    );
    finalHtml = finalHtml.replace(
      /<footer id="site-footer" class="footer"[^>]*>([\s\S]*?)<\/footer>/,
      `<footer id="site-footer" class="footer">${footerHtml}</footer>`
    );

    const outDirBase = isEn
      ? path.join(BUILD_OUT_DIR, 'en', 'articles', article.slug)
      : path.join(BUILD_OUT_DIR, 'articles', article.slug);

    fs.mkdirSync(outDirBase, { recursive: true });
    fs.writeFileSync(path.join(outDirBase, 'index.html'), finalHtml, 'utf-8');
    console.log(`  ✓ ${article.file} → ${isEn ? 'en/' : ''}articles/${article.slug}/index.html`);
  });
}

function buildTocHtml(tocItems, isEn) {
  if (tocItems.length === 0) return '';

  const tocTitle = isEn ? 'Table of Contents' : '文章目录';
  const itemsHtml = tocItems
    .map(item => `  <li class="toc-level-${item.depth}"><a href="#${item.id}">${item.text}</a></li>`)
    .join('\n');

  return `<nav class="toc-container" aria-label="Table of Contents"><div class="toc-title">${tocTitle}</div><ul class="article-toc-list">\n${itemsHtml}\n</ul></nav>`;
}

function buildPrevNextHtml(list, index, isEn) {
  const nextItem = index > 0 ? list[index - 1] : null;
  const prevItem = index < list.length - 1 ? list[index + 1] : null;
  const prefix = isEn ? '/en/articles/' : '/articles/';
  const prevLabel = isEn ? 'Prev' : '上一篇';
  const nextLabel = isEn ? 'Next' : '下一篇';

  let html = '<div class="article-prev-next">';

  if (prevItem) {
    html += `
        <a href="${prefix}${prevItem.slug}/" class="prev-next-link prev-link">
          <span class="pn-label">← ${prevLabel}</span>
          <span class="pn-title">${escapeHtml(prevItem.title)}</span>
        </a>`;
  } else {
    html += '<div class="prev-next-link empty"></div>';
  }

  if (nextItem) {
    html += `
        <a href="${prefix}${nextItem.slug}/" class="prev-next-link next-link">
          <span class="pn-label">${nextLabel} →</span>
          <span class="pn-title">${escapeHtml(nextItem.title)}</span>
        </a>`;
  } else {
    html += '<div class="prev-next-link empty"></div>';
  }

  html += '</div>';
  return html;
}

function buildRelatedArticlesHtml(article, list, isEn) {
  const getScore = (candidate) => {
    let score = 0;
    // 1. Same series (strongest semantic bond)
    if (article.series && candidate.series && article.series === candidate.series) {
      score += 15;
    }
    // 2. Same category
    if (article.category && candidate.category && article.category === candidate.category) {
      score += 6;
    }
    // 3. Shared extra tags
    if (article.extraTags && candidate.extraTags) {
      const setA = new Set(article.extraTags);
      for (const t of candidate.extraTags) {
        if (setA.has(t)) score += 3;
      }
    }
    // 4. Exact tag match
    if (article.tag && candidate.tag && article.tag === candidate.tag) {
      score += 4;
    }
    return score;
  };

  const relatedArticles = list
    .filter(candidate => candidate.slug !== article.slug)
    .sort((a, b) => {
      const scoreDiff = getScore(b) - getScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      return new Date(b.isoDate) - new Date(a.isoDate);
    })
    .slice(0, 3);

  if (relatedArticles.length === 0) return '';

  const sectionTag = isEn ? 'MORE TO READ' : '继续阅读';
  const sectionTitle = isEn ? 'Related Articles' : '相关文章';
  const sectionDesc = isEn
    ? `Start with the same topic, then continue with the latest deep dives.`
    : '优先推荐同标签内容，其次补充最新文章。';
  const prefix = isEn ? '/en/articles/' : '/articles/';

  const cardsHtml = relatedArticles.map(item => `
          <a href="${prefix}${item.slug}/" class="related-article-card">
            <div class="related-article-meta">
              <span class="tag ${item.tagClass || ''}">${escapeHtml(item.tag)}</span>
              <time datetime="${item.isoDate}">${item.dateFormatted}</time>
            </div>
            <h3>${escapeHtml(item.title)}</h3>
            <p>${escapeHtml(item.description)}</p>
          </a>`).join('\n');

  return `
        <section class="article-related fade-in">
          <div class="article-related-header">
            <div class="section-tag">${sectionTag}</div>
            <h2>${sectionTitle}</h2>
            <p>${sectionDesc}</p>
          </div>
          <div class="article-related-grid">
${cardsHtml}
          </div>
        </section>`;
}

function buildSeriesCardTop(article, allArticlesInLang, isEn) {
  const seriesId = (article.series && SERIES_DEFINITIONS[article.series] && SERIES_DEFINITIONS[article.series].articles.includes(article.slug)) ? article.series : null;
  if (!seriesId || !SERIES_DEFINITIONS[seriesId]) return '';

  const seriesDef = SERIES_DEFINITIONS[seriesId];
  const seriesArticles = seriesDef.articles
    .map(slug => allArticlesInLang.find(a => a.slug === slug))
    .filter(Boolean);

  const currentIndex = seriesArticles.findIndex(a => a.slug === article.slug);
  if (currentIndex === -1) return '';

  const totalParts = seriesArticles.length;
  const currentPartNum = currentIndex + 1;
  const prevArticle = currentIndex > 0 ? seriesArticles[currentIndex - 1] : null;
  const nextArticle = currentIndex < totalParts - 1 ? seriesArticles[currentIndex + 1] : null;
  const prefix = isEn ? '/en/articles/' : '/articles/';

  const title = isEn ? seriesDef.titleEn : seriesDef.titleZh;
  const badge = isEn ? seriesDef.badgeEn : seriesDef.badgeZh;
  const desc = isEn ? seriesDef.descEn : seriesDef.descZh;

  const prevLink = prevArticle
    ? `<a href="${prefix}${prevArticle.slug}/" class="series-nav-btn prev" title="${escapeHtml(prevArticle.title)}">← ${isEn ? 'Prev' : '上一篇'}</a>`
    : `<span class="series-nav-btn disabled">← ${isEn ? 'Start' : '开篇'}</span>`;

  const nextLink = nextArticle
    ? `<a href="${prefix}${nextArticle.slug}/" class="series-nav-btn next" title="${escapeHtml(nextArticle.title)}">${isEn ? 'Next' : '下一篇'} →</a>`
    : `<span class="series-nav-btn disabled">${isEn ? 'End' : '终篇'} →</span>`;

  const chapterItemsHtml = seriesArticles.map((item, idx) => {
    const isCurrent = item.slug === article.slug;
    const numStr = String(idx + 1).padStart(2, '0');
    if (isCurrent) {
      return `        <li class="series-chapter-item current">
          <span class="chapter-num">${numStr}</span>
          <span class="chapter-title">${escapeHtml(item.title)}</span>
          <span class="chapter-status-badge">${isEn ? 'Reading' : '阅读中'}</span>
        </li>`;
    }
    return `        <li class="series-chapter-item">
          <a href="${prefix}${item.slug}/" class="series-chapter-link">
            <span class="chapter-num">${numStr}</span>
            <span class="chapter-title">${escapeHtml(item.title)}</span>
          </a>
        </li>`;
  }).join('\n');

  return `
    <div class="article-series-card" data-series="${seriesId}">
      <div class="series-card-top-row">
        <div class="series-card-meta">
          <span class="series-badge">
            <svg class="series-badge-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
            <span>${badge}</span>
          </span>
          <span class="series-progress-label">${isEn ? `Part ${currentPartNum} / ${totalParts}` : `第 ${currentPartNum} / ${totalParts} 篇`}</span>
        </div>
        <div class="series-quick-nav">
          ${prevLink}
          ${nextLink}
        </div>
      </div>
      <div class="series-title">${title}</div>
      <p class="series-desc">${desc}</p>
      <details class="series-toc-accordion">
        <summary class="series-toc-trigger">
          <span class="series-toc-summary-text">
            <svg class="series-list-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg>
            ${isEn ? `Browse all ${totalParts} chapters in this series` : `查看本专栏全部 ${totalParts} 篇章节架构`}
          </span>
          <span class="series-chevron">▾</span>
        </summary>
        <div class="series-toc-body">
          <ol class="series-chapter-list">
${chapterItemsHtml}
          </ol>
        </div>
      </details>
    </div>`;
}

function buildSeriesCardBottom(article, allArticlesInLang, isEn) {
  const seriesId = (article.series && SERIES_DEFINITIONS[article.series] && SERIES_DEFINITIONS[article.series].articles.includes(article.slug)) ? article.series : null;
  if (!seriesId || !SERIES_DEFINITIONS[seriesId]) return '';

  const seriesDef = SERIES_DEFINITIONS[seriesId];
  const seriesArticles = seriesDef.articles
    .map(slug => allArticlesInLang.find(a => a.slug === slug))
    .filter(Boolean);

  const currentIndex = seriesArticles.findIndex(a => a.slug === article.slug);
  if (currentIndex === -1) return '';

  const totalParts = seriesArticles.length;
  const currentPartNum = currentIndex + 1;
  const nextArticle = currentIndex < totalParts - 1 ? seriesArticles[currentIndex + 1] : null;
  const firstArticle = seriesArticles[0];
  const prefix = isEn ? '/en/articles/' : '/articles/';
  const title = isEn ? seriesDef.titleEn : seriesDef.titleZh;

  let bodyHtml = '';
  if (nextArticle) {
    bodyHtml = `
      <div class="series-footer-next-box">
        <div class="series-next-hint">${isEn ? 'NEXT IN SERIES' : '下一篇预告'} · ${isEn ? `Part ${currentPartNum + 1}` : `第 ${currentPartNum + 1} 篇`}</div>
        <a href="${prefix}${nextArticle.slug}/" class="series-next-link">
          <div class="series-next-info">
            <div class="series-next-title">${escapeHtml(nextArticle.title)}</div>
            <p class="series-next-desc">${escapeHtml(nextArticle.description)}</p>
          </div>
          <div class="series-next-action">
            <span class="series-cta-btn">${isEn ? 'Read Next' : '阅读下篇'} →</span>
          </div>
        </a>
      </div>`;
  } else {
    let completeDescZh = '';
    let completeDescEn = '';
    if (seriesId === 'llm-inference') {
      completeDescZh = `恭喜读完《大模型推理系统全栈：从算子内核、压缩加速到超节点部署》全套 ${totalParts} 篇内容！你已建立起从 GPU 驱动栈、Roofline 模型、PagedAttention、CUDA/Triton 融合算子，到 MLA/KDA、量化、EAGLE-3 投机采样、XGrammar 约束解码、P/D 分离、LMCache/Mooncake 分层 KV 池化与 DeepInfer 超节点部署的完整硬核认知。`;
      completeDescEn = `Congratulations on completing all ${totalParts} chapters of Full-Stack LLM Inference Systems! You have mastered the entire serving stack from GPU drivers, Roofline bounds, and CUDA/Triton kernels to MLA/KDA, quantization, EAGLE-3, XGrammar constrained decoding, P/D disaggregation, LMCache/Mooncake tiered KV offloading, and supernode production serving.`;
    } else if (seriesId === 'llm-post-training') {
      completeDescZh = `恭喜读完《大模型分布式训练、强化学习对齐与评估工程手册》全套 ${totalParts} 篇内容！你已贯通从提示词/RAG/微调基础、ZeRO/FSDP2/TP/PP/CP 4D 分布式训练，到 GRPO、verl 百卡训推混部强化学习、异步内存 Checkpoint 与 NCCL/SDC 容错自愈、严谨评估门禁与前沿模型选型的全链路模型工程体系。`;
      completeDescEn = `Congratulations on completing all ${totalParts} chapters of Distributed LLM Training, RL Post-Training, and Evaluation Engineering! You have built an end-to-end command of RAG, LoRA/QLoRA, 4D distributed training, GRPO, verl rollout-training colocation, async checkpointing & NCCL/SDC fault tolerance, and rigorous evaluation.`;
    } else if (seriesId === 'container-k8s') {
      completeDescZh = `恭喜读完《从 Docker 到 Kubernetes：云原生容器与 AI 智算编排指南》全套 ${totalParts} 篇硬核内容！你已打通从 Linux 内核隔离、K8s 控制面与有状态存储网络，到自定义 Gang 调度插件、NRI/Kata 运行时、GPU Operator 以及 LeaderWorkerSet + KV 缓存感知推理网关的完整架构版图。`;
      completeDescEn = `Congratulations on completing all ${totalParts} chapters of the Cloud-Native & AI Inference Orchestration Handbook! You have mastered container internals, K8s control planes, stateful NVMe fencing, custom Gang schedulers, NRI/Kata runtimes, LeaderWorkerSet, and KV-aware Inference Gateways.`;
    } else if (seriesId === 'computer-networking') {
      completeDescZh = `恭喜读完《深入浅出计算机网络：从以太网原理到万卡 InfiniBand 与超节点实战》全套 ${totalParts} 篇内容！你已打通从物理电光信号、IP/TCP 状态机、Linux 内核 XDP、数据中心 EVPN-VXLAN 到 RoCEv2、纯血 InfiniBand 胖树/SHARP 以及 GB200 NVL72 超节点集合通信的完整网络知识图谱。`;
      completeDescEn = `Congratulations on completing all ${totalParts} chapters of the Computer Networking Masterclass! You have built a first-principles mental model spanning Ethernet physics, IP/TCP internals, Linux kernel XDP, EVPN-VXLAN, RoCEv2, InfiniBand Fat-Trees, and GB200 NVL72 SuperPoD NCCL collectives.`;
    } else {
      completeDescZh = `恭喜读完《AI Agent 生产级架构师手册》全套 ${totalParts} 篇内容！你已建立起从确定性状态机控制流、Context/Memory 架构、MCP/Skills 协议，到 Firecracker 微虚机沙箱、间接提示注入与 CaMeL 污点防御、高并发多智能体框架、CLI Coding Agent 与 Bubblewrap 受治理 Agent OS 以及环境缩放的完整工业级认知。`;
      completeDescEn = `Congratulations on completing all ${totalParts} chapters of The Production AI Agent Architect Handbook! You have mastered deterministic FSM loops, Context & Memory systems, MCP/Skills, Firecracker MicroVM sandboxes, CaMeL prompt-injection defense, multi-agent concurrency, CLI Coding Agents & Bubblewrap Agent OS, and Environment Scaling.`;
    }

    bodyHtml = `
      <div class="series-footer-complete-box">
        <div class="series-complete-title">🎉 ${isEn ? 'Series Completed!' : '已读完专栏全部章节！'}</div>
        <p class="series-complete-desc">${isEn ? completeDescEn : completeDescZh}</p>
        <div class="series-complete-actions">
          <a href="${prefix}${firstArticle.slug}/" class="btn-ghost series-nav-btn">${isEn ? '← Revisit Chapter 1' : '← 重温第一章'}</a>
          <a href="${isEn ? '/en/articles/' : '/articles/'}" class="btn-primary series-nav-btn">${isEn ? 'All Articles →' : '浏览全部文章 →'}</a>
        </div>
      </div>`;
  }

  return `
    <div class="article-series-footer-banner">
      <div class="series-footer-inner">
        <div class="series-footer-header">
          <div class="series-footer-badge">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>
            <span>${title}</span>
          </div>
          <div class="series-footer-progress">${isEn ? `Part ${currentPartNum} / ${totalParts}` : `专栏进度：${currentPartNum} / ${totalParts}`}</div>
        </div>
        ${bodyHtml}
      </div>
    </div>`;
}

function generateListingPage(articlesList, isEn = false) {
  if (articlesList.length === 0 && isEn) return;

  const locales = isEn ? enLocales : zhLocales;
  const articlesLinkPrefix = isEn ? '/en/articles/' : '/articles/';

  const listItems = articlesList.map((article, index) => {
    const isFeatured = index === 0;
    const pinText = isEn ? '📌 Pinned' : '📌 置顶';
    const seriesId = (article.series && SERIES_DEFINITIONS[article.series] && SERIES_DEFINITIONS[article.series].articles.includes(article.slug)) ? article.series : null;
    const seriesDef = seriesId ? SERIES_DEFINITIONS[seriesId] : null;
    const seriesBadgeHtml = seriesDef
      ? `<span class="tag tag-series">📚 ${isEn ? seriesDef.badgeEn : seriesDef.badgeZh}</span>`
      : '';
    const tagsHtml = article.extraTags
      ? article.extraTags.map(tag => `<span class="mini-tag">${escapeHtml(tag)}</span>`).join('\n              ')
      : '';

    return `
          <div class="unified-article-row article-list-item-wrapper" data-tag="${escapeHtml(article.category)}" data-category="${escapeHtml(article.category)}" data-subtag="${escapeHtml(article.tag)}" data-series="${escapeHtml(article.series || '')}">
            <div class="unified-timeline-left">
              <div class="unified-timeline-date">${article.dateFormatted}</div>
            </div>
            <div class="unified-article-right">
              <a href="${articlesLinkPrefix}${article.slug}/" class="article-list-item${isFeatured ? ' article-list-featured' : ''}">
                <div class="article-list-meta">
                  <span class="tag ${article.tagClass || ''}">${escapeHtml(article.tag)}</span>
                  ${seriesBadgeHtml}
                  ${isFeatured ? `<span class="article-list-pin">${pinText}</span>` : ''}
                  <time datetime="${article.isoDate}" class="mobile-only-date" style="display:none;">${article.dateFormatted}</time>
                </div>
                <h2>${escapeHtml(article.title)}</h2>
                <p>${escapeHtml(article.description)}</p>
                ${tagsHtml ? `<div class="article-list-tags">${tagsHtml}</div>` : ''}
              </a>
            </div>
          </div>`;
  }).join('\n');

  const defaultOrder = isEn
    ? ['Inference Systems', 'AI Agent', 'Cloud Native', 'Computer Networking', 'Model Engineering', 'Evaluation & Trends']
    : ['推理系统', 'AI Agent', '云原生', '计算机网络', '模型工程', '评测与趋势'];

  const articleCategories = [...new Set(articlesList.map(a => a.category).filter(Boolean))];
  const categories = [
    ...defaultOrder.filter(c => articleCategories.includes(c)),
    ...articleCategories.filter(c => !defaultOrder.includes(c)),
  ];

  const categoryCounts = {};
  categories.forEach(cat => {
    categoryCounts[cat] = articlesList.filter(article => article.category === cat).length;
  });

  const filterBtns = categories
    .filter(cat => (categoryCounts[cat] || 0) > 0)
    .map(cat => `          <button class="filter-btn" data-filter="${escapeHtml(cat)}">${escapeHtml(cat)} (${categoryCounts[cat]})</button>`)
    .join('\n');

  const lang = isEn ? 'en' : 'zh-CN';
  const siteName = isEn ? enLocales.meta.siteName : zhLocales.meta.siteName;
  const pageTitle = isEn ? `All Articles & Architecture Deep Dives — ${siteName}` : `全部文章与系统架构专栏 — ${siteName}`;
  const pageDesc = isEn
    ? `Article index (${articlesList.length} posts) grouped by column: LLM inference (vLLM, SGLang, DeepInfer), distributed RL (GRPO, verl), Agent runtimes & Firecracker sandboxes, Kubernetes, and InfiniBand / NVL72 networking.`
    : `本站全部 ${articlesList.length} 篇文章按专栏组织：推理系统（vLLM/SGLang/DeepInfer）、分布式 RL（GRPO/verl）、Agent 运行时与 MicroVM 沙箱、云原生 K8s，以及 InfiniBand 与超节点网络。`;
  const canonicalUrl = isEn ? `${SITE_URL}/en/articles/` : `${SITE_URL}/articles/`;
  const heroTag = 'ALL ARTICLES';
  const heroTitle = isEn ? 'All Articles' : '全部文章';
  const heroDesc = pageDesc;
  const filterAllBtn = isEn ? `All (${articlesList.length})` : `全部 (${articlesList.length})`;
  const searchPlaceholder = locales.models.listingSearchPlaceholder || (isEn ? 'Search articles...' : '搜索文章...');

  const paginationHtml = `
        <div class="articles-pagination fade-in" style="display: none;">
          <button class="pagination-btn prev-btn" disabled>${locales.models.paginationPrev || 'Prev'}</button>
          <div class="pagination-numbers"></div>
          <button class="pagination-btn next-btn">${locales.models.paginationNext || 'Next'}</button>
        </div>`;

  const searchHtml = `
        <div class="listing-search-container fade-in">
          <div class="search-input-wrapper">
            <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
            <input type="text" id="article-search-input" class="article-search-input" placeholder="${searchPlaceholder}" data-lang="${lang}" autocomplete="off">
            <div class="search-shortcut">
              <kbd>⌘</kbd> <kbd>K</kbd>
            </div>
            <button class="search-clear-btn" id="search-clear-btn" style="display: none;">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
          </div>
          <div class="search-results-dropdown" id="search-results-dropdown" role="listbox"></div>
        </div>`;

  const seriesShowcaseHtml = `
        <div class="series-showcase fade-in">
          <div class="series-showcase-header">
            <h2 class="series-showcase-title">${isEn ? '📚 Curated Technical Series' : '📚 核心架构体系专栏'}</h2>
            <p class="series-showcase-desc">${isEn ? 'End-to-end engineered deep dives organized into progressive learning roadmaps.' : '从物理第一性原理到生产级落地的成体系进阶专栏，拒绝碎片化认知。'}</p>
          </div>
          <div class="series-showcase-grid">
${Object.entries(SERIES_DEFINITIONS).map(([id, s]) => {
  const firstSlug = s.articles[0];
  const articleCount = s.articles.length;
  const seriesUrl = `${articlesLinkPrefix}${firstSlug}/`;
  const title = isEn ? s.titleEn : s.titleZh;
  const desc = isEn ? s.descEn : s.descZh;
  const badge = isEn ? s.badgeEn : s.badgeZh;
  const actionText = isEn ? 'Start Reading →' : '开始阅读 →';
  return `            <div class="series-showcase-card" data-series-id="${escapeHtml(id)}">
              <div class="series-showcase-card-header">
                <span class="tag tag-series">📚 ${escapeHtml(badge)}</span>
                <span class="series-count-badge">${isEn ? `${articleCount} Articles` : `全套 ${articleCount} 篇`}</span>
              </div>
              <h3 class="series-card-name"><a href="${seriesUrl}">${escapeHtml(title)}</a></h3>
              <p class="series-card-desc">${escapeHtml(desc)}</p>
              <div class="series-card-footer">
                <a href="${seriesUrl}" class="series-card-action">${actionText}</a>
                <button type="button" class="series-filter-trigger" data-series="${escapeHtml(id)}">${isEn ? 'Filter in List' : '筛选本专栏'}</button>
              </div>
            </div>`;
}).join('\n')}
          </div>
        </div>`;

  const navbarHtml = renderStaticNav({
    isEn,
    activePage: 'articles',
    currentRoute: isEn ? '/en/articles/' : '/articles/'
  });
  const footerHtml = renderStaticFooter({ isEn, style: 'full' });

  const html = `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta name="google-site-verification" content="OOjVKBvpXj_qIa2QHCWvYdRPa5WnY7IY8rnls3Hc76Y" />
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${pageTitle}</title>
  <meta name="description" content="${pageDesc}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${canonicalUrl}">
  <link rel="alternate" hreflang="zh" href="${SITE_URL}/articles/" />
  <link rel="alternate" hreflang="en" href="${SITE_URL}/en/articles/" />
  <link rel="alternate" hreflang="x-default" href="${SITE_URL}/articles/" />
  <link rel="alternate" type="application/rss+xml" title="${escapeHtml(siteName)} RSS Feed" href="${isEn ? '/en/feed.xml' : '/feed.xml'}" />
  <link rel="alternate" type="text/plain" href="${SITE_URL}/llms.txt" title="LLM Context" />
  <meta name="theme-color" content="#090a0f">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${canonicalUrl}">
  <meta property="og:title" content="${pageTitle}">
  <meta property="og:description" content="${pageDesc}">
  <meta property="og:image" content="${SITE_URL}/og-image.png">
  <meta property="og:image:secure_url" content="${SITE_URL}/og-image.png">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${pageTitle}">
  <meta property="og:locale" content="${isEn ? 'en_US' : 'zh_CN'}">
  <meta property="og:site_name" content="${escapeHtml(siteName)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="@ifnodoraemon">
  <meta name="twitter:creator" content="@ifnodoraemon">
  <meta name="twitter:title" content="${pageTitle}">
  <meta name="twitter:description" content="${pageDesc}">
  <meta name="twitter:image" content="${SITE_URL}/og-image.png">
  <meta name="twitter:image:alt" content="${pageTitle}">
  <meta name="google-adsense-account" content="ca-pub-5078775507335151">
  <script>
    const loadGA = () => {
      if (window.gaLoaded) return;
      window.gaLoaded = true;
      const script = document.createElement('script');
      script.src = 'https://www.googletagmanager.com/gtag/js?id=G-4WZN5Q7VS6';
      script.async = true;
      document.head.appendChild(script);
      window.dataLayer = window.dataLayer || [];
      function gtag(){dataLayer.push(arguments);}
      window.gtag = gtag;
      gtag('js', new Date());
      gtag('config', 'G-4WZN5Q7VS6');
    };
    ['scroll', 'mousemove', 'touchstart', 'keydown'].forEach(e => window.addEventListener(e, loadGA, {once: true, passive: true}));
    setTimeout(loadGA, 5000);
  </script>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" href="/og-image.png">
  <link rel="manifest" href="/site.webmanifest">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="dns-prefetch" href="https://fonts.googleapis.com">
  <link rel="dns-prefetch" href="https://fonts.gstatic.com">
  <link rel="dns-prefetch" href="https://www.googletagmanager.com">
  <link rel="preload" as="style" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Noto+Sans+SC:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" onload="this.onload=null;this.rel='stylesheet'">
  <noscript><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Noto+Sans+SC:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap"></noscript>
  <link rel="stylesheet" href="/src/assets/css/style.css">
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    "name": "${heroTitle}",
    "description": "${pageDesc}",
    "url": "${canonicalUrl}",
    "numberOfItems": ${articlesList.length},
    "mainEntity": {
      "@type": "ItemList",
      "numberOfItems": ${articlesList.length},
      "itemListElement": [
${articlesList.map((a, idx) => `        {
          "@type": "ListItem",
          "position": ${idx + 1},
          "name": ${JSON.stringify(a.title)},
          "url": "${SITE_URL}${articlesLinkPrefix}${a.slug}/"
        }`).join(',\n')}
      ]
    }
  }
  </script>
  <script type="application/ld+json">
  {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    "itemListElement": [
      { "@type": "ListItem", "position": 1, "name": ${JSON.stringify(siteName)}, "item": "${SITE_URL}${isEn ? '/en/' : '/'}" },
      { "@type": "ListItem", "position": 2, "name": ${JSON.stringify(heroTitle)}, "item": "${canonicalUrl}" }
    ]
  }
  </script>
</head>
<body>
  <div class="bg-grid" aria-hidden="true"></div>
  <canvas id="particles" aria-hidden="true"></canvas>
  <nav id="navbar" class="navbar" aria-label="${isEn ? 'Main navigation' : '主导航'}">${navbarHtml}</nav>
  <main class="page-main" id="main-content">
    <section class="page-hero">
      <div class="container">
        <div class="page-hero-content fade-in">
          <div class="section-tag">${heroTag}</div>
          <h1>${heroTitle}</h1>
          ${heroDesc ? `<p class="page-hero-desc">${heroDesc}</p>` : ''}
        </div>
      </div>
    </section>

    <section class="section section-tight articles-search-section" style="padding-bottom: 0;">
      <div class="container">
${searchHtml}
      </div>
    </section>

    <section class="section section-tight articles-list-section">
      <div class="container">
${seriesShowcaseHtml}
        <div class="articles-filter fade-in" id="articles-filter">
          <button class="filter-btn active" data-filter="all">${filterAllBtn}</button>
${filterBtns}
        </div>
        <div class="unified-articles-list fade-in" id="articles-list">
${listItems}
        </div>
${paginationHtml}
      </div>
    </section>
  </main>
  <footer id="site-footer" class="footer">${footerHtml}</footer>
  <script type="module" src="/src/assets/js/main.js"></script>
</body>
</html>`;

  const outDir = isEn ? path.join(BUILD_OUT_DIR, 'en', 'articles') : path.join(BUILD_OUT_DIR, 'articles');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf-8');
  console.log(`  ✓ ${isEn ? 'en/' : ''}articles/index.html (listing page)`);
}

function generateSearchIndex(articlesZh, articlesEn) {
  const outPath = path.join(BUILD_OUT_DIR, 'public', 'search-index.json');
  const searchData = [];

  const collect = (articlesList, lang) => {
    articlesList.forEach(article => {
      const isEn = lang === 'en';
      const seriesId = (article.series && SERIES_DEFINITIONS[article.series] && SERIES_DEFINITIONS[article.series].articles.includes(article.slug)) ? article.series : null;
      const seriesDef = seriesId ? SERIES_DEFINITIONS[seriesId] : null;
      const seriesTitle = seriesDef ? (isEn ? seriesDef.titleEn : seriesDef.titleZh) : '';
      const seriesBadge = seriesDef ? (isEn ? seriesDef.badgeEn : seriesDef.badgeZh) : '';

      const tags = [
        article.tag,
        ...(article.extraTags || []),
        article.category,
        seriesTitle,
        seriesBadge,
      ].filter(Boolean);

      searchData.push({
        title: article.title,
        description: article.description,
        url: isEn ? `/en/articles/${article.slug}/` : `/articles/${article.slug}/`,
        tag: article.tag,
        category: article.category || '',
        series: seriesTitle,
        seriesBadge,
        tags,
        date: article.dateFormatted,
        lang,
      });
    });
  };

  collect(articlesZh, 'zh');
  collect(articlesEn, 'en');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(searchData), 'utf-8');
  console.log(`  ✓ public/search-index.json (${searchData.length} items)`);
}

function generateLlmsTxt(articlesZh, articlesEn) {
  console.log('🤖 Generating /llms.txt and /llms-full.txt for AI engines & GEO...');

  const siteSummaryZh = '本站是大模型推理架构与系统工程笔记，覆盖 vLLM 服务、DeepSeek MLA、InfiniBand 网络与生产级 Agent 运行时。';
  const siteSummaryEn = 'Notes for engineers on LLM inference architecture and systems engineering: vLLM serving, MLA attention, InfiniBand fabrics, and production Agent runtimes.';

  // 1. Core llms.txt (Concise Markdown Index)
  const seriesZhList = Object.values(SERIES_DEFINITIONS).map(s => 
    `- [${s.titleZh}](${SITE_URL}/articles/${s.articles[0]}/): ${s.descZh} (${s.articles.length} 篇文章，开篇：[${s.articles[0]}](${SITE_URL}/articles/${s.articles[0]}/))`
  ).join('\n');

  const seriesEnList = Object.values(SERIES_DEFINITIONS).map(s => 
    `- [${s.titleEn}](${SITE_URL}/en/articles/${s.articles[0]}/): ${s.descEn} (${s.articles.length} articles, opening chapter: [${s.articles[0]}](${SITE_URL}/en/articles/${s.articles[0]}/))`
  ).join('\n');

  const fullSeriesZhList = seriesZhList;
  const fullSeriesEnList = seriesEnList;

  const articlesZhList = articlesZh.map(a => 
    `- [${a.title}](${SITE_URL}/articles/${a.slug}/): ${a.description}`
  ).join('\n');

  const articlesEnList = articlesEn.map(a => 
    `- [${a.title}](${SITE_URL}/en/articles/${a.slug}/): ${a.description}`
  ).join('\n');

  const llmsContent = `# 智算架构志 / LLM Systems Architecture

> ${siteSummaryZh}
> ${siteSummaryEn}

- Site URL: ${SITE_URL}
- Author: ifnodoraemon (LLM Systems Architect)
- GitHub: https://github.com/ifnodoraemon
- Full Knowledge Base: ${SITE_URL}/llms-full.txt
- Core Focus: LLM inference architecture (vLLM, SGLang, DeepInfer, MLA, PagedAttention), distributed RL post-training (GRPO, verl), production Agent runtimes & Firecracker MicroVM sandboxes, Cloud-Native Kubernetes, and InfiniBand / NVL72 SuperPoD networking.

## 核心专栏体系 / Topic Series & Clusters

### 中文专栏 (Chinese Series)
${fullSeriesZhList}

### 英文专栏 (English Series)
${fullSeriesEnList}

## 中文文章索引 / Chinese Technical Articles (${articlesZh.length} 篇)

${articlesZhList}

## 英文文章索引 / English Technical Articles (${articlesEn.length} Articles)

${articlesEnList}

## 开发者效率工具箱 / Developer Tools

- [AI 与开发者全能效率工具箱](${SITE_URL}/tools/): 9 大专业开箱即用工具，包含大模型显存估算器 (LLM VRAM Calculator)、Token 计数器 (Token Counter)、Markdown 在线编辑器、Base64 编解码、JSON 格式化、JWT 解码、Cron 表达式解析器、URL 参数解析与代码卡片生成器。
- [AI & Developer All-in-One Toolbox](${SITE_URL}/en/tools/): 9 built-in developer productivity tools for AI engineers and developers.
`;

  // 2. llms-full.txt (Expanded Knowledge Base with FAQ Q&As for each article)
  let fullContent = `${llmsContent}

---

# 深度知识库与问答全文 / Full Knowledge Base & Technical FAQ Details

`;

  fullContent += `## 中文文章深度 FAQ 与要点汇总\n\n`;
  for (const a of articlesZh) {
    fullContent += `### [${a.title}](${SITE_URL}/articles/${a.slug}/)\n`;
    fullContent += `- 发布日期: ${a.isoDate} | 标签: ${a.tag} | 预计阅读: ${a.readingTimeText} | 字数: ${a.wordCountText}\n`;
    fullContent += `- 概述: ${a.description}\n`;
    if (a.rawContent) {
      const faqSection = a.rawContent.match(/## 常见问题[^\n]*\n([\s\S]*?)(?=\n## |$)/);
      if (faqSection) {
        fullContent += `- 核心 FAQ 解答:\n`;
        const qas = [...faqSection[1].matchAll(/###+\s*([^\n]+)\n([\s\S]*?)(?=\n###+|$)/g)];
        for (const qa of qas.slice(0, 3)) {
          const q = qa[1].trim();
          const ans = qa[2].replace(/\n+/g, ' ').replace(/[#*`]/g, '').trim().slice(0, 300);
          fullContent += `  * Q: ${q}\n    A: ${ans}...\n`;
        }
      }
    }
    fullContent += `\n`;
  }

  fullContent += `## English Articles Technical FAQ & Key Takeaways\n\n`;
  for (const a of articlesEn) {
    fullContent += `### [${a.title}](${SITE_URL}/en/articles/${a.slug}/)\n`;
    fullContent += `- Date: ${a.isoDate} | Tag: ${a.tag} | Read: ${a.readingTimeText} | Words: ${a.wordCountText}\n`;
    fullContent += `- Summary: ${a.description}\n`;
    if (a.rawContent) {
      const faqSection = a.rawContent.match(/## (?:Frequently Asked Questions|FAQ)[^\n]*\n([\s\S]*?)(?=\n## |$)/i);
      if (faqSection) {
        fullContent += `- Key FAQ Insights:\n`;
        const qas = [...faqSection[1].matchAll(/###+\s*([^\n]+)\n([\s\S]*?)(?=\n###+|$)/g)];
        for (const qa of qas.slice(0, 3)) {
          const q = qa[1].trim();
          const ans = qa[2].replace(/\n+/g, ' ').replace(/[#*`]/g, '').trim().slice(0, 300);
          fullContent += `  * Q: ${q}\n    A: ${ans}...\n`;
        }
      }
    }
    fullContent += `\n`;
  }

  // Ensure directories exist
  [PUBLIC_DIR, BUILD_OUT_DIR, path.join(BUILD_OUT_DIR, 'public')].forEach(dir => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  });

  fs.writeFileSync(path.join(PUBLIC_DIR, 'llms.txt'), llmsContent, 'utf-8');
  fs.writeFileSync(path.join(PUBLIC_DIR, 'llms-full.txt'), fullContent, 'utf-8');
  fs.writeFileSync(path.join(BUILD_OUT_DIR, 'llms.txt'), llmsContent, 'utf-8');
  fs.writeFileSync(path.join(BUILD_OUT_DIR, 'llms-full.txt'), fullContent, 'utf-8');
  fs.writeFileSync(path.join(BUILD_OUT_DIR, 'public', 'llms.txt'), llmsContent, 'utf-8');
  fs.writeFileSync(path.join(BUILD_OUT_DIR, 'public', 'llms-full.txt'), fullContent, 'utf-8');

  console.log(`  ✓ llms.txt & llms-full.txt generated in public/ and .temp_build/`);
}

function generateSitemap(articlesList) {
  const today = new Date().toISOString().split('T')[0];
  let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n        xmlns:xhtml="http://www.w3.org/1999/xhtml"\n        xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n`;

  STATIC_ROUTES.forEach(route => {
    const isEn = route.startsWith('/en/');
    const zhRoute = isEn ? (route.replace(/^\/en/, '') || '/') : route;
    const enRoute = isEn ? route : ('/en' + (route === '/' ? '/' : route));
    const isHome = route === '/' || route === '/en/';
    const isArticles = route === '/articles/' || route === '/en/articles/';
    const isTools = route === '/tools/' || route === '/en/tools/';
    const isModels = route === '/models/' || route === '/en/models/';

    xml += `  <url>
    <loc>${SITE_URL}${route === '/' ? '/' : route}</loc>
    <xhtml:link rel="alternate" hreflang="zh" href="${SITE_URL}${zhRoute}" />
    <xhtml:link rel="alternate" hreflang="en" href="${SITE_URL}${enRoute}" />
    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}${zhRoute}" />
    <lastmod>${today}</lastmod>
    <changefreq>${isHome || isArticles ? 'daily' : (isTools || isModels ? 'weekly' : 'monthly')}</changefreq>
    <priority>${isHome ? '1.0' : (isArticles || isTools ? '0.9' : (isModels ? '0.8' : '0.7'))}</priority>
  </url>\n`;
  });

  articlesList.forEach(article => {
    const zhRoute = `/articles/${article.slug}/`;
    const enRoute = `/en/articles/${article.slug}/`;
    const selfRoute = article.isEn ? enRoute : zhRoute;

    xml += `  <url>
    <loc>${SITE_URL}${selfRoute}</loc>
    <xhtml:link rel="alternate" hreflang="zh" href="${SITE_URL}${zhRoute}" />
    <xhtml:link rel="alternate" hreflang="en" href="${SITE_URL}${enRoute}" />
    <xhtml:link rel="alternate" hreflang="x-default" href="${SITE_URL}${zhRoute}" />
    <lastmod>${article.modifiedIsoDate || article.isoDate}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.8</priority>
    <image:image>
      <image:loc>${article.ogImageUrl}</image:loc>
      <image:title>${escapeHtml(article.title)}</image:title>
      <image:caption>${escapeHtml(article.description)}</image:caption>
    </image:image>
  </url>\n`;
  });

  xml += '</urlset>\n';

  const outPath = path.join(BUILD_OUT_DIR, 'public', 'sitemap.xml');
  const repoOutPath = path.join(PUBLIC_DIR, 'sitemap.xml');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.mkdirSync(path.dirname(repoOutPath), { recursive: true });
  fs.writeFileSync(outPath, xml, 'utf-8');
  fs.writeFileSync(repoOutPath, xml, 'utf-8');
  console.log(`  ✓ public/sitemap.xml (${STATIC_ROUTES.size + articlesList.length} URLs)`);
}

function generateRssFeed(articlesList, isEn = false) {
  if (articlesList.length === 0 && isEn) return;

  const siteName = isEn ? enLocales.meta.siteName : zhLocales.meta.siteName;
  const channelLink = isEn ? `${SITE_URL}/en/` : `${SITE_URL}/`;
  const feedPath = isEn ? '/en/feed.xml' : '/feed.xml';
  const outPath = isEn
    ? path.join(BUILD_OUT_DIR, 'public', 'en', 'feed.xml')
    : path.join(BUILD_OUT_DIR, 'public', 'feed.xml');
  const repoOutPath = isEn
    ? path.join(ROOT, 'public', 'en', 'feed.xml')
    : path.join(ROOT, 'public', 'feed.xml');
  const title = siteName;
  const desc = isEn ? enLocales.meta.home.desc : zhLocales.meta.home.desc;
  const lang = isEn ? 'en' : 'zh-CN';
  const pubDate = new Date().toUTCString();

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.mkdirSync(path.dirname(repoOutPath), { recursive: true });

  let xml = `<?xml version="1.0" encoding="UTF-8" ?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/">\n<channel>\n  <title>${escapeHtml(title)}</title>\n  <link>${channelLink}</link>\n  <description>${escapeHtml(desc)}</description>\n  <language>${lang}</language>\n  <pubDate>${pubDate}</pubDate>\n  <atom:link href="${SITE_URL}${feedPath}" rel="self" type="application/rss+xml" />\n`;

  articlesList.forEach(article => {
    const slugPrefix = article.isEn ? '/en/articles/' : '/articles/';
    xml += `  <item>
    <title>${escapeHtml(article.title)}</title>
    <link>${SITE_URL}${slugPrefix}${article.slug}/</link>
    <guid>${SITE_URL}${slugPrefix}${article.slug}/</guid>
    <pubDate>${new Date(article.isoDate).toUTCString()}</pubDate>
    <dc:creator>ifnodoraemon</dc:creator>
    <category>${escapeHtml(article.tag)}</category>
    <description>${escapeHtml(article.description)}</description>
    <enclosure url="${article.ogImageUrl}" length="150000" type="image/png" />
  </item>
`;
  });

  xml += '</channel>\n</rss>\n';

  fs.writeFileSync(outPath, xml, 'utf-8');
  fs.writeFileSync(repoOutPath, xml, 'utf-8');
  console.log(`  ✓ public${feedPath}`);
}

function generateOgImage(article) {
  const langSegment = article.isEn ? 'en' : 'zh';
  const ogDir = path.join(BUILD_OUT_DIR, 'public', 'og', langSegment);
  const ogPath = `/og/${langSegment}/${article.slug}.svg`;
  const outPath = path.join(ogDir, `${article.slug}.svg`);
  const titleLines = wrapOgText(article.title, article.isEn ? 26 : 16, 3);
  const descLines = wrapOgText(article.description, article.isEn ? 44 : 24, 2);
  const titleDy = 56;
  const descDy = 32;

  const titleTspans = titleLines.map((line, index) => (
    `<tspan x="88" dy="${index === 0 ? 0 : titleDy}">${escapeHtml(line)}</tspan>`
  )).join('');
  const descTspans = descLines.map((line, index) => (
    `<tspan x="88" dy="${index === 0 ? 0 : descDy}">${escapeHtml(line)}</tspan>`
  )).join('');

  const tagWidth = Math.max(160, Math.round(article.tag.length * 14 + 48));
  const brandText = article.isEn ? 'LLM SYSTEMS ARCHITECTURE' : '智算架构志';

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-labelledby="title desc">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#06060b" />
      <stop offset="100%" stop-color="#13131c" />
    </linearGradient>
    <linearGradient id="accent" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#6366f1" />
      <stop offset="100%" stop-color="#22d3ee" />
    </linearGradient>
    <filter id="glow">
      <feGaussianBlur stdDeviation="22" result="blur" />
      <feMerge>
        <feMergeNode in="blur" />
        <feMergeNode in="SourceGraphic" />
      </feMerge>
    </filter>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)" />
  <rect x="56" y="56" width="1088" height="518" rx="28" fill="rgba(13,13,20,0.94)" stroke="rgba(255,255,255,0.08)" />
  <rect x="88" y="88" width="220" height="8" rx="4" fill="url(#accent)" filter="url(#glow)" />
  <circle cx="1036" cy="122" r="132" fill="rgba(99,102,241,0.14)" />
  <circle cx="1110" cy="498" r="112" fill="rgba(34,211,238,0.12)" />
  <text id="title" x="88" y="176" fill="#e4e4e7" font-size="56" font-weight="700" font-family="Inter, Noto Sans SC, sans-serif">${titleTspans}</text>
  <text id="desc" x="88" y="398" fill="#a1a1aa" font-size="26" font-weight="500" font-family="Inter, Noto Sans SC, sans-serif">${descTspans}</text>
  <rect x="88" y="492" width="${tagWidth}" height="52" rx="26" fill="rgba(99,102,241,0.14)" stroke="rgba(99,102,241,0.28)" />
  <text x="114" y="525" fill="#818cf8" font-size="22" font-weight="700" font-family="JetBrains Mono, monospace">${escapeHtml(article.tag)}</text>
  <text x="88" y="566" fill="#71717a" font-size="20" font-weight="500" font-family="JetBrains Mono, monospace">${escapeHtml(article.dateFormatted)}</text>
  <text x="1100" y="562" text-anchor="end" fill="#22d3ee" font-size="22" font-weight="700" font-family="JetBrains Mono, monospace">${escapeHtml(brandText)}</text>
</svg>`;

  fs.mkdirSync(ogDir, { recursive: true });
  fs.writeFileSync(outPath, svg, 'utf-8');
  return ogPath;
}

function wrapOgText(text, maxChars, maxLines) {
  const normalizedText = String(text || '').trim().replace(/\s+/g, ' ');
  if (!normalizedText) return [];

  const isCjk = /[\u4e00-\u9fff]/.test(normalizedText);
  const units = isCjk ? Array.from(normalizedText) : normalizedText.split(' ');
  const lines = [];
  let currentLine = '';
  let index = 0;

  while (index < units.length && lines.length < maxLines) {
    const unit = units[index];
    const candidate = currentLine
      ? `${currentLine}${isCjk ? '' : ' '}${unit}`
      : unit;

    if (candidate.length <= maxChars || !currentLine) {
      currentLine = candidate;
      index += 1;
      continue;
    }

    lines.push(currentLine);
    currentLine = '';
  }

  if (currentLine && lines.length < maxLines) {
    lines.push(currentLine);
  }

  if (index < units.length && lines.length > 0) {
    const lastLine = lines[lines.length - 1].replace(/[.…]+$/g, '');
    lines[lines.length - 1] = `${lastLine.slice(0, Math.max(1, maxChars - 1))}…`;
  }

  return lines;
}

function isExternalTarget(target) {
  return /^(https?:\/\/|mailto:|tel:|#)/i.test(target);
}

function hasFileExtension(target) {
  return path.posix.extname(target) !== '';
}

function stripQueryAndHash(target) {
  return target.split('#')[0].split('?')[0];
}

function normalizeRoute(route) {
  if (!route) return '/';
  const normalized = route.startsWith('/') ? route : `/${route}`;
  return normalized.endsWith('/') ? normalized : `${normalized}/`;
}

function resolveSiteAssetPath(target) {
  const cleanTarget = target.replace(/^\/+/, '');
  const candidates = [
    path.join(ROOT, cleanTarget),
    path.join(ROOT, 'public', cleanTarget),
  ];

  return candidates.find(candidate => fs.existsSync(candidate)) || null;
}

function normalizeComparableFrontmatterValue(field, value) {
  if (field === 'date') {
    if (!value) return '';
    return new Date(value).toISOString().split('T')[0];
  }

  return value ?? '';
}

function toSiteUrl(resourcePath) {
  if (/^https?:\/\//.test(resourcePath)) return resourcePath;
  return `${SITE_URL}${resourcePath.startsWith('/') ? resourcePath : `/${resourcePath}`}`;
}

function applyTemplate(templateHtml, replacements) {
  return Object.entries(replacements).reduce(
    (html, [key, value]) => html.split(`{{${key}}}`).join(value),
    templateHtml,
  );
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}


function generateFaqSchema(markdown, frontmatterFaq) {
  if (Array.isArray(frontmatterFaq) && frontmatterFaq.length > 0) {
    const qaPairs = frontmatterFaq
      .map(item => ({
        question: String(item.question || item.q || '').trim(),
        answer: cleanFaqAnswer(String(item.answer || item.a || ''))
      }))
      .filter(item => item.question && item.answer);

    if (qaPairs.length > 0) {
      return formatFaqJsonLd(qaPairs);
    }
  }

  const faqSectionRegex = /^##\s+(?:常见问题|FAQ|Frequently Asked Questions|常见疑问)[^\n]*\n([\s\S]*?)(?=(?:^##\s+[^\n#])|(?![\s\S]))/gim;
  const sectionMatches = [...markdown.matchAll(faqSectionRegex)];
  if (sectionMatches.length === 0) return '';

  const qaPairs = [];
  const seenQuestions = new Set();
  const qRegex = /^###\s+(?:Q\d*[:：]\s*|问题\d*[:：]\s*)?([^\n]+)\n+([\s\S]*?)(?=(?:^###\s+)|(?![\s\S]))/gm;

  for (const sec of sectionMatches) {
    const targetText = sec[1];
    qRegex.lastIndex = 0;
    let match;
    while ((match = qRegex.exec(targetText)) !== null) {
      const question = match[1].trim();
      const answer = cleanFaqAnswer(match[2]);
      if (question && answer && !seenQuestions.has(question)) {
        seenQuestions.add(question);
        qaPairs.push({ question, answer });
      }
    }
  }

  if (qaPairs.length === 0) return '';
  return formatFaqJsonLd(qaPairs);
}

function cleanFaqAnswer(raw) {
  let answer = String(raw || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#+\s+/gm, '')
    .replace(/\s*\n+\s*/g, ' ')
    .trim();

  if (answer.length > 600) {
    answer = answer.slice(0, 600) + '...';
  }
  return answer;
}

function formatFaqJsonLd(qaPairs) {
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    'mainEntity': qaPairs.map(qa => ({
      '@type': 'Question',
      'name': qa.question,
      'acceptedAnswer': {
        '@type': 'Answer',
        'text': qa.answer
      }
    }))
  };
  return `<script type="application/ld+json">\n${JSON.stringify(schema, null, 2)}\n  </script>`;
}
