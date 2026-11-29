import { utf8ByteLength } from './lib/base64.js';
import { bufferToFontObject, faceKey } from './lib/fontUtils.js';
import { queryAndMatchLocalFonts } from './lib/localFonts.js';
import { extractFontFamilies, hasDeprecatedSvgFonts } from './lib/parseSvg.js';
import { runPipeline } from './lib/pipeline.js';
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
  beforePane: $('#before-pane'),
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

const uploadPanel = createUploadPanel(els.fontUploads, {
  async onUploadFace(face, file) {
    const targetSession = session;
    if (!targetSession) return;
    try {
      const fontObj = await readFontFile(file, face);
      if (session !== targetSession) return;
      targetSession.userFonts.set(faceKey(face), fontObj);
      process();
    } catch (err) {
      if (session !== targetSession) return;
      log('err', `Font upload failed: ${err.message}`);
    }
  },
  onRemoveFace(face) {
    if (!session) return;
    session.userFonts.delete(faceKey(face));
    process();
  },
  async onDetectLocal() {
    const targetSession = session;
    if (!targetSession) return { status: 'stale' };
    const missingFaces = targetSession.lastMissingFaces ?? [];
    if (!missingFaces.length) return { status: 'notfound' };

    const res = await queryAndMatchLocalFonts(missingFaces, { allowPrompt: true });
    if (session !== targetSession) return { status: 'stale' };

    targetSession.localStatus = res.status;
    targetSession.ttcRejected = Boolean(res.ttcRejected);
    for (const [k, fontObj] of res.resolved) {
      targetSession.userFonts.set(k, fontObj);
    }
    if (res.resolved.size > 0) {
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
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (doc.querySelector('parsererror') || doc.documentElement?.localName !== 'svg') {
    reportInputError(`"${sourceName || 'Input'}" contains invalid XML and could not be parsed.`);
    return false;
  }
  setInput(text, sourceName, downloadName);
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
    reportInputError(`Failed to read "${file.name}": ${err.message}`);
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
    reportInputError(`Could not load sample "${sample.name}": ${err.message}`);
  }
}

function loadPastedSvg(text, name = 'pasted.svg') {
  ++loadToken;
  const downloadName = `${name.replace(/\.svg$/i, '')}-embedded.svg`;
  ingestSvg(text, name, downloadName);
}

function setInput(text, sourceName, downloadName) {
  session?.abortController?.abort();
  viewport.reset();

  session = {
    svg: text,
    sourceName,
    downloadName,
    processedSvg: null,
    userFonts: new Map(),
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
  els.beforeMeta.textContent = describe(text);
  els.afterMeta.textContent = '';
  els.report.innerHTML = '';

  // Add `has-file` BEFORE renderBefore so `.split-view` has non-zero dimensions
  // immediately instead of retrying in requestAnimationFrame.
  document.body.classList.add('has-file');
  viewport.renderBefore(text);

  els.closeBtn.focus();

  const kb = (utf8ByteLength(text) / 1024).toFixed(1);
  const families = extractFontFamilies(text);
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

function describe(text) {
  const families = extractFontFamilies(text);
  const hasDep = hasDeprecatedSvgFonts(text);
  const size = utf8ByteLength(text);
  return [
    `${size.toLocaleString()} bytes`,
    families.length ? `families: ${families.join(', ')}` : 'no font-family declarations',
    hasDep ? 'deprecated <font> blocks present' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

function renderAfterMeta(node, text, result) {
  node.innerHTML = '';
  const size = utf8ByteLength(text);
  node.appendChild(document.createTextNode(`${size.toLocaleString()} bytes`));

  const totalFaces = result.embeddedCount + result.alreadyEmbeddedCount;
  if (totalFaces > 0) {
    node.appendChild(document.createTextNode(' · '));
    const badge = document.createElement('span');
    const faceLabel = `${totalFaces} font face${totalFaces === 1 ? '' : 's'} embedded`;
    if (!result.anyMissing) {
      badge.className = 'meta-embedded';
      badge.textContent = `${faceLabel} · renders everywhere ✓`;
    } else {
      badge.className = 'meta-embedded meta-partial';
      badge.textContent = `${faceLabel} · some faces missing`;
    }
    node.appendChild(badge);
  }
}

function renderNoFontsReport(lines) {
  els.report.innerHTML = '';
  const warn = document.createElement('span');
  warn.className = 'warn';
  warn.appendChild(document.createTextNode('No '));
  const code = document.createElement('code');
  code.textContent = 'font-family';
  warn.appendChild(code);
  warn.appendChild(
    document.createTextNode(
      ' declarations found — this SVG has no fonts to embed.\nWrong tool? If you just need to optimise an SVG, try ',
    ),
  );
  const link = document.createElement('a');
  link.href = 'https://svgomg.net/';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = 'SVGOMG →';
  warn.appendChild(link);
  els.report.appendChild(warn);

  if (lines.length) {
    const extra = document.createElement('span');
    extra.textContent = '\n' + lines.join('\n');
    els.report.appendChild(extra);
  }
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
  viewport.clearAfter();
  els.afterMeta.textContent = '';

  const opts = {
    embed: els.optEmbed.checked,
    svgo: els.optSvgo.checked,
    strip: els.optStrip.checked,
    subset: els.optSubset.checked,
  };
  log('info', 'Processing…');

  try {
    const result = await runPipeline(s.svg, opts, {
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
        return queryAndMatchLocalFonts(faces, localOpts);
      },
    });

    if (session !== s || s.runId !== myRunId) return;

    if (result.localStatus) s.localStatus = result.localStatus;
    if (result.ttcRejected) s.ttcRejected = true;
    for (const [k, fontObj] of result.newlyResolvedLocal) {
      s.userFonts.set(k, fontObj);
    }
    s.lastMissingFaces = result.missingFaces;
    s.processedSvg = result.svg;

    viewport.renderAfter(result.svg);
    renderAfterMeta(els.afterMeta, result.svg, result);
    els.download.hidden = false;
    els.copyBtn.hidden = false;

    if (result.noFontFound) {
      renderNoFontsReport(result.lines);
      uploadPanel.render({ faceResults: [] });
    } else if (result.anyMissing || result.anyLocalFont) {
      els.report.innerHTML = '';
      const warn = document.createElement('span');
      warn.className = 'warn';

      let header;
      if (result.anyLocalFont && !result.anyMissing) {
        header =
          'Font not found on Fontsource CDN — loaded from your device instead.\n' +
          'Embedded as TrueType, which may be larger than .woff2.\n' +
          'Upload .woff2 files below to reduce output size:\n\n';
      } else if (result.anyLocalFont && result.anyMissing) {
        header =
          'Some fonts loaded from your device; others could not be found.\n' +
          'Upload .woff2 / .ttf / .otf files below for the missing faces:\n\n';
      } else if (result.anyNetworkError) {
        header =
          'Fontsource CDN request failed (network or server error).\n' +
          'Toggle an option to retry, or upload a font file below:\n\n';
      } else {
        let detectionNote = '';
        if (s.localStatus === 'notfound') {
          detectionNote = 'Checked your installed fonts — not found on this device.\n';
        } else if (s.localStatus === 'denied') {
          detectionNote = 'Local font detection was blocked by your browser.\n';
        }
        header =
          'Font not on Fontsource (commercial/proprietary).\n' +
          detectionNote +
          'Upload a font file below to embed it:\n\n';
      }

      warn.textContent = header + result.lines.join('\n');
      els.report.appendChild(warn);

      uploadPanel.render({
        faceResults: result.faces,
        subsetInfo: result.subsetInfo,
        localStatus: s.localStatus,
        ttcRejected: s.ttcRejected,
      });
    } else {
      log('ok', result.lines.join('\n'));
      uploadPanel.render({
        faceResults: result.faces,
        subsetInfo: result.subsetInfo,
        localStatus: s.localStatus,
        ttcRejected: s.ttcRejected,
      });
    }
  } catch (err) {
    if (err?.name === 'AbortError' || session !== s || s.runId !== myRunId) return;
    s.processedSvg = null;
    els.download.hidden = true;
    els.copyBtn.hidden = true;
    log('err', `Processing failed: ${err.message}`);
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
  els.report.innerHTML = '';
  const span = document.createElement('span');
  span.className = level === 'ok' ? 'ok' : level === 'err' ? 'err' : level === 'warn' ? 'warn' : '';
  span.textContent = msg;
  els.report.appendChild(span);
}

function init() {
  for (const s of SAMPLES) {
    const btn = document.createElement('button');
    // Explicit aria-label; otherwise the two spans concatenate without a
    // separator ("Roboto carddeprecated SVG fonts") to screen readers.
    btn.setAttribute('aria-label', `Load sample: ${s.name} — ${s.hint}`);
    const nameEl = document.createElement('span');
    nameEl.className = 'sample-name';
    nameEl.textContent = s.name;
    const hintEl = document.createElement('span');
    hintEl.className = 'sample-hint';
    hintEl.textContent = s.hint;
    btn.append(nameEl, hintEl);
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
      viewport.resetView();
      viewport.applyTransform();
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
          const content = await file.text();
          loadPastedSvg(content, file.name || 'pasted.svg');
        }
      } else {
        svgItem.getAsString((str) => loadPastedSvg(str));
      }
    }
  });

  // "Paste SVG" button in the dropzone
  const pasteBtn = $('#paste-btn');
  if (pasteBtn) {
    pasteBtn.addEventListener('click', async () => {
      try {
        const text = await navigator.clipboard.readText();
        if (!/<svg[\s>]/i.test(text)) {
          showDropzoneError('No SVG found in clipboard. Copy SVG markup first.');
          return;
        }
        loadPastedSvg(text);
      } catch {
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
