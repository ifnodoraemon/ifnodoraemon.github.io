import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractMarkdownTargets } from '../scripts/markdown-targets.js';
import { services, marketplaceLinks, primaryMarketplace } from '../src/locales/services.js';

import {
  getPageState,
  getSearchIndexPath,
  highlightSearchMatches,
  isEnglishPath,
  stripLangPrefix,
} from '../src/assets/js/utils/site.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('article link validation ignores code and retains real and reference links', () => {
  const markdown = [
    '```python',
    'delta = self.nodes[node](AgentState(copy.deepcopy(state)))',
    '[not a link](/missing-code-asset.py)',
    '```',
    '`[also code](/missing-inline-asset.py)`',
    '[real](/articles/build-lightweight-agent-framework/)',
    '[reference][example]',
    '![diagram](/og/zh/agent-runtime-practices.png)',
    '',
    '[example]: /examples/agents/state_graph.py',
  ].join('\n');
  assert.deepEqual(extractMarkdownTargets(markdown), [
    '/articles/build-lightweight-agent-framework/',
    '/examples/agents/state_graph.py',
    '/og/zh/agent-runtime-practices.png',
  ]);
});

test('route helpers normalize zh and en paths consistently', () => {
  assert.equal(isEnglishPath('/en/articles/'), true);
  assert.equal(isEnglishPath('/articles/'), false);
  assert.equal(stripLangPrefix('/en/about/'), '/about/');
  assert.equal(stripLangPrefix('/en'), '/');
  assert.deepEqual(getPageState('/articles/'), {
    activePage: 'articles',
    footerStyle: 'simple',
    normalizedPath: '/articles/',
  });
  assert.deepEqual(getPageState('/en/models/'), {
    activePage: 'models',
    footerStyle: 'simple',
    normalizedPath: '/models/',
  });
  assert.deepEqual(getPageState('/tools/'), {
    activePage: 'tools',
    footerStyle: 'simple',
    normalizedPath: '/tools/',
  });
  assert.deepEqual(getPageState('/en/tools/'), {
    activePage: 'tools',
    footerStyle: 'simple',
    normalizedPath: '/tools/',
  });
  assert.deepEqual(getPageState('/en/services/'), {
    activePage: 'services',
    footerStyle: 'full',
    normalizedPath: '/services/',
  });
  assert.deepEqual(getPageState('/en/articles/agent-runtime-practices/'), {
    activePage: '',
    footerStyle: 'simple',
    normalizedPath: '/articles/agent-runtime-practices/',
  });
});

test('search highlighter escapes regex characters safely', () => {
  const highlighted = highlightSearchMatches('Promptfoo (CI) guide', 'promptfoo (ci)');
  assert.match(highlighted, /<mark>Promptfoo<\/mark>/i);
  assert.match(highlighted, /<mark>\(CI\)<\/mark>/);
});

test('deploy workflow runs the full build and smoke checks', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy.yml'), 'utf-8');
  assert.match(workflow, /run:\s+npm run build/);
  assert.match(workflow, /run:\s+npm run test:smoke/);
  assert.ok(!workflow.includes('npx vite build'));
});

