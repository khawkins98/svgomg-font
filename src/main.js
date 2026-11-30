import { $, el } from './ui/dom.js';

const SVG_CANDIDATE_RE = /<svg(?=[\s/>])/i;
const SAMPLES = [
  ['roboto-card', 'Roboto card', 'deprecated SVG fonts', 'roboto-card.svg'],
  ['open-sans-list', 'Open Sans list', 'no system fallback', 'open-sans-list.svg'],
  ['lato-mixed', 'Lato regular + bold', 'mixed weights', 'lato-mixed.svg'],
  ['inter-headline', 'Inter headline', 'modern sans-serif', 'inter-headline.svg'],
  ['helvetica-neue', 'Helvetica Neue report', 'font not on Fontsource', 'helvetica-neue-report.svg'],
  ['optima-quote', 'Optima quote', 'macOS local font test', 'optima-quote.svg'],
];

const drop = $('#dropzone');
const dropError = $('#dropzone-error');
const fileInput = $('#file-input');
const heroFileBtn = $('#hero-file-btn');
const aboutBtn = $('#about-btn');
const aboutDialog = $('#about-dialog');

let loadToken = 0;
let editor = null;
let editorPromise = null;
let dropzoneErrorTimer = null;
let dragDepth = 0;

const errMsg = (err) => (err instanceof Error ? err.message : String(err));

// Styled console logger — keeps DevTools output consistent and readable.
function clog(level, ...parts) {
  const c = { ok: '#4ade80', warn: '#fbbf24', err: '#f87171', local: '#60a5fa', info: '#a78bfa' };
  console.log(`%c[SVGOMG]%c ${parts.join(' ')}`, `color:${c[level] ?? c.info};font-weight:bold;font-family:monospace`, 'color:inherit;font-family:monospace');
}

function showDropzoneError(msg) {
  if (!dropError) return;
  clearTimeout(dropzoneErrorTimer);
  dropError.textContent = msg;
  dropError.hidden = false;
  dropzoneErrorTimer = setTimeout(() => { dropError.hidden = true; }, 4000);
}

function reportInputError(msg) {
  if (!document.body.classList.contains('has-file') || !editor) showDropzoneError(msg);
  else editor.logError(msg);
}

const getEditor = () => (editorPromise ??= import('./ui/editor.js')
  .then(({ createEditor }) => (editor = createEditor({
    clog,
    reportInputError,
    onClose: () => { ++loadToken; document.body.classList.remove('has-file'); heroFileBtn.focus(); },
  })))
  .catch((err) => { editorPromise = null; throw err; }));

async function openSvgText(text, sourceName = 'pasted.svg', token = ++loadToken) {
  if (token !== loadToken) return false;
  if (!SVG_CANDIDATE_RE.test(text)) {
    reportInputError(`"${sourceName || 'Input'}" does not appear to be a valid SVG file.`);
    return false;
  }
  try {
    const ed = await getEditor();
    return token === loadToken && ed.ingestSvg(text, sourceName, `${sourceName.replace(/\.svg$/i, '')}-embedded.svg`);
  } catch (err) {
    if (token === loadToken) reportInputError(`Failed to load "${sourceName || 'Input'}": ${errMsg(err)}`);
    return false;
  }
}

async function loadFromReader(sourceLabel, readerFn) {
  const token = ++loadToken;
  try {
    const text = await readerFn();
    if (token === loadToken) await openSvgText(text, sourceLabel, token);
  } catch (err) {
    if (token === loadToken) reportInputError(`Failed to load "${sourceLabel}": ${errMsg(err)}`);
  }
}

function loadFile(file) {
  if (!/\.svg$/i.test(file.name)) reportInputError(`"${file.name}" is not an SVG file. Only .svg files are accepted.`);
  else loadFromReader(file.name, () => file.text());
}

