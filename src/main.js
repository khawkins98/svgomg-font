import { utf8ByteLength } from './lib/base64.js';
import { bufferToFontObject, faceKey, toError } from './lib/fontUtils.js';
import { queryAndMatchLocalFonts } from './lib/localFonts.js';
import { svgoPass } from './lib/optimize.js';
import { analyzeSvg } from './lib/parseSvg.js';
import { runPipeline } from './lib/pipeline.js';
import { el } from './ui/dom.js';
import { createUploadPanel } from './ui/uploadPanel.js';
import { createViewportController } from './ui/viewport.js';

const $ = (sel) => document.querySelector(sel);

const els = {
  drop: $('#dropzone'),
  file: $('#file-input'),
  heroFileBtn: $('#hero-file-btn'),
  replaceBtn: $('#replace-btn'),
  loadedName: $('#loaded-name'),
  closeBtn: $('#close-btn'),
  splitView: $('#split-view'),
  splitHandle: $('#split-handle'),
  samples: $('#samples'),
  optEmbed: $('#opt-embed'),
  optSvgo: $('#opt-svgo'),
  optStrip: $('#opt-strip-svg-fonts'),
  optSubset: $('#opt-subset'),
  optBgColor: $('#opt-bg-color'),
  download: $('#download'),
  copyBtn: $('#copy-btn'),
  copyBtnLabel: $('#copy-btn-label'),
  fontUploads: $('#font-uploads'),
  before: $('#before'),
  after: $('#after'),
  beforeMeta: $('#before-meta'),
  afterMeta: $('#after-meta'),
  report: $('#report'),
  aboutBtn: $('#about-btn'),
  aboutDialog: $('#about-dialog'),
  aboutClose: $('#about-close'),
};

const SAMPLES = [
  { id: 'roboto-card',    name: 'Roboto card',           hint: 'deprecated SVG fonts',  file: 'roboto-card.svg' },
  { id: 'open-sans-list', name: 'Open Sans list',        hint: 'no system fallback',    file: 'open-sans-list.svg' },
  { id: 'lato-mixed',     name: 'Lato regular + bold',   hint: 'mixed weights',         file: 'lato-mixed.svg' },
  { id: 'inter-headline', name: 'Inter headline',        hint: 'modern sans-serif',     file: 'inter-headline.svg' },
  { id: 'helvetica-neue', name: 'Helvetica Neue report', hint: 'font not on Fontsource', file: 'helvetica-neue-report.svg' },
  { id: 'optima-quote',   name: 'Optima quote',          hint: 'macOS local font test', file: 'optima-quote.svg' },
];

// Cross-file Fontsource cache (keyed by faceKey; transient failures are evicted).
const fontCache = new Map();

let session = null;
let loadToken = 0;
let copyResetTimer = null;
let dropzoneErrorTimer = null;
let dragDepth = 0;

// Styled console logger — keeps DevTools output consistent and readable.
function clog(level, ...parts) {
  const c = { ok: '#4ade80', warn: '#fbbf24', err: '#f87171', local: '#60a5fa', info: '#a78bfa' };
  const color = c[level] ?? c.info;
  console.log(
    `%c[SVGOMG]%c ${parts.join(' ')}`,
    `color:${color};font-weight:bold;font-family:monospace`,
    'color:inherit;font-family:monospace',
  );
}

const viewport = createViewportController({
  splitView: els.splitView,
  splitHandle: els.splitHandle,
  beforeEl: els.before,
  afterEl: els.after,
  panels: [
    { panel: $('.hud-left'), dragBar: $('.hud-left .hud-drag-bar') },
    { panel: $('.hud-right'), dragBar: $('.hud-right .hud-drag-bar') },
  ],
});

function cachedQueryLocalFonts(targetSession) {
  if (typeof window.queryLocalFonts !== 'function') return undefined;
  return async () => {
    if (!targetSession.localFontList) {
      targetSession.localFontList = await window.queryLocalFonts();
    }
    return targetSession.localFontList;
  };
}