test('build outputs include root search index and generated article OG images', () => {
  const searchIndexPath = path.join(ROOT, 'dist', getSearchIndexPath().replace(/^\//, ''));
  const zhOgPath = path.join(ROOT, 'dist', 'og', 'zh', 'agent-runtime-practices.svg');
  const enOgPath = path.join(ROOT, 'dist', 'og', 'en', 'agent-runtime-practices.svg');

  assert.ok(fs.existsSync(searchIndexPath), 'expected dist/search-index.json to exist');
  assert.ok(fs.existsSync(zhOgPath), 'expected zh OG image to exist');
  assert.ok(fs.existsSync(enOgPath), 'expected en OG image to exist');
});

test('agent implementation articles are published and discoverable in both languages', () => {
  const examples = {
    'build-lightweight-agent-framework': 'state_graph',
    'advanced-agent-tool-use-and-function-calling': 'tool_runtime',
    'multi-agent-collaboration-and-concurrency': 'actor_runtime',
  };
  const sitemap = fs.readFileSync(path.join(ROOT, 'dist', 'sitemap.xml'), 'utf-8');
  const searchIndex = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'search-index.json'), 'utf-8'));

  for (const [slug, example] of Object.entries(examples)) {
    const download = `examples/agents/${example}.py`;
    assert.equal(
      fs.readFileSync(path.join(ROOT, 'dist', download), 'utf-8'),
      fs.readFileSync(path.join(ROOT, 'public', download), 'utf-8'),
      `expected the full downloadable ${example} example`,
    );
    for (const lang of ['zh', 'en']) {
      const prefix = lang === 'en' ? '/en' : '';
      const route = `${prefix}/articles/${slug}/`;
      const canonical = `https://blog.llmgo.top${route}`;
      const html = fs.readFileSync(path.join(ROOT, 'dist', route, 'index.html'), 'utf-8');
      const listing = fs.readFileSync(path.join(ROOT, 'dist', prefix, 'articles', 'index.html'), 'utf-8');
      const feed = fs.readFileSync(path.join(ROOT, 'dist', prefix, 'feed.xml'), 'utf-8');

      assert.ok(html.includes(`<link rel="canonical" href="${canonical}"`), `${route} canonical`);
      for (const [alternateLang, alternatePrefix] of [['zh', ''], ['en', '/en'], ['x-default', '']]) {
        assert.ok(html.includes(`hreflang="${alternateLang}" href="https://blog.llmgo.top${alternatePrefix}/articles/${slug}/"`), `${route} ${alternateLang} alternate`);
      }
      assert.ok(sitemap.includes(`<loc>${canonical}</loc>`), `${route} sitemap`);
      assert.ok(feed.includes(`<link>${canonical}</link>`), `${route} RSS`);
      assert.ok(listing.includes(`href="${route}"`), `${route} article listing`);
      assert.ok(searchIndex.some(item => item.url === route && item.lang === lang && item.series), `${route} searchable series entry`);
      assert.ok(html.includes(`/examples/agents/${example}.py`), `${route} download link`);
      assert.match(html, /class="series-card/);
      assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'og', lang, `${slug}.png`)), `${route} OG image`);

      const blocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
        .map(match => JSON.parse(match[1]));
      const schema = blocks.find(block => block['@type'] === 'TechArticle');
      const filename = `${slug}${lang === 'en' ? '.en' : ''}.md`;
      const source = fs.readFileSync(path.join(ROOT, 'content', lang, 'articles', filename), 'utf-8');
      assert.equal(schema.datePublished.slice(0, 10), source.match(/^date: (\S+)/m)[1]);
      assert.equal(schema.dateModified.slice(0, 10), source.match(/^updated: (\S+)/m)[1]);
    }
  }
});

test('built assets reference the correct search index path and article pages include related content', () => {
  const assetsDir = path.join(ROOT, 'dist', 'assets');
  const mainBundles = fs.readdirSync(assetsDir).filter(file => file.startsWith('main-') && file.endsWith('.js'));
  assert.ok(mainBundles.length > 0, 'expected at least one built main bundle');

  const bundledJs = mainBundles
    .map(file => fs.readFileSync(path.join(assetsDir, file), 'utf-8'))
    .join('\n');
  assert.match(bundledJs, /\/search-index\.json/);
  assert.ok(!bundledJs.includes('/public/search-index.json'));

  const zhArticleHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'agent-runtime-practices', 'index.html'), 'utf-8');
  const enArticleHtml = fs.readFileSync(path.join(ROOT, 'dist', 'en', 'articles', 'agent-runtime-practices', 'index.html'), 'utf-8');

  assert.match(zhArticleHtml, /class="article-related fade-in"/);
  assert.match(zhArticleHtml, /\/og\/zh\/agent-runtime-practices\.svg/);
  assert.match(enArticleHtml, /class="article-related fade-in"/);
  assert.match(enArticleHtml, /\/og\/en\/agent-runtime-practices\.svg/);
});

