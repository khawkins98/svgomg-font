/**
 * Preview viewport controller: manages isolated Blob <img> rendering for both
 * Before and After panes, synchronized zoom/pan, split handle, and clamped
 * draggable/resizable HUD panels.
 */
import { extractSvgDimensions } from '../lib/parseSvg.js';

const PANEL_MARGIN = 8;
const PANEL_MIN_W = 200;
const PANEL_MIN_H = 60;

/**
 * Wait until an <img> has finished loading and decoding cleanly.
 * Rejects if decoding or loading fails.
 *
 * @param {HTMLImageElement} img
 * @returns {Promise<void>}
 */
function waitForReady(img) {
  if (typeof img.decode === 'function') return img.decode();
  if (img.complete && img.naturalWidth > 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      img.removeEventListener('load', onLoad);
      img.removeEventListener('error', onError);
    };
    const onLoad = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Image load failed'));
    };
    img.addEventListener('load', onLoad);
    img.addEventListener('error', onError);
  });
}

/**
 * Capture a pointer and manage move/end listeners filtered to `e.pointerId`.
 *
 * @param {HTMLElement} target
 * @param {PointerEvent} e
 * @param {{
 *   cursor?: string,
 *   targetBody?: boolean,
 *   userSelect?: boolean,
 *   onMove?: (ev: PointerEvent) => void,
 *   onEnd?: (ev: PointerEvent) => void,
 * }} [opts]
 */
function startPointerDrag(
  target,
  e,
  { cursor = '', targetBody = false, userSelect = targetBody, onMove, onEnd } = {},
) {
  const pointerId = e.pointerId;
  const styleHost = targetBody ? document.body : target;
  try {
    target.setPointerCapture?.(pointerId);
  } catch {}
  if (cursor) styleHost.style.cursor = cursor;
  if (userSelect) styleHost.style.userSelect = 'none';

  let ended = false;
  const handleMove = (ev) => {
    if (ev.pointerId !== pointerId) return;
    onMove?.(ev);
  };
  const handleEnd = (ev) => {
    if (ev.pointerId !== pointerId || ended) return;
    ended = true;
    if (cursor) styleHost.style.cursor = '';
    if (userSelect) styleHost.style.userSelect = '';
    target.removeEventListener('pointermove', handleMove);
    target.removeEventListener('pointerup', handleEnd);
    target.removeEventListener('pointercancel', handleEnd);
    target.removeEventListener('lostpointercapture', handleEnd);
    onEnd?.(ev);
  };

  target.addEventListener('pointermove', handleMove);
  target.addEventListener('pointerup', handleEnd);
  target.addEventListener('pointercancel', handleEnd);
  target.addEventListener('lostpointercapture', handleEnd);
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
 *   onPreviewError?: ((pane: 'before' | 'after') => void) | null,
 * }} opts
 */
