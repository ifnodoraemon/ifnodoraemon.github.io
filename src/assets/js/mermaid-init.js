import mermaid from 'mermaid';

export const MERMAID_DARK_CONFIG = {
  startOnLoad: false,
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
    actorBkg: '#1e1e3a',
    actorBorder: '#6366f1',
    actorTextColor: '#e2e8f0',
    actorLineColor: '#64748b',
    signalColor: '#818cf8',
    signalTextColor: '#e2e8f0',
    labelBoxBkgColor: '#1a1a2e',
    labelBoxBorderColor: '#6366f1',
    labelTextColor: '#e2e8f0',
    noteBkgColor: '#252647',
    noteTextColor: '#e2e8f0',
    noteBorderColor: '#6366f1',
    fontFamily: 'Inter, Noto Sans SC, sans-serif',
    fontSize: '14px',
  },
};

let initialized = false;
let lightboxState = null;

function ensureInitialized() {
  if (!initialized) {
    mermaid.initialize(MERMAID_DARK_CONFIG);
    initialized = true;
  }
}

function getOrCreateLightbox() {
  if (lightboxState) return lightboxState;

  let overlay = document.getElementById('mermaid-lightbox-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'mermaid-lightbox-overlay';
    overlay.className = 'mermaid-lightbox-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Enlarged Mermaid diagram');
    overlay.innerHTML = `
      <div class="mermaid-lightbox-dialog">
        <div class="mermaid-lightbox-toolbar">
          <span class="mermaid-lightbox-hint">Diagram Preview</span>
          <div class="mermaid-lightbox-controls">
            <button type="button" class="mermaid-lb-btn" data-action="zoom-out" aria-label="Zoom out">−</button>
            <button type="button" class="mermaid-lb-btn mermaid-lb-scale" data-action="zoom-reset" aria-label="Reset zoom">100%</button>
            <button type="button" class="mermaid-lb-btn" data-action="zoom-in" aria-label="Zoom in">+</button>
            <button type="button" class="mermaid-lb-btn mermaid-lb-close" data-action="close" aria-label="Close diagram preview">×</button>
          </div>
        </div>
        <div class="mermaid-lightbox-stage">
          <div class="mermaid-lightbox-canvas"></div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
  }

  const canvas = overlay.querySelector('.mermaid-lightbox-canvas');
  const scaleBtn = overlay.querySelector('.mermaid-lb-scale');
  const stage = overlay.querySelector('.mermaid-lightbox-stage');

  let scale = 1;
  let baseWidth = 800;

  const applyScale = () => {
    const svg = canvas.querySelector('svg');
    if (svg) {
      const targetWidth = Math.max(240, Math.round(baseWidth * scale));
      svg.style.width = `${targetWidth}px`;
      svg.style.maxWidth = 'none';
      svg.style.minWidth = '0';
      svg.style.height = 'auto';
    }
    scaleBtn.textContent = `${Math.round(scale * 100)}%`;
  };

  const close = () => {
    overlay.classList.remove('active');
    document.body.classList.remove('lightbox-open');
    canvas.innerHTML = '';
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      close();
      return;
    }
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    if (action === 'close') {
      close();
    } else if (action === 'zoom-in') {
      scale = Math.min(3, Number((scale + 0.25).toFixed(2)));
      applyScale();
    } else if (action === 'zoom-out') {
      scale = Math.max(0.4, Number((scale - 0.25).toFixed(2)));
      applyScale();
    } else if (action === 'zoom-reset') {
      scale = 1;
      applyScale();
      stage.scrollTop = 0;
      stage.scrollLeft = 0;
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay.classList.contains('active')) {
      close();
    }
  });

  const open = (sourceSvg) => {
    const clone = sourceSvg.cloneNode(true);
    const vb = clone.getAttribute('viewBox');
    let vbW = 0;
    let vbH = 0;
    if (vb) {
      const parts = vb.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && Number.isFinite(parts[2]) && parts[2] > 0) {
        vbW = parts[2];
        vbH = parts[3];
      }
    }
    clone.removeAttribute('width');
    clone.removeAttribute('height');
    clone.removeAttribute('style');
    if (vbW > 0 && vbH > 0) {
      clone.setAttribute('width', String(Math.round(vbW)));
      clone.setAttribute('height', String(Math.round(vbH)));
    }
    // Avoid duplicate element IDs inside the cloned SVG
    clone.removeAttribute('id');

    canvas.innerHTML = '';
    canvas.appendChild(clone);

    const maxFitWidth = Math.max(320, window.innerWidth * 0.88);
    if (vbW > 0) {
      baseWidth = Math.max(Math.min(vbW, maxFitWidth), Math.min(vbW * 0.9, 1400));
      if (vbW > maxFitWidth * 1.15) {
        baseWidth = Math.min(vbW, 1800);
      }
    } else {
      baseWidth = Math.min(1100, maxFitWidth);
    }

    scale = 1;
    applyScale();
    stage.scrollTop = 0;
    stage.scrollLeft = 0;
    overlay.classList.add('active');
    document.body.classList.add('lightbox-open');
  };

  lightboxState = { open, close };
  return lightboxState;
}

function attachLightbox(node) {
  if (node.dataset.mermaidZoomBound === 'true') return;
  const svg = node.querySelector('svg');
  if (!svg) return;

  node.dataset.mermaidZoomBound = 'true';
  node.classList.add('mermaid-zoomable');
  const isEn = document.documentElement.lang?.toLowerCase().startsWith('en');
  const label = isEn ? 'Click to enlarge diagram' : '点击放大查看图表';
  if (!node.getAttribute('title')) {
    node.setAttribute('title', label);
  }
  node.setAttribute('aria-label', label);

  node.addEventListener('click', () => {
    const currentSvg = node.querySelector('svg');
    if (!currentSvg) return;
    getOrCreateLightbox().open(currentSvg);
  });
}

function applyWideProtection(node, svg) {
  const vb = svg.getAttribute('viewBox');
  if (!vb) return;
  const parts = vb.trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || !Number.isFinite(parts[2]) || parts[2] <= 0) return;
  const vbW = parts[2];

  const containerWidth = Math.max(0, (node.clientWidth || 752) - 32);
  if (vbW > 1050 && containerWidth > 0 && containerWidth / vbW < 0.62) {
    const minReadableWidth = Math.min(vbW, Math.round(vbW * 0.65));
    node.classList.add('mermaid-wide');
    svg.style.minWidth = `${minReadableWidth}px`;
    svg.style.maxWidth = 'none';
  } else {
    node.classList.remove('mermaid-wide');
    svg.style.minWidth = '';
  }
}

export async function renderMermaidInContainer(
  root = document,
  { enableLightbox = true, validateFirst = false } = {}
) {
  if (typeof window === 'undefined' || !root || !root.querySelectorAll) {
    return { rendered: 0, errors: 0 };
  }

  const nodes = Array.from(root.querySelectorAll('pre.mermaid:not([data-mermaid-rendered="true"])'));
  if (nodes.length === 0) {
    return { rendered: 0, errors: 0 };
  }

  ensureInitialized();

  let rendered = 0;
  let errors = 0;

  for (const node of nodes) {
    if (!node.isConnected) continue;
    const rawSource = node.dataset.mermaidSrc ?? node.textContent ?? '';
    const src = rawSource.trim();
    if (!src) continue;
    node.dataset.mermaidSrc = rawSource;

    if (validateFirst) {
      try {
        await mermaid.parse(src);
      } catch (_) {
        node.dataset.mermaidError = 'true';
        errors++;
        continue;
      }
    }

    try {
      await mermaid.run({ nodes: [node], suppressErrors: true });
      const svg = node.querySelector('svg');
      if (svg) {
        node.dataset.mermaidRendered = 'true';
        delete node.dataset.mermaidError;
        applyWideProtection(node, svg);
        if (enableLightbox) {
          attachLightbox(node);
        }
        rendered++;
      } else {
        node.dataset.mermaidError = 'true';
        errors++;
      }
    } catch (_) {
      node.dataset.mermaidError = 'true';
      errors++;
    }
  }

  return { rendered, errors };
}

function autoRenderArticleMermaid() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (!document.querySelector('.article-detail-content pre.mermaid')) return;

  const run = () => {
    renderMermaidInContainer(document, { enableLightbox: true, validateFirst: false });
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run, { once: true });
  } else {
    run();
  }
}

autoRenderArticleMermaid();