test('build outputs include IndexNow key and articles with FAQPage / TechArticle schema', () => {
  const indexNowKeyPath = path.join(ROOT, 'dist', 'd0b17a8c4e6f9a2b5d8e1f4c7a0b3e6f.txt');
  assert.ok(fs.existsSync(indexNowKeyPath), 'expected dist IndexNow key file to exist');
  assert.equal(fs.readFileSync(indexNowKeyPath, 'utf-8'), 'd0b17a8c4e6f9a2b5d8e1f4c7a0b3e6f');
  assert.equal(fs.statSync(indexNowKeyPath).size, 32, 'IndexNow key must not have trailing whitespace or newline');

  const vllmHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'vllm-serving-guide', 'index.html'), 'utf-8');
  assert.match(vllmHtml, /"@type":\s*"TechArticle"/);
  assert.match(vllmHtml, /"@type":\s*"FAQPage"/);
  assert.match(vllmHtml, /"url":\s*"https:\/\/blog\.llmgo\.top\/og-image\.png"/);

  const distArticles = [
    ...fs.readdirSync(path.join(ROOT, 'dist', 'articles')).map(d => path.join(ROOT, 'dist', 'articles', d, 'index.html')),
    ...fs.readdirSync(path.join(ROOT, 'dist', 'en', 'articles')).map(d => path.join(ROOT, 'dist', 'en', 'articles', d, 'index.html')),
  ].filter(f => fs.existsSync(f) && fs.statSync(f).isFile());

  const expectedCount = fs.readdirSync(path.join(ROOT, 'content', 'zh', 'articles')).filter(f => f.endsWith('.md')).length +
    fs.readdirSync(path.join(ROOT, 'content', 'en', 'articles')).filter(f => f.endsWith('.md')).length;

  assert.equal(distArticles.length, expectedCount, `expected ${expectedCount} built articles`);

  for (const file of distArticles) {
    const html = fs.readFileSync(file, 'utf-8');
    const jsonLdBlocks = [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)];
    let foundFaq = false;
    let foundTechArticle = false;

    for (const block of jsonLdBlocks) {
      const parsed = JSON.parse(block[1]);
      if (parsed['@type'] === 'FAQPage') foundFaq = true;
      if (parsed['@type'] === 'TechArticle') {
        foundTechArticle = true;
        assert.match(parsed.datePublished, /^\d{4}-\d{2}-\d{2}$/, `ISO publication date in ${file}`);
        assert.match(parsed.dateModified, /^\d{4}-\d{2}-\d{2}$/, `ISO modification date in ${file}`);
      }
    }

    assert.ok(foundFaq, `expected FAQPage schema in ${file}`);
    assert.ok(foundTechArticle, `expected TechArticle schema in ${file}`);
  }
});

test('built CSS preserves critical responsive layout styles and mobile components', () => {
  const assetsDir = path.join(ROOT, 'dist', 'assets');
  const cssFile = fs.readdirSync(assetsDir).find(file => file.startsWith('main-') && file.endsWith('.css'));
  assert.ok(cssFile, 'expected built main css bundle');

  const css = fs.readFileSync(path.join(assetsDir, cssFile), 'utf-8');
  const requiredStyles = [
    'toc-container',
    'article-list-item',
    'filter-btn',
    'usecase-grid',
    'usecase-card',
    'timeline',
    'about-terminal-body',
    'katex-display',
  ];

  for (const style of requiredStyles) {
    assert.ok(css.includes(style), `expected built CSS to contain "${style}"`);
  }
});

test('mobile navigation dropdown preserves containing block safety and responsive styles', () => {
  const assetsDir = path.join(ROOT, 'dist', 'assets');
  const cssFile = fs.readdirSync(assetsDir).find(file => file.startsWith('main-') && file.endsWith('.css'));
  assert.ok(cssFile, 'expected built main css bundle');

  const css = fs.readFileSync(path.join(assetsDir, cssFile), 'utf-8');
  assert.ok(css.includes('.nav-links-main'), 'expected .nav-links-main container');
  assert.ok(css.includes('.nav-links-extra'), 'expected .nav-links-extra container');
  assert.ok(/\.navbar:?:before/.test(css), 'expected navbar background blur on pseudo element');
  assert.ok(css.includes('.menu-toggle.active'), 'expected animated active hamburger icon');
});