const uploadPanel = createUploadPanel(els.fontUploads, {
  async onUploadFace(face, file) {
    const targetSession = session;
    if (!targetSession) return;
    try {
      const fontObj = await readFontFile(file, face);
      if (session !== targetSession) return;
      targetSession.userFonts.set(faceKey(face), fontObj);
      targetSession.userFontsVersion++;
      process();
    } catch (err) {
      if (session !== targetSession) return;
      log('err', `Font upload failed: ${toError(err).message}`);
    }
  },
  onRemoveFace(face) {
    if (!session) return;
    session.userFonts.delete(faceKey(face));
    session.userFontsVersion++;
    process();
  },
  async onDetectLocal() {
    const targetSession = session;
    if (!targetSession) return { status: 'stale' };
    const missingFaces = targetSession.lastMissingFaces ?? [];
    if (!missingFaces.length) return { status: 'notfound' };

    // Always query fresh on explicit user click so newly installed fonts are picked up.
    const freshQuery =
      typeof window.queryLocalFonts === 'function'
        ? async () => {
            const list = await window.queryLocalFonts();
            targetSession.localFontList = list;
            return list;
          }
        : undefined;
    const res = await queryAndMatchLocalFonts(missingFaces, {
      allowPrompt: true,
      ...(freshQuery ? { queryLocalFonts: freshQuery } : {}),
    });
    if (session !== targetSession) return { status: 'stale' };

    targetSession.localStatus = res.status;
    targetSession.ttcRejected = Boolean(res.ttcRejected);
    for (const [k, fontObj] of res.resolved) {
      targetSession.userFonts.set(k, fontObj);
    }
    if (res.resolved.size > 0) {
      targetSession.userFontsVersion++;
      process();
    }
    return { status: res.status };
  },
  onDropError(msg) {
    log('err', msg);
  },
});

function showDropzoneError(msg) {
  const el = $('#dropzone-error');
  if (!el) return;
  clearTimeout(dropzoneErrorTimer);
  el.textContent = msg;
  el.hidden = false;
  dropzoneErrorTimer = setTimeout(() => {
    el.hidden = true;
    dropzoneErrorTimer = null;
  }, 4000);
}

function reportInputError(msg) {
  if (!document.body.classList.contains('has-file')) {
    showDropzoneError(msg);
  } else {
    log('err', msg);
  }
}

async function readFontFile(file, face) {
  const buf = new Uint8Array(await file.arrayBuffer());
  const obj = bufferToFontObject(buf, face, file.name, 'upload');
  const kb = Math.round(buf.length / 1024);
  if (obj.cssFormat !== 'woff2' && kb > 200) {
    console.warn(
      `[svgomg-font] ${file.name} is ${kb} KB as ${obj.cssFormat}. Consider .woff2 for smaller output.`,
    );
  }
  return obj;
}

function ingestSvg(text, sourceName, downloadName) {
  if (!/<svg[\s>]/i.test(text)) {
    reportInputError(`"${sourceName || 'Input'}" does not appear to be a valid SVG file.`);
    return false;
  }
  const analysis = analyzeSvg(text);
  if (!analysis.valid) {
    reportInputError(`"${sourceName || 'Input'}" contains invalid XML and could not be parsed.`);
    return false;
  }
  setInput(text, sourceName, downloadName, analysis);
  return true;
}

async function loadFile(file) {
  if (!/\.svg$/i.test(file.name)) {
    reportInputError(`"${file.name}" is not an SVG file. Only .svg files are accepted.`);
    return;
  }
  const token = ++loadToken;
  try {
    const text = await file.text();
    if (token !== loadToken) return;
    const downloadName = `${file.name.replace(/\.svg$/i, '')}-embedded.svg`;
    ingestSvg(text, file.name, downloadName);
  } catch (err) {
    if (token !== loadToken) return;
    reportInputError(`Failed to read "${file.name}": ${toError(err).message}`);
  }
}

