/**
 * Preview viewport controller: manages isolated Blob <img> rendering for both
 * Before and After panes, synchronized zoom/pan, split handle, and clamped
 * draggable/resizable HUD panels.
 */

const PANEL_MARGIN = 8;
const PANEL_MIN_W = 200;
const PANEL_MIN_H = 60;

/**
 * Parse intrinsic SVG dimensions from viewBox or non-percentage width/height attrs.
 *
 * @param {string} svgText
 * @returns {{width: number|null, height: number|null}}
 */
export function getNaturalSvgDimensions(svgText) {
  if (typeof DOMParser === 'undefined') return { width: null, height: null };
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.documentElement;
  if (!svgEl || svgEl.localName !== 'svg') return { width: null, height: null };

  const vb = svgEl.viewBox?.baseVal;
  if (vb?.width && vb?.height) {
    return { width: vb.width, height: vb.height };
  }

  const wRaw = svgEl.getAttribute('width')?.trim() ?? '';
  const hRaw = svgEl.getAttribute('height')?.trim() ?? '';
  if (wRaw && hRaw && !wRaw.endsWith('%') && !hRaw.endsWith('%')) {
    const wa = parseFloat(wRaw);
    const ha = parseFloat(hRaw);
    if (wa > 0 && ha > 0 && wa < 1e5 && ha < 1e5) {
      return { width: wa, height: ha };
    }
  }

  return { width: null, height: null };
}

/**
 * Create the preview viewport controller.
 *
 * @param {{
 *   splitView: HTMLElement,
 *   splitHandle: HTMLElement,
 *   beforeEl: HTMLElement,
 *   afterEl: HTMLElement,
 *   panels?: Array<{panel: HTMLElement, dragBar: HTMLElement}>,
 * }} opts
 */