test('renderNav initializes mobile navigation and toggles dropdown state correctly', async () => {
  const { renderNav } = await import('../src/assets/js/components/nav.js');

  const classList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      toggle: (c) => {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c);
        return true;
      },
      contains: (c) => set.has(c)
    };
  };

  const mockToggle = {
    classList: classList(),
    attrs: {},
    setAttribute: function(k, v) { this.attrs[k] = v; },
    addEventListener: function(evt, fn) { if (evt === 'click') this.onclick = fn; }
  };

  const mockLinks = {
    classList: classList(),
    querySelectorAll: () => [],
    addEventListener: () => {}
  };

  const mockNav = {
    classList: classList(),
    setAttribute: () => {},
    innerHTML: '',
    querySelector: function(sel) {
      if (sel === '#menu-toggle') return mockToggle;
      if (sel === '#nav-links') return mockLinks;
      return null;
    },
    contains: () => false
  };

  const originalWindow = global.window;
  const originalDocument = global.document;

  global.window = {
    location: { pathname: '/', search: '', hash: '' },
    innerWidth: 375,
    addEventListener: () => {}
  };

  global.document = {
    body: { classList: classList() },
    documentElement: { classList: classList() },
    getElementById: (id) => id === 'navbar' ? mockNav : null,
    addEventListener: () => {}
  };

  try {
    renderNav('home');

    assert.ok(mockNav.innerHTML.includes('class="nav-links-main"'));
    assert.ok(mockNav.innerHTML.includes('class="nav-links-extra"'));
    assert.ok(mockNav.innerHTML.includes('id="menu-toggle"'));

    // Open dropdown
    mockToggle.onclick({ stopPropagation: () => {} });
    assert.equal(mockToggle.classList.contains('active'), true);
    assert.equal(mockLinks.classList.contains('open'), true);
    assert.equal(mockNav.classList.contains('menu-open'), true);
    assert.equal(mockToggle.attrs['aria-expanded'], 'true');

    // Close via toggle click
    mockToggle.onclick({ stopPropagation: () => {} });
    assert.equal(mockToggle.classList.contains('active'), false);
    assert.equal(mockLinks.classList.contains('open'), false);
    assert.equal(mockNav.classList.contains('menu-open'), false);
    assert.equal(mockToggle.attrs['aria-expanded'], 'false');
  } finally {
    global.window = originalWindow;
    global.document = originalDocument;
  }
});

test('math formulas are rendered with KaTeX without unparsed delimiters', () => {
  const grpoHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'test-time-compute-grpo', 'index.html'), 'utf-8');
  assert.ok(grpoHtml.includes('class="katex"'), 'expected KaTeX inline elements');
  assert.ok(grpoHtml.includes('class="katex-display"'), 'expected KaTeX display elements');
  assert.ok(!grpoHtml.includes('$A_i$'), 'raw $A_i$ should not remain unparsed');
  assert.ok(!grpoHtml.includes('$$D_{KL}'), 'raw $$D_{KL} should not remain unparsed');

  // Verify complex division/fraction formula in tables
  const flashHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'flashattention-flashinfer-kernel-evolution', 'index.html'), 'utf-8');
  assert.ok(!flashHtml.includes('$O(N^2 d / M)$'), 'complex formula $O(N^2 d / M)$ should be parsed into KaTeX');

  // Verify GitHub-style markdown alerts
  const overlayHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'docker-internals-namespace-cgroups-overlayfs', 'index.html'), 'utf-8');
  assert.ok(overlayHtml.includes('class="markdown-alert markdown-alert-warning"'), 'expected rendered markdown-alert');
  assert.ok(!overlayHtml.includes('[!WARNING]'), 'raw [!WARNING] tag should not remain unparsed');

  assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'vendor', 'katex', 'katex.min.css')), 'expected vendor katex css');
});

test('build outputs include 404 pages and no uncompiled template variables leak into dist HTML', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'dist', '404.html')), 'expected dist/404.html');
  assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'en', '404.html')), 'expected dist/en/404.html');

  const grpoHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'test-time-compute-grpo', 'index.html'), 'utf-8');
  assert.ok(grpoHtml.includes('content="zh_CN"'), 'expected resolved zh_CN og:locale');
  assert.ok(!grpoHtml.includes('{{#if'), 'no uncompiled Handlebars if tags');

  const grpoEnHtml = fs.readFileSync(path.join(ROOT, 'dist', 'en', 'articles', 'test-time-compute-grpo', 'index.html'), 'utf-8');
  assert.ok(grpoEnHtml.includes('content="en_US"'), 'expected resolved en_US og:locale');
});