async function loadSample(sample) {
  const token = ++loadToken;
  try {
    // Honor Vite's `base` config so this works under a subpath deploy (e.g. /svgomg-font/).
    const base = import.meta.env.BASE_URL.replace(/\/$/, '');
    const res = await fetch(`${base}/samples/${sample.file}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (token !== loadToken) return;
    const downloadName = `${sample.file.replace(/\.svg$/i, '')}-embedded.svg`;
    ingestSvg(text, sample.file, downloadName);
  } catch (err) {
    if (token !== loadToken) return;
    reportInputError(`Could not load sample "${sample.name}": ${toError(err).message}`);
  }
}

function loadPastedSvg(text, name = 'pasted.svg', token = ++loadToken) {
  if (token !== loadToken) return;
  const downloadName = `${name.replace(/\.svg$/i, '')}-embedded.svg`;
  ingestSvg(text, name, downloadName);
}

function setInput(text, sourceName, downloadName, analysis) {
  session?.abortController?.abort();
  viewport.reset();

  const inputBytes = utf8ByteLength(text);
  session = {
    svg: text,
    analysis,
    inputBytes,
    sourceName,
    downloadName,
    processedSvg: null,
    userFonts: new Map(),
    userFontsVersion: 0,
    preSvgoCache: null,
    localFontList: null,
    localStatus: null,
    ttcRejected: false,
    lastMissingFaces: [],
    runId: 0,
    abortController: null,
  };

  els.fontUploads.innerHTML = '';
  els.fontUploads.hidden = true;
  els.download.hidden = true;
  els.copyBtn.hidden = true;
  els.loadedName.textContent = sourceName;
  els.beforeMeta.textContent = describe(analysis, inputBytes);
  els.afterMeta.textContent = '';
  els.report.innerHTML = '';

  // Add `has-file` BEFORE renderBefore so `.split-view` has non-zero dimensions
  // immediately instead of retrying in requestAnimationFrame.
  document.body.classList.add('has-file');
  viewport.renderBefore(text, analysis.dimensions);

  els.closeBtn.focus();

  const kb = (inputBytes / 1024).toFixed(1);
  const { families } = analysis;
  clog(
    'info',
    `📄 Loaded: ${sourceName || 'pasted SVG'} (${kb} KB)`,
    families.length ? `· fonts: ${families.join(', ')}` : '· no font-family declarations',
  );
  process();
}

function closeFile() {
  ++loadToken;
  session?.abortController?.abort();
  session = null;
  clearTimeout(copyResetTimer);
  copyResetTimer = null;
  if (els.copyBtnLabel) els.copyBtnLabel.textContent = 'Copy SVG';
  viewport.reset();

  els.beforeMeta.textContent = '';
  els.afterMeta.textContent = '';
  els.report.innerHTML = '';
  els.fontUploads.innerHTML = '';
  els.fontUploads.hidden = true;
  els.loadedName.textContent = '';
  els.download.hidden = true;
  els.copyBtn.hidden = true;
  document.body.classList.remove('has-file');
  els.heroFileBtn.focus();
}

function describe(analysis, inputBytes) {
  const { families, hasDeprecatedFonts } = analysis;
  return [
    `${inputBytes.toLocaleString()} bytes`,
    families.length ? `families: ${families.join(', ')}` : 'no font-family declarations',
    hasDeprecatedFonts ? 'deprecated <font> blocks present' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

function renderAfterMeta(node, result) {
  const size = result.outputBytes ?? utf8ByteLength(result.svg);
  const totalFaces = result.embeddedCount + result.alreadyEmbeddedCount;
  if (totalFaces <= 0) {
    node.textContent = `${size.toLocaleString()} bytes`;
    return;
  }
  const faceLabel = `${totalFaces} font face${totalFaces === 1 ? '' : 's'} embedded`;
  const badge = el('span', {
    className: result.anyMissing ? 'meta-embedded meta-partial' : 'meta-embedded',
    textContent: result.anyMissing
      ? `${faceLabel} · some faces missing`
      : `${faceLabel} · renders everywhere ✓`,
  });
  node.replaceChildren(
    document.createTextNode(`${size.toLocaleString()} bytes · `),
    badge,
  );
}

function renderNoFontsReport(lines) {
  const warn = el(
    'span',
    { className: 'warn' },
    'No ',
    el('code', {}, 'font-family'),
    ' declarations found — this SVG has no fonts to embed.\nWrong tool? If you just need to optimise an SVG, try ',
    el(
      'a',
      {
        href: 'https://svgomg.net/',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      'SVGOMG →',
    ),
  );
  if (lines.length) {
    els.report.replaceChildren(warn, el('span', { textContent: '\n' + lines.join('\n') }));
  } else {
    els.report.replaceChildren(warn);
  }
}

function reportHeader(result, localStatus) {
  if (result.anyLocalFont && !result.anyMissing) {
    return (
      'Font not found on Fontsource CDN — loaded from your device instead.\n' +
      'Embedded as TrueType, which may be larger than .woff2.\n' +
      'Upload .woff2 files below to reduce output size:\n\n'
    );
  }
  if (result.anyLocalFont && result.anyMissing) {
    return (
      'Some fonts loaded from your device; others could not be found.\n' +
      'Upload .woff2 / .ttf / .otf files below for the missing faces:\n\n'
    );
  }
  if (result.anyNetworkError) {
    return (
      'Fontsource CDN request failed (network or server error).\n' +
      'Toggle an option to retry, or upload a font file below:\n\n'
    );
  }
  let detectionNote = '';
  if (localStatus === 'notfound') {
    detectionNote = 'Checked your installed fonts — not found on this device.\n';
  } else if (localStatus === 'denied') {
    detectionNote = 'Local font detection was blocked by your browser.\n';
  }
  return (
    'Font not on Fontsource (commercial/proprietary).\n' +
    detectionNote +
    'Upload a font file below to embed it:\n\n'
  );
}

function makeCacheKey(opts, userFontsVersion) {
  return `${opts.strip ? 1 : 0}|${opts.embed ? 1 : 0}|${opts.subset ? 1 : 0}|${userFontsVersion}`;
}

async function process() {
  const s = session;
  if (!s) return;

  s.abortController?.abort();
  const controller = new AbortController();
  s.abortController = controller;
  const myRunId = ++s.runId;

  s.processedSvg = null;
  els.download.hidden = true;
  els.copyBtn.hidden = true;
  els.afterMeta.textContent = '';

  const opts = {
    embed: els.optEmbed.checked,
    svgo: els.optSvgo.checked,
    strip: els.optStrip.checked,
    subset: els.optSubset.checked,
  };
  log('info', 'Processing…');

  try {
    const cacheKey = makeCacheKey(opts, s.userFontsVersion);
    let result;

    if (s.preSvgoCache?.key === cacheKey) {
      const base = s.preSvgoCache.baseResult;
      if (!opts.svgo) {
        result = base;
      } else {
        try {
          const optSvg = await svgoPass(base.svg);
          controller.signal.throwIfAborted?.();
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          if (session !== s || s.runId !== myRunId) return;
          const baseBytes = base.outputBytes ?? utf8ByteLength(base.svg);
          const outputBytes = utf8ByteLength(optSvg);
          result = {
            ...base,
            svg: optSvg,
            outputBytes,
            lines: [
              ...base.lines,
              `SVGO: ${baseBytes.toLocaleString()} → ${outputBytes.toLocaleString()} bytes.`,
            ],
          };
        } catch (svgoErr) {
          if (svgoErr?.name === 'AbortError' || controller.signal.aborted) throw svgoErr;
          if (session !== s || s.runId !== myRunId) return;
          result = {
            ...base,
            lines: [...base.lines, `SVGO failed: ${toError(svgoErr).message}`],
          };
        }
      }
    } else {
      result = await runPipeline(s.svg, opts, {
        analysis: s.analysis,
        fontCache,
        userFonts: s.userFonts,
        allowLocalPrompt: false,
        signal: controller.signal,
        onLog: clog,
        resolveLocalFonts: async (faces, localOpts) => {
          // Avoid repeating automatic permission prompts/queries once definitively resolved/denied
          if (s.localStatus === 'denied' || s.localStatus === 'notfound') {
            return { resolved: new Map(), status: s.localStatus, ttcRejected: s.ttcRejected };
          }
          const q = cachedQueryLocalFonts(s);
          return queryAndMatchLocalFonts(faces, {
            ...localOpts,
            ...(q ? { queryLocalFonts: q } : {}),
          });
        },
      });

      if (session !== s || s.runId !== myRunId) return;

      if (result.localStatus) s.localStatus = result.localStatus;
      if (result.ttcRejected) s.ttcRejected = true;
      if (result.newlyResolvedLocal.size > 0) {
        for (const [k, fontObj] of result.newlyResolvedLocal) {
          s.userFonts.set(k, fontObj);
        }
        s.userFontsVersion++;
      }

      if (!result.anyNetworkError) {
        s.preSvgoCache = {
          key: makeCacheKey(opts, s.userFontsVersion),
          baseResult: {
            ...result,
            newlyResolvedLocal: new Map(),
            svg: result.preSvgoSvg,
            lines: result.preSvgoLines,
            outputBytes: result.preSvgoBytes,
          },
        };
      }
    }

    if (session !== s || s.runId !== myRunId) return;

    s.lastMissingFaces = result.missingFaces;
    s.processedSvg = result.svg;

    viewport.renderAfter(result.svg, s.analysis.dimensions);
    renderAfterMeta(els.afterMeta, result);
    els.download.hidden = false;
    els.copyBtn.hidden = false;

    if (result.noFontFound) {
      renderNoFontsReport(result.lines);
    } else if (result.anyMissing || result.anyLocalFont) {
      els.report.replaceChildren(
        el('span', {
          className: 'warn',
          textContent: reportHeader(result, s.localStatus) + result.lines.join('\n'),
        }),
      );
    } else {
      log('ok', result.lines.join('\n'));
    }

    uploadPanel.render({
      faceResults: result.noFontFound ? [] : result.faces,
      subsetInfo: result.subsetInfo,
      localStatus: s.localStatus,
      ttcRejected: s.ttcRejected,
    });
  } catch (err) {
    if (err?.name === 'AbortError' || session !== s || s.runId !== myRunId) return;
    s.processedSvg = null;
    viewport.clearAfter();
    els.download.hidden = true;
    els.copyBtn.hidden = true;
    log('err', `Processing failed: ${toError(err).message}`);
  }
}

function download() {
  if (!session?.processedSvg) return;
  const blob = new Blob([session.processedSvg], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = session.downloadName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function log(level, msg) {
  const cls = level === 'ok' ? 'ok' : level === 'err' ? 'err' : level === 'warn' ? 'warn' : '';
  els.report.replaceChildren(el('span', { className: cls, textContent: msg }));
}

function init() {
  for (const s of SAMPLES) {
    const btn = el(
      'button',
      {
        // Explicit aria-label; otherwise the two spans concatenate without a
        // separator ("Roboto carddeprecated SVG fonts") to screen readers.
        'aria-label': `Load sample: ${s.name} — ${s.hint}`,
      },
      el('span', { className: 'sample-name', textContent: s.name }),
      el('span', { className: 'sample-hint', textContent: s.hint }),
    );
    btn.addEventListener('click', () => loadSample(s));
    els.samples.appendChild(btn);
  }

  els.aboutBtn.addEventListener('click', () => {
    els.aboutDialog.showModal();
    els.aboutBtn.setAttribute('aria-expanded', 'true');
  });
  els.aboutClose.addEventListener('click', () => els.aboutDialog.close());
  els.aboutDialog.addEventListener('click', (e) => {
    if (e.target !== els.aboutDialog) return;
    // Only close on backdrop clicks outside the dialog box (not its inner padding).
    if (e.clientX === 0 && e.clientY === 0) return;
    const r = els.aboutDialog.getBoundingClientRect();
    const outside =
      e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (outside) els.aboutDialog.close();
  });
  els.aboutDialog.addEventListener('close', () => {
    els.aboutBtn.setAttribute('aria-expanded', 'false');
    setTimeout(() => els.aboutBtn.focus(), 0);
  });

  const openFilePicker = () => {
    els.file.value = '';
    els.file.click();
  };
  els.heroFileBtn.addEventListener('click', openFilePicker);
  els.replaceBtn.addEventListener('click', openFilePicker);
  els.drop.addEventListener('click', (e) => {
    if (e.target.closest('button, a')) return;
    openFilePicker();
  });

  els.closeBtn.addEventListener('click', closeFile);

  els.file.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) loadFile(file);
  });

  const hasFileDrag = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  document.addEventListener('dragenter', (e) => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    dragDepth++;
    els.drop.classList.add('drag');
  });
  document.addEventListener('dragover', (e) => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    els.drop.classList.add('drag');
  });
  document.addEventListener('dragleave', (e) => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.drop.classList.remove('drag');
  });
  document.addEventListener('drop', (e) => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0;
    els.drop.classList.remove('drag');
    if (e.target instanceof Element && e.target.closest('.upload-face-row')) return;
    const file = e.dataTransfer?.files?.[0];
    if (file) loadFile(file);
  });

  [els.optEmbed, els.optSvgo, els.optStrip, els.optSubset].forEach((cb) =>
    cb.addEventListener('change', () => {
      if (session) process();
    }),
  );
  els.optBgColor.addEventListener('input', (e) => {
    els.splitView.style.setProperty('--canvas-bg', e.target.value);
  });
  els.download.addEventListener('click', download);

  els.copyBtn.addEventListener('click', async () => {
    if (!session?.processedSvg) return;
    const setTemporaryLabel = (text, ms) => {
      clearTimeout(copyResetTimer);
      els.copyBtnLabel.textContent = text;
      copyResetTimer = setTimeout(() => {
        els.copyBtnLabel.textContent = 'Copy SVG';
        copyResetTimer = null;
      }, ms);
    };

    try {
      await navigator.clipboard.writeText(session.processedSvg);
      setTemporaryLabel('✓ Copied!', 1500);
    } catch {
      setTemporaryLabel('Copy failed — use Download', 2500);
    }
  });

  // Keyboard shortcuts for zoom: Cmd/Ctrl + =|+ (zoom in), - (zoom out), 0 (reset)
  document.addEventListener('keydown', (e) => {
    if (!document.body.classList.contains('has-file')) return;
    if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]')) {
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      viewport.stepZoom(1.25);
    } else if (mod && e.key === '-') {
      e.preventDefault();
      viewport.stepZoom(1 / 1.25);
    } else if (mod && e.key === '0') {
      e.preventDefault();
      viewport.resetZoom();
    }
  });

  // Paste SVG from clipboard (Cmd+V or Ctrl+V anywhere on the page)
  document.addEventListener('paste', async (e) => {
    if (els.aboutDialog.open) return;
    if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]')) {
      return;
    }
    const items = Array.from(e.clipboardData?.items ?? []);
    const text = e.clipboardData?.getData('text') ?? '';
    const svgItem = items.find((it) => it.type === 'image/svg+xml');
    const imageItem = items.find((it) => /^image\/(png|jpeg|gif|webp|bmp)$/.test(it.type));

    if (imageItem && !svgItem && !/<svg[\s>]/i.test(text)) {
      reportInputError(
        'Looks like you copied an image — paste SVG markup instead, or drop an .svg file here.',
      );
      return;
    }
    if (/<svg[\s>]/i.test(text)) {
      e.preventDefault();
      loadPastedSvg(text);
      return;
    }
    if (svgItem) {
      e.preventDefault();
      if (svgItem.kind === 'file') {
        const file = svgItem.getAsFile();
        if (file) {
          const token = ++loadToken;
          try {
            const content = await file.text();
            if (token !== loadToken) return;
            loadPastedSvg(content, file.name || 'pasted.svg', token);
          } catch (err) {
            if (token !== loadToken) return;
            reportInputError(`Failed to read pasted SVG: ${toError(err).message}`);
          }
        }
      } else {
        const token = ++loadToken;
        svgItem.getAsString((str) => {
          if (token !== loadToken) return;
          loadPastedSvg(str, 'pasted.svg', token);
        });
      }
    }
  });

  // "Paste SVG" button in the dropzone
  const pasteBtn = $('#paste-btn');
  if (pasteBtn) {
    pasteBtn.addEventListener('click', async () => {
      const token = ++loadToken;
      try {
        const text = await navigator.clipboard.readText();
        if (token !== loadToken) return;
        if (!/<svg[\s>]/i.test(text)) {
          showDropzoneError('No SVG found in clipboard. Copy SVG markup first.');
          return;
        }
        loadPastedSvg(text, 'pasted.svg', token);
      } catch {
        if (token !== loadToken) return;
        showDropzoneError('Clipboard access blocked — press Cmd+V or Ctrl+V to paste.');
      }
    });
  }

  // Branded boot banner — plain text, no %c; # and space only = consistent in any monospace font
  console.log(
    `<!--
 #####  #     #  #####  ####### #     #  #####  ###
#     # #     # #     # #     # ##   ## #     # ###
#       #     # #       #     # # # # # #       ###
 #####  #     # #  #### #     # #  #  # #  ####  #
      #  #   #  #     # #     # #     # #     #
#     #   # #   #     # #     # #     # #     # ###
 #####     #     #####  ####### #     #  #####  ###

  Oh My Goodness... Fonts! ✦
  Open-source SVG font embedder
  github.com/khawkins98/svgomg-font
-->`,
  );
  const hasChr = 'queryLocalFonts' in window;
  clog(
    hasChr ? 'local' : 'warn',
    hasChr
      ? '🔍 Local Font Access API available (Chrome/Edge)'
      : '⚠ Local Font Access API not available in this browser',
  );
}

init();