function init() {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  const samplesEl = $('#samples');
  for (const [, name, hint, file] of SAMPLES) {
    // Explicit aria-label; otherwise the two spans concatenate without a separator.
    const btn = el('button', { 'aria-label': `Load sample: ${name} — ${hint}` },
      el('span', { className: 'sample-name', textContent: name }),
      el('span', { className: 'sample-hint', textContent: hint }));
    btn.addEventListener('click', () => loadFromReader(file, async () => {
      const res = await fetch(`${base}/samples/${file}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    }));
    samplesEl.appendChild(btn);
  }

  aboutBtn.addEventListener('click', () => { aboutDialog.showModal(); aboutBtn.setAttribute('aria-expanded', 'true'); });
  $('#about-close').addEventListener('click', () => aboutDialog.close());
  aboutDialog.addEventListener('click', (e) => {
    if (e.target !== aboutDialog || (e.clientX === 0 && e.clientY === 0)) return;
    const r = aboutDialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) aboutDialog.close();
  });
  aboutDialog.addEventListener('close', () => {
    aboutBtn.setAttribute('aria-expanded', 'false');
    setTimeout(() => aboutBtn.focus(), 0);
  });

  const openFilePicker = () => { fileInput.value = ''; fileInput.click(); };
  heroFileBtn.addEventListener('click', openFilePicker);
  $('#replace-btn').addEventListener('click', openFilePicker);
  drop.addEventListener('click', (e) => !e.target.closest?.('button, a') && openFilePicker());
  fileInput.addEventListener('change', (e) => e.target.files?.[0] && loadFile(e.target.files[0]));

  const hasFileDrag = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  for (const evt of ['dragenter', 'dragover', 'dragleave', 'drop']) {
    document.addEventListener(evt, (e) => {
      if (!hasFileDrag(e)) return;
      e.preventDefault();
      if (evt === 'dragenter') dragDepth++;
      else if (evt === 'dragleave') dragDepth = Math.max(0, dragDepth - 1);
      else if (evt === 'drop') dragDepth = 0;
      drop.classList.toggle('drag', dragDepth > 0 || evt === 'dragover');
      if (evt === 'drop' && !(e.target instanceof Element && e.target.closest('.upload-face-row'))) {
        const file = e.dataTransfer?.files?.[0];
        if (file) loadFile(file);
      }
    });
  }

  document.addEventListener('paste', (e) => {
    if (aboutDialog.open || e.target?.closest?.('input,textarea,select,[contenteditable]')) return;
    const items = Array.from(e.clipboardData?.items ?? []);
    const text = e.clipboardData?.getData('text') ?? '';
    const svgItem = items.find((it) => it.type === 'image/svg+xml');
    const imageItem = items.find((it) => /^image\/(png|jpeg|gif|webp|bmp)$/.test(it.type));
    if (imageItem && !svgItem && !SVG_CANDIDATE_RE.test(text)) {
      return reportInputError('Looks like you copied an image — paste SVG markup instead, or drop an .svg file here.');
    }
    if (SVG_CANDIDATE_RE.test(text)) { e.preventDefault(); return openSvgText(text, 'pasted.svg', ++loadToken); }
    if (!svgItem) return;
    e.preventDefault();
    if (svgItem.kind === 'file') {
      const file = svgItem.getAsFile();
      if (file) loadFromReader(file.name || 'pasted.svg', () => file.text());
    } else {
      const token = ++loadToken;
      svgItem.getAsString((str) => token === loadToken && openSvgText(str, 'pasted.svg', token));
    }
  });

  $('#paste-btn')?.addEventListener('click', async () => {
    const token = ++loadToken;
    try {
      const text = await navigator.clipboard.readText();
      if (token !== loadToken) return;
      if (!SVG_CANDIDATE_RE.test(text)) showDropzoneError('No SVG found in clipboard. Copy SVG markup first.');
      else await openSvgText(text, 'pasted.svg', token);
    } catch {
      if (token === loadToken) showDropzoneError('Clipboard access blocked — press Cmd+V or Ctrl+V to paste.');
    }
  });

  // Branded boot banner — plain text, no %c; # and space only = consistent in any monospace font
  console.log(`<!--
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
-->`);
  const hasChr = 'queryLocalFonts' in window;
  clog(hasChr ? 'local' : 'warn', hasChr ? '🔍 Local Font Access API available (Chrome/Edge)' : '⚠ Local Font Access API not available in this browser');
}

init();