test('all pages include valid RSS alternate links and feeds are generated correctly', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'feed.xml')), 'expected dist/feed.xml');
  assert.ok(fs.existsSync(path.join(ROOT, 'dist', 'en', 'feed.xml')), 'expected dist/en/feed.xml');

  const zhFeed = fs.readFileSync(path.join(ROOT, 'dist', 'feed.xml'), 'utf-8');
  const enFeed = fs.readFileSync(path.join(ROOT, 'dist', 'en', 'feed.xml'), 'utf-8');

  assert.match(zhFeed, /<title>智算架构志<\/title>/);
  assert.match(zhFeed, /<link>https:\/\/blog\.llmgo\.top\/<\/link>/);
  assert.match(enFeed, /<title>LLM Systems Architecture<\/title>/);
  assert.match(enFeed, /<link>https:\/\/blog\.llmgo\.top\/en\/<\/link>/);

  const samplePages = [
    path.join(ROOT, 'dist', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'index.html'),
    path.join(ROOT, 'dist', 'about', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'about', 'index.html'),
    path.join(ROOT, 'dist', 'models', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'models', 'index.html'),
    path.join(ROOT, 'dist', 'projects', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'projects', 'index.html'),
    path.join(ROOT, 'dist', 'tools', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'tools', 'index.html'),
    path.join(ROOT, 'dist', 'articles', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'articles', 'index.html'),
    path.join(ROOT, 'dist', 'articles', 'vllm-serving-guide', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'articles', 'vllm-serving-guide', 'index.html'),
  ];

  for (const p of samplePages) {
    const html = fs.readFileSync(p, 'utf-8');
    assert.match(html, /<link\s+rel="alternate"\s+type="application\/rss\+xml"/, `expected RSS alternate tag in ${p}`);
  }
});

test('tools page includes full 9-tool suite and WebApplication / FAQPage schema', () => {
  const zhToolsHtml = fs.readFileSync(path.join(ROOT, 'dist', 'tools', 'index.html'), 'utf-8');
  const enToolsHtml = fs.readFileSync(path.join(ROOT, 'dist', 'en', 'tools', 'index.html'), 'utf-8');

  // Tabs for all 9 tools
  const tabIds = [
    'tab-nav-markdown',
    'tab-nav-base64',
    'tab-nav-vram',
    'tab-nav-token',
    'tab-nav-json',
    'tab-nav-jwt',
    'tab-nav-cron',
    'tab-nav-url',
    'tab-nav-codecard'
  ];
  for (const id of tabIds) {
    assert.match(zhToolsHtml, new RegExp(`id="${id}"`), `expected ${id} in zh tools page`);
    assert.match(enToolsHtml, new RegExp(`id="${id}"`), `expected ${id} in en tools page`);
  }

  // App panels for all 9 tools
  const appIds = [
    'markdown-editor-app',
    'base64-tool-app',
    'vram-tool-app',
    'token-tool-app',
    'json-tool-app',
    'jwt-tool-app',
    'cron-tool-app',
    'url-tool-app',
    'codecard-tool-app'
  ];
  for (const id of appIds) {
    assert.match(zhToolsHtml, new RegExp(`id="${id}"`), `expected ${id} in zh tools page`);
    assert.match(enToolsHtml, new RegExp(`id="${id}"`), `expected ${id} in en tools page`);
  }

  // Schema
  assert.match(zhToolsHtml, /"@type":\s*"WebApplication"/);
  assert.match(zhToolsHtml, /"@type":\s*"FAQPage"/);
  assert.match(enToolsHtml, /"@type":\s*"WebApplication"/);
  assert.match(enToolsHtml, /"@type":\s*"FAQPage"/);

  // Vue Island App Mount Target & Bundled Scripts
  assert.match(zhToolsHtml, /id="tools-app"/);
  assert.match(enToolsHtml, /id="tools-app"/);
  assert.match(zhToolsHtml, /<script type="module" crossorigin src="\/assets\/main-[^"]+\.js">/);
  assert.match(enToolsHtml, /<script type="module" crossorigin src="\/assets\/main-[^"]+\.js">/);
});