export function createViewportController({
  splitView,
  splitHandle,
  beforeEl,
  afterEl,
  panels = [],
}) {
  let zoom = 0.6;
  let panX = 0;
  let panY = 0;
  let rafId = null;

  const activeUrls = new Map([
    [beforeEl, new Set()],
    [afterEl, new Set()],
  ]);

  function revokePaneUrls(node) {
    const urls = activeUrls.get(node);
    if (!urls) return;
    for (const u of urls) {
      URL.revokeObjectURL(u);
    }
    urls.clear();
  }

  function applyTransform() {
    if (!document.body.classList.contains('has-file')) return;
    const wraps = splitView.querySelectorAll('.zoom-wrap');
    for (const wrap of wraps) {
      const child = wrap.firstElementChild;
      if (!child) continue;
      const fw = wrap.clientWidth;
      const fh = wrap.clientHeight;
      if (!fw || !fh) continue;

      const iw = parseFloat(wrap.dataset.svgW) || fw;
      const ih = parseFloat(wrap.dataset.svgH) || fh;
      const fit = Math.min(fw / iw, fh / ih);
      const dw = iw * fit * zoom;
      const dh = ih * fit * zoom;

      wrap.style.transform = '';
      child.style.display = 'block';
      child.style.position = 'absolute';
      child.style.maxWidth = 'none';
      child.style.maxHeight = 'none';
      child.style.width = `${dw}px`;
      child.style.height = `${dh}px`;
      child.style.left = `${fw / 2 - dw / 2 + panX}px`;
      child.style.top = `${fh / 2 - dh / 2 + panY}px`;
    }
  }

  function scheduleTransform() {
    if (rafId != null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      applyTransform();
      clampAllPanels();
    });
  }

  function renderPane(node, svgText) {
    revokePaneUrls(node);
    node.innerHTML = '';

    const wrap = document.createElement('div');
    wrap.className = 'zoom-wrap';
    const dims = getNaturalSvgDimensions(svgText);
    if (dims.width && dims.height) {
      wrap.dataset.svgW = String(dims.width);
      wrap.dataset.svgH = String(dims.height);
    }

    const blob = new Blob([svgText], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    let urls = activeUrls.get(node);
    if (!urls) {
      urls = new Set();
      activeUrls.set(node, urls);
    }
    urls.add(url);

    const releaseUrl = () => {
      if (urls.has(url)) {
        URL.revokeObjectURL(url);
        urls.delete(url);
      }
    };

    const img = document.createElement('img');
    // Decorative: the user loaded this SVG themselves; reading a blob URL
    // adds no useful information for assistive technology.
    img.alt = '';
    img.onload = releaseUrl;
    img.onerror = releaseUrl;
    img.src = url;

    wrap.appendChild(img);
    node.appendChild(wrap);
    applyTransform();
  }

  function setSplitPct(pct) {
    const clamped = Math.min(90, Math.max(10, pct));
    splitView.style.setProperty('--split', `${clamped}%`);
    const rounded = Math.round(clamped);
    splitHandle.setAttribute('aria-valuenow', String(rounded));
    splitHandle.setAttribute('aria-valuetext', `${rounded}% before, ${100 - rounded}% after`);
  }

  function resetSplit() {
    splitView.style.removeProperty('--split');
    splitHandle.setAttribute('aria-valuenow', '50');
    splitHandle.setAttribute('aria-valuetext', '50% before, 50% after');
  }

  function clampPanelToBounds(panel) {
    if (!panel.style.left && !panel.style.top) return;
    const cw = splitView.clientWidth;
    const ch = splitView.clientHeight;
    if (!cw || !ch) return;
    const pw = panel.offsetWidth;
    const ph = panel.offsetHeight;
    const curL = parseFloat(panel.style.left) || 0;
    const curT = parseFloat(panel.style.top) || 0;
    const maxL = Math.max(PANEL_MARGIN, cw - pw - PANEL_MARGIN);
    const maxT = Math.max(PANEL_MARGIN, ch - ph - PANEL_MARGIN);
    panel.style.left = `${Math.min(maxL, Math.max(PANEL_MARGIN, curL))}px`;
    panel.style.top = `${Math.min(maxT, Math.max(PANEL_MARGIN, curT))}px`;
  }

  function clampAllPanels() {
    for (const { panel } of panels) clampPanelToBounds(panel);
  }

  function resetPanels() {
    for (const { panel } of panels) {
      panel.style.left = '';
      panel.style.top = '';
      panel.style.right = '';
      panel.style.bottom = '';
      panel.style.width = '';
      panel.style.height = '';
      panel.style.cursor = '';
    }
  }

  function makePanelInteractive(panel, dragBar) {
    const EDGE = 8;

    function getEdgeDir(e, r) {
      const n = e.clientY - r.top < EDGE;
      const s = r.bottom - e.clientY < EDGE;
      const w = e.clientX - r.left < EDGE;
      const ew = r.right - e.clientX < EDGE;
      if (n && w) return 'nw';
      if (n && ew) return 'ne';
      if (s && w) return 'sw';
      if (s && ew) return 'se';
      if (n) return 'n';
      if (s) return 's';
      if (w) return 'w';
      if (ew) return 'e';
      return null;
    }

    panel.addEventListener('pointermove', (e) => {
      if (e.pointerType !== 'mouse' || e.buttons !== 0) return;
      if (e.target.matches('button,input,a,label,select,textarea')) {
        panel.style.cursor = '';
        return;
      }
      const dir = getEdgeDir(e, panel.getBoundingClientRect());
      panel.style.cursor = dir ? `${dir}-resize` : '';
    });
    panel.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse') panel.style.cursor = '';
    });

    panel.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      const dir = getEdgeDir(e, panel.getBoundingClientRect());
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation();
      beginInteraction(e, dir);
    });

    dragBar.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      if (e.target.matches('button,input,a')) return;
      e.preventDefault();
      e.stopPropagation();
      beginInteraction(e, null);
    });

    function beginInteraction(e, dir) {
      const r = panel.getBoundingClientRect();
      const cw = splitView.clientWidth || window.innerWidth;
      const ch = splitView.clientHeight || window.innerHeight;
      const cs = getComputedStyle(panel);
      const cssMaxW = parseFloat(cs.maxWidth);
      const cssMaxH = parseFloat(cs.maxHeight);
      const maxAllowedW = Math.min(
        Number.isFinite(cssMaxW) ? cssMaxW : cw,
        Math.max(PANEL_MIN_W, cw - PANEL_MARGIN * 2),
      );
      const maxAllowedH = Math.min(
        Number.isFinite(cssMaxH) ? cssMaxH : ch,
        Math.max(PANEL_MIN_H, ch - PANEL_MARGIN * 2),
      );

      const startX = e.clientX;
      const startY = e.clientY;
      const startL = panel.offsetLeft;
      const startT = panel.offsetTop;
      const startW = r.width;
      const startH = r.height;

      panel.style.left = `${startL}px`;
      panel.style.top = `${startT}px`;
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      if (dir) {
        panel.style.width = `${startW}px`;
        panel.style.height = `${startH}px`;
      }

      panel.setPointerCapture(e.pointerId);
      document.body.style.cursor = dir ? `${dir}-resize` : 'grabbing';
      document.body.style.userSelect = 'none';

      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (!dir) {
          const maxL = Math.max(PANEL_MARGIN, cw - panel.offsetWidth - PANEL_MARGIN);
          const maxT = Math.max(PANEL_MARGIN, ch - panel.offsetHeight - PANEL_MARGIN);
          panel.style.left = `${Math.min(maxL, Math.max(PANEL_MARGIN, startL + dx))}px`;
          panel.style.top = `${Math.min(maxT, Math.max(PANEL_MARGIN, startT + dy))}px`;
          return;
        }

        if (dir.includes('e')) {
          const avail = Math.min(maxAllowedW, cw - startL - PANEL_MARGIN);
          panel.style.width = `${Math.max(PANEL_MIN_W, Math.min(avail, startW + dx))}px`;
        }
        if (dir.includes('s')) {
          const avail = Math.min(maxAllowedH, ch - startT - PANEL_MARGIN);
          panel.style.height = `${Math.max(PANEL_MIN_H, Math.min(avail, startH + dy))}px`;
        }
        if (dir.includes('w')) {
          const rightEdge = startL + startW;
          const avail = Math.min(maxAllowedW, rightEdge - PANEL_MARGIN);
          const nw = Math.max(PANEL_MIN_W, Math.min(avail, startW - dx));
          panel.style.width = `${nw}px`;
          panel.style.left = `${rightEdge - nw}px`;
        }
        if (dir.includes('n')) {
          const bottomEdge = startT + startH;
          const avail = Math.min(maxAllowedH, bottomEdge - PANEL_MARGIN);
          const nh = Math.max(PANEL_MIN_H, Math.min(avail, startH - dy));
          panel.style.height = `${nh}px`;
          panel.style.top = `${bottomEdge - nh}px`;
        }
      };

      const cleanup = () => {
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        panel.removeEventListener('pointermove', onMove);
        panel.removeEventListener('pointerup', cleanup);
        panel.removeEventListener('pointercancel', cleanup);
        panel.removeEventListener('lostpointercapture', cleanup);
      };

      panel.addEventListener('pointermove', onMove);
      panel.addEventListener('pointerup', cleanup);
      panel.addEventListener('pointercancel', cleanup);
      panel.addEventListener('lostpointercapture', cleanup);
    }
  }

  // Split-view drag & keyboard handle
  let splitting = false;
  splitHandle.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    splitting = true;
    splitHandle.setPointerCapture(e.pointerId);
  });
  splitHandle.addEventListener('pointermove', (e) => {
    if (!splitting) return;
    const rect = splitView.getBoundingClientRect();
    if (!rect.width) return;
    setSplitPct(((e.clientX - rect.left) / rect.width) * 100);
  });
  const endSplit = () => {
    splitting = false;
  };
  splitHandle.addEventListener('pointerup', endSplit);
  splitHandle.addEventListener('pointercancel', endSplit);
  splitHandle.addEventListener('lostpointercapture', endSplit);
  splitHandle.addEventListener('keydown', (e) => {
    if (
      e.key !== 'ArrowLeft' &&
      e.key !== 'ArrowRight' &&
      e.key !== 'Home' &&
      e.key !== 'End'
    ) {
      return;
    }
    e.preventDefault();
    const cur = parseFloat(splitView.style.getPropertyValue('--split')) || 50;
    if (e.key === 'Home') setSplitPct(10);
    else if (e.key === 'End') setSplitPct(90);
    else if (e.key === 'ArrowLeft') setSplitPct(cur - 5);
    else setSplitPct(cur + 5);
  });

  // Smooth zoom (normalized wheel delta) & clamp-safe pan compensation
  splitView.addEventListener(
    'wheel',
    (e) => {
      if (!document.body.classList.contains('has-file')) return;
      if (e.target.closest('.hud, .split-handle')) return;
      e.preventDefault();
      const unitScale =
        e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? (splitView.clientHeight || 800) : 1;
      const rawDelta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      const normDelta = Math.max(-120, Math.min(120, rawDelta * unitScale));
      const factor = Math.exp(-normDelta * 0.002);

      const nextZoom = Math.max(0.05, Math.min(20, zoom * factor));
      const actualFactor = nextZoom / zoom;
      if (actualFactor === 1) return;

      const pane = e.target.closest('.before-pane, .after-pane');
      const r = (pane || splitView).getBoundingClientRect();
      const cx = e.clientX - r.left - r.width / 2;
      const cy = e.clientY - r.top - r.height / 2;
      panX = cx - (cx - panX) * actualFactor;
      panY = cy - (cy - panY) * actualFactor;
      zoom = nextZoom;
      applyTransform();
    },
    { passive: false },
  );

  // Drag-to-pan on canvas
  splitView.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    if (e.target.closest('.hud, .split-handle, button, input, a, label, select')) return;
    if (!document.body.classList.contains('has-file')) return;
    e.preventDefault();
    splitView.setPointerCapture(e.pointerId);
    const sx = e.clientX;
    const sy = e.clientY;
    const px0 = panX;
    const py0 = panY;
    splitView.style.cursor = 'grabbing';
    const onMove = (ev) => {
      panX = px0 + ev.clientX - sx;
      panY = py0 + ev.clientY - sy;
      applyTransform();
    };
    const cleanup = () => {
      splitView.style.cursor = '';
      splitView.removeEventListener('pointermove', onMove);
      splitView.removeEventListener('pointerup', cleanup);
      splitView.removeEventListener('pointercancel', cleanup);
      splitView.removeEventListener('lostpointercapture', cleanup);
    };
    splitView.addEventListener('pointermove', onMove);
    splitView.addEventListener('pointerup', cleanup);
    splitView.addEventListener('pointercancel', cleanup);
    splitView.addEventListener('lostpointercapture', cleanup);
  });

  // Double-click canvas to reset zoom/pan
  splitView.addEventListener('dblclick', (e) => {
    if (e.target.closest('.hud, .split-handle, button, input, a')) return;
    resetView();
    applyTransform();
  });

  for (const { panel, dragBar } of panels) {
    makePanelInteractive(panel, dragBar);
  }

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (document.body.classList.contains('has-file')) scheduleTransform();
    });
    ro.observe(splitView);
  }

  function resetView() {
    zoom = 0.6;
    panX = 0;
    panY = 0;
  }

  function stepZoom(f) {
    zoom = Math.max(0.05, Math.min(20, zoom * f));
    applyTransform();
  }

  function clearAfter() {
    revokePaneUrls(afterEl);
    afterEl.innerHTML = '';
  }

  function reset() {
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    revokePaneUrls(beforeEl);
    revokePaneUrls(afterEl);
    beforeEl.innerHTML = '';
    afterEl.innerHTML = '';
    resetView();
    resetSplit();
    resetPanels();
  }

  return {
    renderBefore: (svgText) => renderPane(beforeEl, svgText),
    renderAfter: (svgText) => renderPane(afterEl, svgText),
    clearAfter,
    reset,
    resetView,
    stepZoom,
    applyTransform,
  };
}
