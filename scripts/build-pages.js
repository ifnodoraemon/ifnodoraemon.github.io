#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Handlebars from 'handlebars';
import matter from 'gray-matter';
import { getToolsSsgHtml } from './prerender-tools.js';
import { renderStaticNav, renderStaticFooter } from './render-components.js';
import { services, marketplaceLinks, primaryMarketplace } from '../src/locales/services.js';

Handlebars.registerHelper('json', function(context) {
    return JSON.stringify(context);
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const TEMPLATES_DIR = path.join(ROOT, 'src', 'templates', 'pages');
const LOCALES_DIR = path.join(ROOT, 'src', 'locales');
const BUILD_OUT_DIR = path.join(ROOT, '.temp_build');
const PUBLIC_DIR = path.join(ROOT, 'public');

// Ensure output dirs exist
if (!fs.existsSync(BUILD_OUT_DIR)) {
  fs.mkdirSync(BUILD_OUT_DIR, { recursive: true });
}

// Copy static public assets (like favicon) to temp_build/public
const tempPublicDir = path.join(BUILD_OUT_DIR, 'public');
if (!fs.existsSync(tempPublicDir)) {
  fs.mkdirSync(tempPublicDir, { recursive: true });
}
if (fs.existsSync(PUBLIC_DIR)) {
  fs.cpSync(PUBLIC_DIR, tempPublicDir, { recursive: true });
}

// Ensure locales exist
if (!fs.existsSync(LOCALES_DIR)) {
  fs.mkdirSync(LOCALES_DIR, { recursive: true });
}

// 1. Read locale data
function readLocale(lang) {
  const filePath = path.join(LOCALES_DIR, `${lang}.json`);
  if (!fs.existsSync(filePath)) return {};
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

function getArticles(isEn) {
  const contentDir = isEn ? path.join(ROOT, 'content', 'en', 'articles') : path.join(ROOT, 'content', 'zh', 'articles');
  if (!fs.existsSync(contentDir)) return [];
  const mdFiles = fs.readdirSync(contentDir).filter(f => f.endsWith('.md'));
  const articles = [];
  for (const file of mdFiles) {
    const raw = fs.readFileSync(path.join(contentDir, file), 'utf-8');
    const { data: fm } = matter(raw);
    if (!fm.title || !fm.slug || !fm.date || !fm.description) continue;
    
    const dateObj = new Date(fm.date);
    const isoDate = dateObj.toISOString().split('T')[0];
    const dateFormatted = isoDate.replace(/-/g, '.');
    
    articles.push({
      ...fm,
      isoDate,
      dateFormatted
    });
  }
  return articles.sort((a, b) => new Date(b.date) - new Date(a.date));
}

const zhArticles = getArticles(false);
const enArticles = getArticles(true);

const zhFeatured = zhArticles.find(a => a.featured) || zhArticles[0];
const enFeatured = enArticles.find(a => a.featured) || enArticles[0];

const zhData = {
  ...readLocale('zh'),
  services: services.zh,
  marketplaceLinks,
  primaryMarketplace,
  isEn: false,
  articleCount: zhArticles.length,
  featuredArticle: zhFeatured,
  latestArticles: zhArticles.filter(a => a !== zhFeatured).slice(0, 6)
};

// Generate dynamic JSON-LD for index page
function generateBlogJsonLd(articles, isEn) {
  const locales = readLocale(isEn ? 'en' : 'zh');
  const siteName = locales.meta.siteName;
  const siteDesc = locales.meta.home.desc;
  const siteUrl = isEn ? 'https://blog.llmgo.top/en/' : 'https://blog.llmgo.top/';
  const lang = isEn ? 'en' : 'zh-CN';

  const blogPosts = articles.slice(0, 10).map(a => ({
    '@type': 'BlogPosting',
    headline: a.title,
    datePublished: a.isoDate,
    description: a.description,
    url: `https://blog.llmgo.top${isEn ? '/en' : ''}/articles/${a.slug}/`,
    author: { '@type': 'Person', name: 'ifnodoraemon', url: `https://blog.llmgo.top${isEn ? '/en' : ''}/about/` }
  }));

  return JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${siteUrl}#website`,
        name: siteName,
        alternateName: ['LLM Systems Architecture', '智算架构志', 'llmgo.top', 'ifnodoraemon'],
        url: siteUrl,
        description: siteDesc,
        inLanguage: lang,
        publisher: {
          '@type': 'Organization',
          name: siteName,
          url: 'https://blog.llmgo.top/',
          logo: {
            '@type': 'ImageObject',
            url: 'https://blog.llmgo.top/og-image.png',
            width: 1200,
            height: 630
          }
        },
        potentialAction: {
          '@type': 'SearchAction',
          target: {
            '@type': 'EntryPoint',
            urlTemplate: `https://blog.llmgo.top${isEn ? '/en' : ''}/articles/?q={search_term_string}`
          },
          'query-input': 'required name=search_term_string'
        }
      },
      {
        '@type': 'Blog',
        '@id': `${siteUrl}#blog`,
        name: siteName,
        description: siteDesc,
        url: siteUrl,
        image: 'https://blog.llmgo.top/og-image.png',
        author: {
          '@type': 'Person',
          name: 'ifnodoraemon',
          jobTitle: 'LLM Systems Architect',
          url: `https://blog.llmgo.top${isEn ? '/en' : ''}/about/`,
          sameAs: [
            'https://github.com/ifnodoraemon',
            'https://x.com/ifnodoraemon'
          ],
          knowsAbout: [
            'Artificial Intelligence',
            'Large Language Models',
            'High-Concurrency LLM Inference',
            'vLLM & SGLang',
            'DeepSeek MLA & DeepInfer',
            'Distributed Reinforcement Learning (GRPO / verl)',
            'AI Agents & Firecracker MicroVM Sandboxes',
            'Kubernetes & Cloud-Native Infrastructure',
            'InfiniBand, RDMA & SuperPoD NVL72'
          ]
        },
        publisher: {
          '@type': 'Organization',
          name: siteName,
          url: 'https://blog.llmgo.top',
          logo: {
            '@type': 'ImageObject',
            url: 'https://blog.llmgo.top/og-image.png',
            width: 1200,
            height: 630
          }
        },
        inLanguage: lang,
        dateCreated: '2026-03-05',
        blogPost: blogPosts
      }
    ]
  }, null, 4);
}