test('code blocks have copy buttons with appropriate styling and copy-code-btn class', () => {
  const vllmHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'vllm-serving-guide', 'index.html'), 'utf-8');
  assert.match(vllmHtml, /class="copy-code-btn copy-btn"/, 'expected copy-code-btn class on copy buttons');

  const cssFile = fs.readdirSync(path.join(ROOT, 'dist', 'assets')).find(file => file.startsWith('main-') && file.endsWith('.css'));
  const css = fs.readFileSync(path.join(ROOT, 'dist', 'assets', cssFile), 'utf-8');
  assert.ok(css.includes('.copy-code-btn'), 'expected .copy-code-btn in CSS');
  assert.ok(css.includes('.article-toc-list a.active'), 'expected .article-toc-list a.active in CSS');
});

test('build outputs include valid site.webmanifest and pages link to manifest and skip link', () => {
  const manifestDist = path.join(ROOT, 'dist', 'site.webmanifest');
  assert.ok(fs.existsSync(manifestDist), 'expected dist/site.webmanifest to exist');

  const manifestData = JSON.parse(fs.readFileSync(manifestDist, 'utf-8'));
  assert.ok(manifestData.name.includes('LLM Systems Architecture'));
  assert.equal(manifestData.display, 'standalone');

  const samplePages = [
    path.join(ROOT, 'dist', 'index.html'),
    path.join(ROOT, 'dist', 'en', 'index.html'),
    path.join(ROOT, 'dist', 'about', 'index.html'),
    path.join(ROOT, 'dist', 'articles', 'index.html'),
    path.join(ROOT, 'dist', 'articles', 'vllm-serving-guide', 'index.html'),
  ];

  for (const p of samplePages) {
    const html = fs.readFileSync(p, 'utf-8');
    assert.match(html, /<link\s+rel="manifest"\s+href="\/site\.webmanifest"/, `expected manifest link in ${p}`);
  }

  const cssFile = fs.readdirSync(path.join(ROOT, 'dist', 'assets')).find(file => file.startsWith('main-') && file.endsWith('.css'));
  const css = fs.readFileSync(path.join(ROOT, 'dist', 'assets', cssFile), 'utf-8');
  assert.ok(css.includes('.skip-link'), 'expected .skip-link in CSS');
});

test('sitemap excludes verification tokens and preserves valid directory routes and AI robots policies', () => {
  const sitemapPath = path.join(ROOT, 'dist', 'sitemap.xml');
  assert.ok(fs.existsSync(sitemapPath), 'expected dist/sitemap.xml to exist');
  const sitemap = fs.readFileSync(sitemapPath, 'utf-8');

  // Must not include verification html files or malformed .html/ paths
  assert.ok(!sitemap.includes('googledb2a852f29a38330'), 'sitemap must not contain google site verification file');
  assert.ok(!sitemap.includes('404'), 'sitemap must not contain 404 page');
  assert.ok(!/\.html\//.test(sitemap), 'sitemap must not have URLs ending with .html/');

  const robotsPath = path.join(ROOT, 'dist', 'robots.txt');
  assert.ok(fs.existsSync(robotsPath), 'expected dist/robots.txt to exist');
  const robots = fs.readFileSync(robotsPath, 'utf-8');
  assert.ok(robots.includes('GPTBot'), 'robots.txt must preserve GPTBot policy');
  assert.ok(robots.includes('ClaudeBot'), 'robots.txt must preserve ClaudeBot policy');
  assert.ok(robots.includes('Sitemap: https://blog.llmgo.top/sitemap.xml'), 'robots.txt must contain sitemap link');
  assert.ok(!/^\s*(llms\.txt|llms-full\.txt)\s*:/im.test(robots), 'robots.txt must not contain non-RFC directives');
  assert.ok(!/^\s*crawl-delay\s*:/im.test(robots), 'robots.txt must not contain deprecated crawl-delay');
});

test('build outputs include valid llms.txt, enriched ItemList schema, and author E-E-A-T metadata', () => {
  const llmsPath = path.join(ROOT, 'dist', 'llms.txt');
  const llmsFullPath = path.join(ROOT, 'dist', 'llms-full.txt');

  assert.ok(fs.existsSync(llmsPath), 'expected dist/llms.txt');
  assert.ok(fs.existsSync(llmsFullPath), 'expected dist/llms-full.txt');

  const llmsContent = fs.readFileSync(llmsPath, 'utf-8');
  assert.match(llmsContent, /# 智算架构志 \/ LLM Systems Architecture/);
  assert.match(llmsContent, /AI Agent 生产级架构师手册/);
  assert.match(llmsContent, /大模型推理系统全栈/);
  assert.match(llmsContent, /大模型分布式训练、强化学习对齐与评估工程手册/);
  assert.match(llmsContent, /\/articles\/vllm-serving-guide\//);
  assert.match(llmsContent, /\/en\/articles\/vllm-serving-guide\//);

  const fullContent = fs.readFileSync(llmsFullPath, 'utf-8');
  assert.ok(fullContent.length > llmsContent.length, 'llms-full.txt should contain comprehensive details');
  assert.match(fullContent, /核心 FAQ 解答/);

  // Check ItemList schema on /articles/
  const zhArticlesListing = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'index.html'), 'utf-8');
  assert.match(zhArticlesListing, /"@type":\s*"ItemList"/);
  assert.match(zhArticlesListing, /"numberOfItems":\s*\d+/);

  // Check author authority on article
  const zhArticleHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'agent-runtime-practices', 'index.html'), 'utf-8');
  assert.match(zhArticleHtml, /"jobTitle":\s*"LLM Systems Architect"/);
  assert.match(zhArticleHtml, /"knowsAbout"/);
  assert.match(zhArticleHtml, /"isAccessibleForFree":\s*true/);
});

