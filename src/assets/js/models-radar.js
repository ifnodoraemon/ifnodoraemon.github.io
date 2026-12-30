function hexToRgba(hex, alpha) {
  const clean = String(hex || '#6366f1').replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const PRESET_GROUPS = {
  presetTop: ['Claude Opus 5.6', 'GPT-6.3 Astra', 'Claude Fable 5.2', 'Gemini 4 Carbon', 'Qwen4-Max', 'Kimi K3.1 Pro'],
  presetChina: ['Qwen4-Max', 'Kimi K3.1 Pro', 'Kimi K3.2 Flash', 'DeepSeek-V4-Pro', 'DeepSeek-V4.1-Flash', 'GLM-5.3', 'MiniMax M3.1 Flash', 'Qwen4-35B-A3B'],
  presetOpen: ['Kimi K3.1 Pro', 'DeepSeek-V4-Pro', 'DeepSeek-V4.1-Flash', 'GLM-5.3', 'MiniMax M3.1 Flash', 'Qwen4-35B-A3B'],
  presetSpeed: ['Qwen4-35B-A3B', 'Kimi K3.2 Flash', 'Gemini Helium', 'MiniMax M3.1 Flash', 'DeepSeek-V4.1-Flash', 'Claude Haiku 5.5', 'Muse Ember'],
};

function initModelsRadar() {
  const canvas = document.getElementById('modelRadarChart');
  const dataEl = document.getElementById('models-radar-data');
  if (!canvas || !dataEl) return;

  let payload;
  try {
    payload = JSON.parse(dataEl.textContent || '{}');
  } catch (err) {
    console.warn('Failed to parse models radar data:', err);
    return;
  }

  const labels = Array.isArray(payload.labels) ? payload.labels : [];
  const rawDatasets = Array.isArray(payload.datasets) ? payload.datasets : [];
  if (!labels.length || !rawDatasets.length) return;

  const wrapper = canvas.parentElement || canvas;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const minVal = 40;
  const maxVal = 100;
  const step = 10;
  const visible = rawDatasets.map((ds) => Boolean(ds.defaultActive));
  let hoveredAxis = -1;
  let cssSize = 560;

  let tooltip = wrapper.querySelector('.radar-tooltip');
  if (!tooltip) {
    tooltip = document.createElement('div');
    tooltip.className = 'radar-tooltip';
    tooltip.style.cssText = [
      'position:absolute',
      'pointer-events:none',
      'opacity:0',
      'transition:opacity 0.12s ease',
      'background:rgba(10,10,12,0.95)',
      'color:#e4e4e7',
      'border:1px solid rgba(255,255,255,0.15)',
      'border-radius:10px',
      'padding:10px 12px',
      'font-family:Inter,Noto Sans SC,sans-serif',
      'font-size:12px',
      'line-height:1.5',
      'box-shadow:0 12px 32px rgba(0,0,0,0.65)',
      'z-index:20',
      'min-width:160px',
      'max-width:260px',
    ].join(';');
    wrapper.appendChild(tooltip);
  }

  const getGeometry = (labelLinesList) => {
    const cx = cssSize / 2;
    const cy = cssSize / 2;
    const labelFontSize = cssSize < 440 ? 10.5 : 12;
    const labelOffset = cssSize < 440 ? 14 : 20;
    ctx.font = `600 ${labelFontSize}px Inter, Noto Sans SC, sans-serif`;
    const count = labels.length;
    const angleFor = (idx) => -Math.PI / 2 + (idx * 2 * Math.PI) / count;
    let maxSideWidth = cssSize < 440 ? 78 : 112;
    labelLinesList.forEach((lines, idx) => {
      const cos = Math.cos(angleFor(idx));
      if (Math.abs(cos) >= 0.2) {
        const w = Math.max(...lines.map((line) => ctx.measureText(line).width));
        if (w > maxSideWidth) maxSideWidth = w;
      }
    });
    const padX = maxSideWidth + labelOffset + 18;
    const padY = cssSize < 440 ? 52 : 66;
    const radius = Math.max(76, Math.min(cx - padX, cy - padY));
    const pointFor = (idx, value) => {
      const clamped = Math.max(minVal, Math.min(maxVal, Number(value) || minVal));
      const ratio = (clamped - minVal) / (maxVal - minVal);
      const a = angleFor(idx);
      return {
        x: cx + Math.cos(a) * radius * ratio,
        y: cy + Math.sin(a) * radius * ratio,
      };
    };
    return { cx, cy, radius, count, angleFor, pointFor, labelFontSize, labelOffset };
  };

  const splitAxisLabel = (raw) => {
    const text = String(raw || '');
    const m = text.match(/^(.+?)\s*(\(.+\))$/);
    if (m) return [m[1].trim(), m[2].trim()];
    return [text];
  };

  const labelLinesList = labels.map(splitAxisLabel);

  const render = () => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const available = Math.floor(wrapper.clientWidth || 560);
    cssSize = Math.max(280, Math.min(640, available));
    canvas.width = Math.round(cssSize * dpr);
    canvas.height = Math.round(cssSize * dpr);
    canvas.style.width = `${cssSize}px`;
    canvas.style.height = `${cssSize}px`;
    canvas.style.display = 'block';
    canvas.style.margin = '0 auto';

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssSize, cssSize);

    const { cx, cy, radius, count, angleFor, pointFor, labelFontSize, labelOffset } = getGeometry(labelLinesList);

    // Grid polygons
    for (let v = minVal + step; v <= maxVal; v += step) {
      const ratio = (v - minVal) / (maxVal - minVal);
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const a = angleFor(i);
        const x = cx + Math.cos(a) * radius * ratio;
        const y = cy + Math.sin(a) * radius * ratio;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = v === maxVal ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    // Angle lines
    for (let i = 0; i < count; i++) {
      const a = angleFor(i);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(a) * radius, cy + Math.sin(a) * radius);
      ctx.strokeStyle = i === hoveredAxis ? 'rgba(165, 180, 252, 0.45)' : 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = i === hoveredAxis ? 1.5 : 1;
      ctx.stroke();
    }

    // Tick labels along vertical axis
    ctx.font = '10px JetBrains Mono, monospace';
    ctx.fillStyle = '#71717a';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let v = minVal; v <= maxVal; v += step) {
      const ratio = (v - minVal) / (maxVal - minVal);
      const y = cy - radius * ratio;
      ctx.fillText(String(v), cx, y + (v === minVal ? 0 : -1));
    }

    // Axis point labels (wrap bilingual "Name (Tag)" onto 2 clean lines)
    ctx.font = `600 ${labelFontSize}px Inter, Noto Sans SC, sans-serif`;
    const lineHeight = labelFontSize * 1.3;
    for (let i = 0; i < count; i++) {
      const a = angleFor(i);
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      const lx = cx + cos * (radius + labelOffset);
      const ly = cy + sin * (radius + labelOffset);
      const lines = labelLinesList[i];

      if (Math.abs(cos) < 0.2) ctx.textAlign = 'center';
      else if (cos > 0) ctx.textAlign = 'left';
      else ctx.textAlign = 'right';

      let startY = ly;
      const totalH = (lines.length - 1) * lineHeight;
      if (Math.abs(sin) < 0.2) {
        ctx.textBaseline = 'middle';
        startY = ly - totalH / 2;
      } else if (sin > 0) {
        ctx.textBaseline = 'top';
      } else {
        ctx.textBaseline = 'bottom';
        startY = ly - totalH;
      }

      lines.forEach((line, lineIdx) => {
        ctx.fillStyle = i === hoveredAxis
          ? '#ffffff'
          : (lineIdx > 0 ? '#94a3b8' : '#d4d4d8');
        ctx.fillText(line, lx, startY + lineIdx * lineHeight);
      });
    }

    // Dataset polygons
    rawDatasets.forEach((ds, idx) => {
      if (!visible[idx]) return;
      const color = ds.color || '#6366f1';
      const pts = labels.map((_, i) => pointFor(i, ds.data?.[i]));

      ctx.beginPath();
      pts.forEach((p, i) => {
        if (i === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      ctx.fillStyle = hexToRgba(color, 0.18);
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2;
      ctx.lineJoin = 'round';
      ctx.stroke();

      pts.forEach((p, i) => {
        const isHover = i === hoveredAxis;
        ctx.beginPath();
        ctx.arc(p.x, p.y, isHover ? 5.5 : 3.8, 0, Math.PI * 2);
        ctx.fillStyle = isHover ? '#ffffff' : color;
        ctx.fill();
        ctx.lineWidth = isHover ? 2 : 1.2;
        ctx.strokeStyle = isHover ? color : '#ffffff';
        ctx.stroke();
      });
    });
  };

  const hideTooltip = () => {
    tooltip.style.opacity = '0';
    if (hoveredAxis !== -1) {
      hoveredAxis = -1;
      render();
    }
  };

  const showTooltipForAxis = (axisIdx, clientX, clientY) => {
    if (hoveredAxis !== axisIdx) {
      hoveredAxis = axisIdx;
      render();
    }

    const activeRows = rawDatasets
      .map((ds, idx) => ({ ds, active: visible[idx], score: Number(ds.data?.[axisIdx]) || 0 }))
      .filter((r) => r.active)
      .sort((a, b) => b.score - a.score);

    if (!activeRows.length) {
      tooltip.style.opacity = '0';
      return;
    }

    tooltip.textContent = '';
    const titleEl = document.createElement('div');
    titleEl.textContent = labels[axisIdx];
    titleEl.style.cssText = 'color:#ffffff;font-weight:700;margin-bottom:6px;border-bottom:1px solid rgba(255,255,255,0.1);padding-bottom:4px;';
    tooltip.appendChild(titleEl);

    activeRows.forEach(({ ds, score }) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;';
      const nameWrap = document.createElement('span');
      nameWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;';
      const dot = document.createElement('span');
      dot.style.cssText = `width:8px;height:8px;border-radius:50%;background:${ds.color};flex-shrink:0;`;
      const name = document.createElement('span');
      name.textContent = ds.label;
      nameWrap.appendChild(dot);
      nameWrap.appendChild(name);

      const val = document.createElement('span');
      val.textContent = `${score} / 100`;
      val.style.cssText = 'font-family:JetBrains Mono,monospace;color:#f4f4f5;font-size:11px;';
      row.appendChild(nameWrap);
      row.appendChild(val);
      tooltip.appendChild(row);
    });

    const wrapRect = wrapper.getBoundingClientRect();
    let left = clientX - wrapRect.left + 16;
    let top = clientY - wrapRect.top - 12;
    const tipWidth = 210;
    if (left + tipWidth > wrapRect.width) {
      left = Math.max(8, clientX - wrapRect.left - tipWidth - 16);
    }
    if (top < 8) top = 8;
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
    tooltip.style.opacity = '1';
  };

  canvas.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { cx, cy, radius, count, angleFor } = getGeometry(labelLinesList);
    const dx = x - cx;
    const dy = y - cy;
    const dist = Math.hypot(dx, dy);
    if (dist > radius + 54) {
      hideTooltip();
      return;
    }

    let closestIdx = -1;
    let bestAngleDiff = Infinity;
    const pointerAngle = Math.atan2(dy, dx);
    for (let i = 0; i < count; i++) {
      const a = angleFor(i);
      let diff = Math.abs(pointerAngle - a);
      if (diff > Math.PI) diff = Math.PI * 2 - diff;
      if (diff < bestAngleDiff) {
        bestAngleDiff = diff;
        closestIdx = i;
      }
    }

    if (closestIdx >= 0 && bestAngleDiff < Math.PI / count) {
      showTooltipForAxis(closestIdx, e.clientX, e.clientY);
    } else {
      hideTooltip();
    }
  });

  canvas.addEventListener('pointerleave', hideTooltip);

  // Render interactive model pills
  const pillsContainer = document.getElementById('radarPills');
  const pillButtons = [];
  if (pillsContainer) {
    pillsContainer.textContent = '';
    rawDatasets.forEach((ds, index) => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = `radar-pill ${visible[index] ? 'active' : ''}`;
      pill.style.setProperty('--pill-color', ds.color);

      const dot = document.createElement('span');
      dot.className = 'pill-dot';
      dot.style.color = ds.color;

      const name = document.createElement('span');
      name.className = 'pill-name';
      name.textContent = ds.label;

      const type = document.createElement('span');
      type.className = 'pill-type';
      type.textContent = ds.type;

      pill.appendChild(dot);
      pill.appendChild(name);
      pill.appendChild(type);

      pill.addEventListener('click', () => {
        visible[index] = !visible[index];
        pill.classList.toggle('active', visible[index]);
        render();
      });

      pillsContainer.appendChild(pill);
      pillButtons.push(pill);
    });
  }

  const setVisibility = (predicate) => {
    rawDatasets.forEach((ds, i) => {
      const shouldShow = Boolean(predicate(ds));
      visible[i] = shouldShow;
      if (pillButtons[i]) {
        pillButtons[i].classList.toggle('active', shouldShow);
      }
    });
    render();
  };

  Object.entries(PRESET_GROUPS).forEach(([id, names]) => {
    const btn = document.getElementById(id);
    if (btn) {
      btn.addEventListener('click', () => setVisibility((ds) => names.includes(ds.label)));
    }
  });

  const presetAll = document.getElementById('presetAll');
  if (presetAll) {
    presetAll.addEventListener('click', () => setVisibility(() => true));
  }

  render();

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => render());
    ro.observe(wrapper);
  } else {
    window.addEventListener('resize', render, { passive: true });
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initModelsRadar, { once: true });
  } else {
    initModelsRadar();
  }
}