export function createViewportController({
  splitView,
  splitHandle,
  beforeEl,
  afterEl,
  panels = [],
  onPreviewError = null,
}) {
  let zoom = 0.6;
  let panX = 0;
  let panY = 0;
  let rafId = null;
  let pendingClamp = false;
  let pendingMeasure = false;
  let pendingZoom = false;
  let dragGen = 0;

  const createPaneState = () => ({
    token: 0,
    wrap: null,
    url: null,
    pendingUrl: null,
    fw: 0,
    fh: 0,
    iw: 0,
    ih: 0,
    dw: 0,
    dh: 0,
  });

  const paneState = new Map([
    [beforeEl, createPaneState()],
    [afterEl, createPaneState()],
  ]);

  function getState(node) {
    let state = paneState.get(node);
    if (!state) {
      state = createPaneState();
      paneState.set(node, state);
    }
    return state;
  }

  function revokeStateUrls(state) {
    if (state.url) {
      URL.revokeObjectURL(state.url);
      state.url = null;
    }
    if (state.pendingUrl) {
      URL.revokeObjectURL(state.pendingUrl);
      state.pendingUrl = null;
    }
  }

  function clearPaneState(state) {
    state.token++;
    state.wrap = null;
    state.fw = 0;
    state.fh = 0;
    state.iw = 0;
    state.ih = 0;
    state.dw = 0;
    state.dh = 0;
    revokeStateUrls(state);
  }

  function applyTransform({ needsMeasure = false, zoomChanged = false, doClamp = false } = {}) {
    if (!document.body.classList.contains('has-file')) return;
    // Pass 1: batch all layout reads before any style writes to avoid interleaved reflows.
    const paneOps = [];
    for (const state of paneState.values()) {
      if (!state.wrap) continue;
      const child = state.wrap.firstElementChild;
      if (!child) continue;
      const shouldMeasure = needsMeasure || !state.fw || !state.fh;
      if (shouldMeasure) {
        const fw = state.wrap.clientWidth;
        const fh = state.wrap.clientHeight;
        if (!fw || !fh) continue;
        state.fw = fw;
        state.fh = fh;
      }
      const shouldResize = shouldMeasure || zoomChanged || !state.dw || !state.dh;
      paneOps.push({ state, child, shouldResize });
    }

    const clampOps = [];
    if (doClamp) {
      const cw = splitView.clientWidth;
      const ch = splitView.clientHeight;
      if (cw && ch) {
        for (const { panel } of panels) {
          if (!panel.style.left && !panel.style.top) continue;
          const pw = panel.offsetWidth;
          const ph = panel.offsetHeight;
          const curL = parseFloat(panel.style.left) || 0;
          const curT = parseFloat(panel.style.top) || 0;
          const maxL = Math.max(PANEL_MARGIN, cw - pw - PANEL_MARGIN);
          const maxT = Math.max(PANEL_MARGIN, ch - ph - PANEL_MARGIN);
          clampOps.push({
            panel,
            left: Math.min(maxL, Math.max(PANEL_MARGIN, curL)),
            top: Math.min(maxT, Math.max(PANEL_MARGIN, curT)),
          });
        }
      }
    }

    // Pass 2: batch all style writes (static positioning lives in CSS).
    for (const { state, child, shouldResize } of paneOps) {
      if (shouldResize) {
        const iw = state.iw || state.fw;
        const ih = state.ih || state.fh;
        const fit = Math.min(state.fw / iw, state.fh / ih);
        state.dw = iw * fit * zoom;
        state.dh = ih * fit * zoom;
        child.style.width = `${state.dw}px`;
        child.style.height = `${state.dh}px`;
      }
      child.style.left = `${state.fw / 2 - state.dw / 2 + panX}px`;
      child.style.top = `${state.fh / 2 - state.dh / 2 + panY}px`;
    }
    for (const { panel, left, top } of clampOps) {
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
    }
  }

  function scheduleTransform({ clamp = false, measure = false, zoomChanged = false } = {}) {
    pendingClamp ||= clamp;
    pendingMeasure ||= measure;
    pendingZoom ||= zoomChanged;
    if (rafId != null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      const doClamp = pendingClamp;
      const needsMeasure = pendingMeasure;
      const didZoom = pendingZoom;
      pendingClamp = false;
      pendingMeasure = false;
      pendingZoom = false;
      applyTransform({ needsMeasure, zoomChanged: didZoom, doClamp });
    });
  }

  async function renderPane(node, svgText, dims = null) {
    const state = getState(node);
    const myToken = ++state.token;
    if (state.pendingUrl) {
      URL.revokeObjectURL(state.pendingUrl);
      state.pendingUrl = null;
    }

    const { width, height } = dims ?? extractSvgDimensions(svgText);
    const iw = width > 0 ? width : 0;
    const ih = height > 0 ? height : 0;

    const wrap = document.createElement('div');
    wrap.className = 'zoom-wrap';

    const blob = new Blob([svgText], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);

    const img = document.createElement('img');
    // Decorative: the user loaded this SVG themselves; reading a blob URL
    // adds no useful information for assistive technology.
    img.alt = '';
    wrap.appendChild(img);

    const paneName = node === beforeEl ? 'before' : 'after';

    const commitToState = () => {
      if (state.url) {
        URL.revokeObjectURL(state.url);
        state.url = null;
      }
      state.pendingUrl = null;
      state.wrap = wrap;
      state.url = url;
      state.iw = iw;
      state.ih = ih;
      state.fw = 0;
      state.fh = 0;
      state.dw = 0;
      state.dh = 0;
      node.replaceChildren(wrap);
    };

    if (!state.wrap) {
      img.onload = () => {
        if (state.url === url) {
          URL.revokeObjectURL(url);
          state.url = null;
        }
      };
      img.onerror = () => {
        if (state.url === url) {
          URL.revokeObjectURL(url);
          state.url = null;
        }
        if (state.token === myToken) {
          onPreviewError?.(paneName);
        }
      };
      commitToState();
      img.src = url;
      applyTransform();
      return;
    }

    state.pendingUrl = url;
    let loaded = false;
    img.onload = () => {
      loaded = true;
      if (state.url === url) {
        URL.revokeObjectURL(url);
        state.url = null;
      }
    };
    img.onerror = () => {
      if (state.url === url) {
        URL.revokeObjectURL(url);
        state.url = null;
      }
    };
    img.src = url;

    try {
      await waitForReady(img);
    } catch {
      if (state.pendingUrl === url) {
        URL.revokeObjectURL(url);
        state.pendingUrl = null;
      }
      if (state.token === myToken) {
        onPreviewError?.(paneName);
      }
      return;
    }

    if (state.token !== myToken) {
      if (state.pendingUrl === url) {
        URL.revokeObjectURL(url);
        state.pendingUrl = null;
      }
      return;
    }

    commitToState();
    if (loaded || img.complete) {
      URL.revokeObjectURL(url);
      state.url = null;
    }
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
      const myDragGen = dragGen;
      const r = panel.getBoundingClientRect();
      const cw = splitView.clientWidth || window.innerWidth;
      const ch = splitView.clientHeight || window.innerHeight;
      const cs = getComputedStyle(panel);
      const minW = parseFloat(cs.minWidth) || PANEL_MIN_W;
      const minH = parseFloat(cs.minHeight) || PANEL_MIN_H;
      const cssMaxW = parseFloat(cs.maxWidth);
      const cssMaxH = parseFloat(cs.maxHeight);
      const maxAllowedW = Math.min(
        Number.isFinite(cssMaxW) ? cssMaxW : cw,
        Math.max(minW, cw - PANEL_MARGIN * 2),
      );
      const maxAllowedH = Math.min(
        Number.isFinite(cssMaxH) ? cssMaxH : ch,
        Math.max(minH, ch - PANEL_MARGIN * 2),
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

      let moveRafId = null;
      let latestX = startX;
      let latestY = startY;

      const applyMove = () => {
        moveRafId = null;
        if (myDragGen !== dragGen) return;
        const dx = latestX - startX;
        const dy = latestY - startY;
        if (!dir) {
          const maxL = Math.max(PANEL_MARGIN, cw - startW - PANEL_MARGIN);
          const maxT = Math.max(PANEL_MARGIN, ch - startH - PANEL_MARGIN);
          panel.style.left = `${Math.min(maxL, Math.max(PANEL_MARGIN, startL + dx))}px`;
          panel.style.top = `${Math.min(maxT, Math.max(PANEL_MARGIN, startT + dy))}px`;
          return;
        }

        if (dir.includes('e')) {
          const avail = Math.min(maxAllowedW, cw - startL - PANEL_MARGIN);
          panel.style.width = `${Math.max(minW, Math.min(avail, startW + dx))}px`;
        }
        if (dir.includes('s')) {
          const avail = Math.min(maxAllowedH, ch - startT - PANEL_MARGIN);
          panel.style.height = `${Math.max(minH, Math.min(avail, startH + dy))}px`;
        }
        if (dir.includes('w')) {
          const rightEdge = startL + startW;
          const avail = Math.min(maxAllowedW, rightEdge - PANEL_MARGIN);
          const nw = Math.max(minW, Math.min(avail, startW - dx));
          panel.style.width = `${nw}px`;
          panel.style.left = `${rightEdge - nw}px`;
        }
        if (dir.includes('n')) {
          const bottomEdge = startT + startH;
          const avail = Math.min(maxAllowedH, bottomEdge - PANEL_MARGIN);
          const nh = Math.max(minH, Math.min(avail, startH - dy));
          panel.style.height = `${nh}px`;
          panel.style.top = `${bottomEdge - nh}px`;
        }
      };

      startPointerDrag(panel, e, {
        cursor: dir ? `${dir}-resize` : 'grabbing',
        targetBody: true,
        onMove(ev) {
          latestX = ev.clientX;
          latestY = ev.clientY;
          if (moveRafId == null) {
            moveRafId = requestAnimationFrame(applyMove);
          }
        },
        onEnd(ev) {
          if (moveRafId != null) {
            cancelAnimationFrame(moveRafId);
            moveRafId = null;
            if (ev?.type === 'pointerup') applyMove();
          }
        },
      });
    }
  }

  // Split-view drag & keyboard handle
  splitHandle.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    const rect = splitView.getBoundingClientRect();
    if (!rect.width) return;
    startPointerDrag(splitHandle, e, {
      cursor: 'col-resize',
      targetBody: true,
      onMove(ev) {
        setSplitPct(((ev.clientX - rect.left) / rect.width) * 100);
      },
    });
  });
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
      scheduleTransform({ zoomChanged: true });
    },
    { passive: false },
  );

  // Drag-to-pan on canvas
  splitView.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button !== 0) return;
    if (e.target.closest('.hud, .split-handle, button, input, a, label, select')) return;
    if (!document.body.classList.contains('has-file')) return;
    e.preventDefault();
    const sx = e.clientX;
    const sy = e.clientY;
    const px0 = panX;
    const py0 = panY;
    startPointerDrag(splitView, e, {
      cursor: 'grabbing',
      onMove(ev) {
        panX = px0 + ev.clientX - sx;
        panY = py0 + ev.clientY - sy;
        scheduleTransform();
      },
    });
  });

  // Double-click canvas to reset zoom/pan
  splitView.addEventListener('dblclick', (e) => {
    if (e.target.closest('.hud, .split-handle, button, input, a')) return;
    resetZoom();
  });

  for (const { panel, dragBar } of panels) {
    makePanelInteractive(panel, dragBar);
  }

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (document.body.classList.contains('has-file')) {
        scheduleTransform({ clamp: true, measure: true });
      }
    });
    ro.observe(splitView);
  }

  function resetView() {
    zoom = 0.6;
    panX = 0;
    panY = 0;
  }

  function resetZoom() {
    resetView();
    scheduleTransform({ zoomChanged: true });
  }

  function stepZoom(f) {
    const nextZoom = Math.max(0.05, Math.min(20, zoom * f));
    if (nextZoom === zoom) return;
    zoom = nextZoom;
    scheduleTransform({ zoomChanged: true });
  }

  function clearAfter() {
    const state = paneState.get(afterEl);
    if (state) clearPaneState(state);
    afterEl.replaceChildren();
  }

  function reset() {
    dragGen++;
    if (rafId != null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingClamp = false;
    pendingMeasure = false;
    pendingZoom = false;
    for (const state of paneState.values()) {
      clearPaneState(state);
    }
    beforeEl.replaceChildren();
    afterEl.replaceChildren();
    resetView();
    resetSplit();
    resetPanels();
  }

  return {
    renderBefore: (svgText, dims) => renderPane(beforeEl, svgText, dims),
    renderAfter: (svgText, dims) => renderPane(afterEl, svgText, dims),
    clearAfter,
    reset,
    resetZoom,
    stepZoom,
  };
}