test('build outputs include visible breadcrumbs, twitter card attribution, speakable schema, image sitemaps, and rich RSS enclosures', () => {
  const zhArticleHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'agent-runtime-practices', 'index.html'), 'utf-8');
  assert.match(zhArticleHtml, /class="breadcrumb-trail"/);
  assert.match(zhArticleHtml, /itemscope itemtype="https:\/\/schema\.org\/BreadcrumbList"/);
  assert.match(zhArticleHtml, /name="twitter:site" content="@ifnodoraemon"/);
  assert.match(zhArticleHtml, /name="twitter:creator" content="@ifnodoraemon"/);
  assert.match(zhArticleHtml, /"SpeakableSpecification"/);
  assert.match(zhArticleHtml, /property="article:tag"/);

  const sitemap = fs.readFileSync(path.join(ROOT, 'dist', 'sitemap.xml'), 'utf-8');
  assert.match(sitemap, /xmlns:image="http:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1"/);
  assert.match(sitemap, /<image:image>/);
  assert.match(sitemap, /<image:loc>https:\/\/blog\.llmgo\.top\/og\/zh\//);

  const feedZh = fs.readFileSync(path.join(ROOT, 'dist', 'feed.xml'), 'utf-8');
  assert.match(feedZh, /xmlns:dc="http:\/\/purl\.org\/dc\/elements\/1\.1\/"/);
  assert.match(feedZh, /<dc:creator>ifnodoraemon<\/dc:creator>/);
  assert.match(feedZh, /<enclosure url="https:\/\/blog\.llmgo\.top\/og\//);
});

test('diagrams and models radar chart are bundled locally without external CDN scripts', () => {
  const mermaidArticleHtml = fs.readFileSync(path.join(ROOT, 'dist', 'articles', 'mcp-guide', 'index.html'), 'utf-8');
  assert.ok(!mermaidArticleHtml.includes('cdn.jsdelivr.net/npm/mermaid'), 'article must not import Mermaid from external CDN');
  assert.ok(!mermaidArticleHtml.includes('cdn.jsdelivr.net/npm/medium-zoom'), 'article must not load medium-zoom from external CDN');
  assert.match(mermaidArticleHtml, /<script[^>]*type="module"[^>]*src="\/assets\/mermaid-init-[^"]+\.js"/, 'article should load locally bundled mermaid-init module');

  for (const route of ['models', 'en/models']) {
    const modelsHtml = fs.readFileSync(path.join(ROOT, 'dist', route, 'index.html'), 'utf-8');
    assert.ok(!modelsHtml.includes('cdn.jsdelivr.net/npm/chart.js'), `${route} must not load Chart.js from external CDN`);
    assert.ok(modelsHtml.includes('id="models-radar-data"'), `${route} must embed radar data payload`);
    assert.match(modelsHtml, /<script[^>]*type="module"[^>]*src="\/assets\/models-radar-[^"]+\.js"/, `${route} should load locally bundled radar module`);
  }
});