function generateToolsAppJsonLd(toolsData, isEn) {
  const siteUrl = isEn ? 'https://blog.llmgo.top/en/tools/' : 'https://blog.llmgo.top/tools/';
  const name = isEn ? 'AI & Developer All-in-One Toolbox' : 'AI 与开发者全能效率工具箱';
  const desc = toolsData ? toolsData.heroDesc : '';

  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name,
    description: desc,
    url: siteUrl,
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'All',
    browserRequirements: 'Requires JavaScript. Requires HTML5.',
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD'
    },
    author: {
      '@type': 'Person',
      name: 'ifnodoraemon',
      jobTitle: 'LLM Systems Architect',
      url: `https://blog.llmgo.top${isEn ? '/en' : ''}/about/`,
      sameAs: [
        'https://github.com/ifnodoraemon',
        'https://x.com/ifnodoraemon'
      ]
    }
  }, null, 4);
}

function generateToolsFaqJsonLd(toolsData) {
  const faqItems = (toolsData?.faqs || []).map(item => ({
    '@type': 'Question',
    name: item.q,
    acceptedAnswer: {
      '@type': 'Answer',
      text: item.a.replace(/<[^>]+>/g, '')
    }
  }));

  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqItems
  }, null, 4);
}

zhData.jsonLd = generateBlogJsonLd(zhArticles, false);
zhData.toolsAppJsonLd = generateToolsAppJsonLd(zhData.tools, false);
zhData.toolsFaqJsonLd = generateToolsFaqJsonLd(zhData.tools);

function getModelsRelatedArticles(articles, isEn) {
  const preferredSlugs = [
    'domestic-llm-comparison-2026',
    'deepinfer-deepseek-recipe-architecture',
    'deepseek-v4-kimi-k3-deployment-guide',
    'model-comparison-2026',
    'llm-evaluation-guide',
  ];
  const matched = preferredSlugs
    .map(slug => articles.find(a => a.slug === slug))
    .filter(Boolean);
  const fallback = articles.filter(a => a.category === (isEn ? 'Evaluation & Trends' : '评测与趋势'));
  const candidates = [...new Set([...matched, ...fallback, ...articles])].slice(0, 3);
  return candidates.map(a => ({
    tag: a.tag || (isEn ? 'Deep Dive' : '深度解析'),
    tagClass: a.tagClass || 'tag',
    datetime: a.isoDate,
    date: a.dateFormatted,
    title: a.title,
    desc: a.description,
    link: `${isEn ? '/en' : ''}/articles/${a.slug}/`,
  }));
}

zhData.models.relatedArticles = getModelsRelatedArticles(zhArticles, false);