test('engineering services are discoverable without inventing marketplace links', () => {
  const verifiedListing = 'https://www.upwork.com/services/product/development-it-a-targeted-fix-for-failing-python-or-go-tests-and-ci-2138090440368167099';
  assert.equal(primaryMarketplace.href, verifiedListing);
  assert.deepEqual(marketplaceLinks.map(({href}) => href), [verifiedListing]);
  const sitemap = fs.readFileSync(path.join(ROOT, 'dist', 'sitemap.xml'), 'utf-8');
  for (const prefix of ['', '/en']) {
    const html = fs.readFileSync(path.join(ROOT, 'dist', prefix, 'services', 'index.html'), 'utf-8');
    const canonical = `https://blog.llmgo.top${prefix}/services/`;
    assert.ok(html.includes(`rel="canonical" href="${canonical}"`));
    assert.ok(sitemap.includes(`<loc>${canonical}</loc>`));
    assert.match(html, /href="#project-brief"/);
    assert.match(html, /href="#work-samples"/);
    assert.match(html, /id="project-brief"/);
    assert.match(html, /id="work-samples"/);
    assert.match(html, /\$99/);
    assert.match(html, /\$249/);
    assert.match(html, /\$499/);
    for (const pr of ['gpustack/gpustack/pull/7387', 'ifnodoraemon/airoute/pull/49', 'ifnodoraemon/agent-bench/pull/1', 'ifnodoraemon/openDataAnalysis/pull/1']) {
      assert.ok(html.includes(`href="https://github.com/${pr}"`), pr);
    }
    for (const slug of ['vllm-serving-guide', 'llm-inference-slo-goodput-capacity-planning', 'advanced-agent-tool-use-and-function-calling']) {
      assert.ok(html.includes(`href="${prefix}/articles/${slug}/"`), slug);
      assert.ok(fs.existsSync(path.join(ROOT, 'dist', prefix, 'articles', slug, 'index.html')), slug);
    }
    const marketplaceHrefs = [...html.matchAll(/href="(https?:\/\/(?:www\.)?(?:upwork\.com|fiverr\.com|freelancer\.com)[^"]*)"/g)].map(match => match[1]);
    assert.equal(marketplaceHrefs.length, 3);
    assert.ok(marketplaceHrefs.every(href => href === verifiedListing));
    const hero = html.slice(html.indexOf('class="container service-hero"'), html.indexOf('id="packages"'));
    assert.ok(hero.includes(`class="btn-primary" href="${verifiedListing}"`));
    assert.ok(hero.includes(prefix ? 'Book a repair on Upwork' : '通过 Upwork 预约修复'));
    assert.match(html, /href="mailto:ifnodoraemon@gmail.com\?subject=/);
  }
  const home = fs.readFileSync(path.join(ROOT, 'dist', 'en', 'index.html'), 'utf-8');
  assert.match(home, /href="\/en\/services\/"/);
  const english = fs.readFileSync(path.join(ROOT, 'dist', 'en', 'services', 'index.html'), 'utf-8');
  assert.match(english, /Merged upstream/);
  assert.match(english, /Draft PR/);
  assert.match(english, /keep messages, contracts and payment on that platform/);
});


test('openDataAnalysis is accurately labeled as a draft in both locales', () => {
  for (const [lang, status, linkText] of [
    ['en', 'Draft PR', 'Review draft PR #1'],
    ['zh', '草稿 PR', '查看草稿 PR #1'],
  ]) {
    const evidence = services[lang].evidence.find(item => item.name === 'openDataAnalysis');
    assert.equal(evidence.status, status);
    assert.equal(evidence.linkText, linkText);
    assert.ok(!evidence.merged);
  }
});


test('literal comparison signs in article headings are escaped in both heading and TOC', () => {
  const html = fs.readFileSync(path.join(ROOT, 'dist', 'en', 'articles', 'lossless-ethernet-rocev2-dcqcn-pfc-deadlock-uec', 'index.html'), 'utf-8');
  const id = '1-keep-yellow-lights-well-before-the-gate-k-min-k-max-pfc-xoff';
  const text = 'K_min &lt; K_max &lt; PFC XOFF';
  assert.ok(html.includes(`href="#${id}"`));
  assert.ok(html.includes(`id="${id}"`));
  assert.ok(html.split(text).length === 3, 'expected escaped comparison in the heading and TOC');
  assert.doesNotMatch(html, /K_min < K_max < PFC XOFF/);
});