const enData = {
  ...readLocale('en'),
  services: services.en,
  marketplaceLinks,
  primaryMarketplace,
  isEn: true,
  articleCount: enArticles.length,
  featuredArticle: enFeatured,
  latestArticles: enArticles.filter(a => a !== enFeatured).slice(0, 6)
};

enData.jsonLd = generateBlogJsonLd(enArticles, true);
enData.toolsAppJsonLd = generateToolsAppJsonLd(enData.tools, true);
enData.toolsFaqJsonLd = generateToolsFaqJsonLd(enData.tools);

enData.models.relatedArticles = getModelsRelatedArticles(enArticles, true);

// 2. Process template
function processTemplate(templateStr, data, isEn, pageName = 'index') {
  let activePage = pageName === 'index' ? 'home' : pageName;
  if (pageName === '404') activePage = '';

  const currentRoute = isEn
    ? (pageName === 'index' ? '/en/' : `/en/${pageName}/`)
    : (pageName === 'index' ? '/' : `/${pageName}/`);

  const navbarHtml = renderStaticNav({ isEn, activePage, currentRoute });
  const footerHtml = renderStaticFooter({ isEn, style: pageName === '404' ? 'mini' : 'full' });

  // Common global variables
  const globalData = {
    langAttr: isEn ? 'en' : 'zh-CN',
    linkPrefix: isEn ? '/en' : '',
    navbarHtml,
    footerHtml,
    ...data
  };

  const template = Handlebars.compile(templateStr);
  let html = template(globalData);

  // Ensure <nav id="navbar"> contains pre-rendered navbarHtml
  html = html.replace(
    /<nav id="navbar" class="navbar"[^>]*>([\s\S]*?)<\/nav>/,
    `<nav id="navbar" class="navbar" aria-label="${isEn ? 'Main navigation' : '主导航'}">${navbarHtml}</nav>`
  );

  // Ensure <footer id="site-footer"> contains pre-rendered footerHtml
  html = html.replace(
    /<footer id="site-footer" class="footer"[^>]*>([\s\S]*?)<\/footer>/,
    `<footer id="site-footer" class="footer">${footerHtml}</footer>`
  );

  return html;
}

// 3. Main build loop
async function buildPages() {
  if (!fs.existsSync(TEMPLATES_DIR)) {
    console.error(`Templates directory not found: ${TEMPLATES_DIR}`);
    return;
  }

  const templates = fs.readdirSync(TEMPLATES_DIR).filter(f => f.endsWith('.html'));

  console.log(`📝 Building ${templates.length} static pages using Handlebars & Vue SSG...`);

  // Prerender Vue SSG for tools page
  const { zhHtml: toolsZhHtml, enHtml: toolsEnHtml } = await getToolsSsgHtml();
  zhData.toolsAppSsgHtml = toolsZhHtml;
  enData.toolsAppSsgHtml = toolsEnHtml;

  for (const templateFile of templates) {
    const templatePath = path.join(TEMPLATES_DIR, templateFile);
    const templateStr = fs.readFileSync(templatePath, 'utf-8');

    const pageName = templateFile.replace('.html', ''); // e.g., 'index', 'about'

    // Build ZH version
    const zhHtml = processTemplate(templateStr, zhData, false, pageName);
    // Build EN version
    const enHtml = processTemplate(templateStr, enData, true, pageName);

    // Determine output paths
    let outZhDir = BUILD_OUT_DIR;
    let outEnDir = path.join(BUILD_OUT_DIR, 'en');

    if (pageName === '404') {
      fs.mkdirSync(outEnDir, { recursive: true });
      fs.writeFileSync(path.join(BUILD_OUT_DIR, '404.html'), zhHtml, 'utf-8');
      fs.writeFileSync(path.join(outEnDir, '404.html'), enHtml, 'utf-8');
      console.log(`  ✓ Built /404.html and /en/404.html`);
      continue;
    } else if (pageName !== 'index') {
      outZhDir = path.join(BUILD_OUT_DIR, pageName);
      outEnDir = path.join(BUILD_OUT_DIR, 'en', pageName);
    }

    fs.mkdirSync(outZhDir, { recursive: true });
    fs.mkdirSync(outEnDir, { recursive: true });

    fs.writeFileSync(path.join(outZhDir, 'index.html'), zhHtml, 'utf-8');
    fs.writeFileSync(path.join(outEnDir, 'index.html'), enHtml, 'utf-8');

    console.log(`  ✓ Built /${pageName !== 'index' ? pageName + '/' : ''} and /en/${pageName !== 'index' ? pageName + '/' : ''}`);
  }
}

await buildPages();
