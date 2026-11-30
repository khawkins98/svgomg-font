import { faceKey, formatFaceLabel } from '../lib/fontUtils.js';
import { cloneTemplate, el } from './dom.js';

const FORMAT_LABELS = { truetype: 'TrueType', opentype: 'OpenType', woff2: '.woff2', woff: '.woff' };
const DETECT_FAIL_UI = {
  denied: ['detect-local-note detect-local-note--err', '🚫 Permission blocked — click the 🔒 icon in your address bar and allow "Local fonts", then retry'],
  error: ['detect-local-note detect-local-note--err', 'Local font query failed. Upload a font file below.'],
  notfound: ['detect-local-note', 'Font not found on this device. Upload a file below.'],
};

/**
 * Derive deduplicated human-readable font container names from resolved face entries.
 *
 * @param {Array<{font?: {cssFormat?: string}}>} entries
 * @returns {string[]}
 */
export function formatContainerNames(entries = []) {
  return [...new Set(entries.map((r) => FORMAT_LABELS[r.font?.cssFormat] ?? r.font?.cssFormat).filter(Boolean))];
}

/**
 * Create a safe, DOM-only upload & local-font slot controller for `#font-uploads`.
 *
 * @param {HTMLElement} container
 * @param {{
 *   onUploadFace: (face: object, file: File) => void | Promise<void>,
 *   onRemoveFace: (face: object) => void,
 *   onDetectLocal: () => Promise<{status: string}>,
 *   onDropError: (msg: string) => void,
 * }} callbacks
 */
export function createUploadPanel(container, callbacks) {
  // Retain a single file input attached to the DOM so Safari does not GC it before `change` fires.
  const fileInput = Object.assign(document.createElement('input'), {
    type: 'file',
    accept: '.woff2,.ttf,.otf,.woff',
    hidden: true,
  });
  document.body.appendChild(fileInput);

  let pendingFace = null;
  let pendingFocusId = null;

  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    const targetFace = pendingFace;
    pendingFace = null;
    if (file && targetFace) callbacks.onUploadFace(targetFace, file);
    else pendingFocusId = null;
  });
  fileInput.addEventListener('cancel', () => {
    pendingFace = null;
    pendingFocusId = null;
  });

  function triggerFontUpload(face, focusId) {
    pendingFace = face;
    pendingFocusId = focusId;
    fileInput.value = '';
    fileInput.click();
  }

  function buildCallout({ found = false, icon, title, body = null, guide = false }, wasGuideOpen) {
    const guideFrag = guide ? cloneTemplate('tpl-os-guide') : null;
    const details = guideFrag?.querySelector('.system-font-os-guide');
    if (details && wasGuideOpen) details.open = true;
    return el(
      'div',
      { className: found ? 'system-font-callout system-font-callout--found' : 'system-font-callout' },
      el('div', { className: 'system-font-callout-icon', textContent: icon }),
      el('div', { className: 'system-font-callout-body' }, el('strong', {}, title), body, guideFrag),
    );
  }

  function attachFontDrop(row, face) {
    row.addEventListener('dragover', (ev) => {
      if (![...(ev.dataTransfer?.types ?? [])].includes('Files')) return;
      ev.preventDefault();
      ev.stopPropagation();
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', (ev) => {
      ev.stopPropagation();
      if (!row.contains(ev.relatedTarget)) row.classList.remove('drag-over');
    });
    row.addEventListener('drop', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      row.classList.remove('drag-over');
      const droppedFile = ev.dataTransfer?.files?.[0];
      if (!droppedFile) return;
      if (!/\.(woff2?|ttf|otf)$/i.test(droppedFile.name)) {
        callbacks.onDropError(`"${droppedFile.name}" is not a font file. Drop a .woff2, .ttf, or .otf file.`);
        return;
      }
      callbacks.onUploadFace(face, droppedFile);
    });
  }

  function buildFaceRow(entry, subsetInfo) {
    const { face, status, font } = entry;
    const key = faceKey(face);
    const faceLabel = formatFaceLabel(face, { friendlyWeight: true });
    const focusId = `face:${key}`;
    const sub = subsetInfo.get(key);
    const subsetStr = sub
      ? `${Math.round(sub.originalBytes / 1024)} KB → ${Math.round(sub.subsetBytes / 1024)} KB (subset)`
      : null;

    let spec;
    if (status === 'local' && font) {
      const sizeStr = subsetStr ?? `${Math.round(font.bytes / 1024)} KB`;
      const subNote = font.substituted ? ` · matched ${font.matchedStyle}` : '';
      spec = {
        iconClass: 'face-local', icon: '✓', metaClass: 'face-local-note',
        metaText: `· system font · ${font.cssFormat} · ${sizeStr}${subNote}`,
        btnClass: 'upload-face-replace', btnTitle: 'Replace system font with your own .woff2 for smaller output',
        btnAria: `Replace ${faceLabel} with a .woff2 file`, btnText: 'Replace with .woff2',
        onClick: () => triggerFontUpload(face, focusId),
      };
    } else if (status === 'upload' && font) {
      spec = {
        iconClass: 'face-ok', icon: '✓', metaClass: 'face-upload-meta',
        metaText: `· ${font.fileName}${subsetStr ? ` · ${subsetStr}` : ''}`,
        btnClass: 'upload-face-remove', btnTitle: 'Remove uploaded font',
        btnAria: `Remove ${faceLabel}`, btnText: '×',
        onClick: () => {
          pendingFocusId = focusId;
          callbacks.onRemoveFace(face);
        },
      };
    } else {
      const isNetErr = status === 'network-error';
      spec = {
        iconClass: 'face-miss', icon: isNetErr ? '⚠' : '✗',
        metaClass: isNetErr ? 'face-upload-meta' : null, metaText: isNetErr ? '· CDN error' : null,
        btnClass: 'upload-face-btn', btnAria: `Upload font file for ${faceLabel}`, btnText: 'Upload font',
        onClick: () => triggerFontUpload(face, focusId), droppable: true,
      };
    }

    const label = el(
      'span',
      { className: 'upload-face-label' },
      el('span', { className: spec.iconClass, textContent: spec.icon }),
      ` ${faceLabel}${spec.metaText ? ' ' : ''}`,
      spec.metaText ? el('span', { className: spec.metaClass, textContent: spec.metaText }) : null,
    );
    const btn = el('button', {
      type: 'button',
      className: spec.btnClass,
      'data-focus-id': focusId,
      title: spec.btnTitle,
      'aria-label': spec.btnAria,
      textContent: spec.btnText,
    });
    btn.addEventListener('click', spec.onClick);

    const row = el(
      'div',
      { className: 'upload-face-row' },
      label,
      btn,
      spec.droppable ? el('span', { className: 'upload-drag-hint', textContent: 'or drag here' }) : null,
    );
    if (spec.droppable) attachFontDrop(row, face);
    return row;
  }

  function renderCallout(byStatus, names, ttcRejected, wasGuideOpen) {
    const hasMissing = byStatus.missing.length > 0;
    const hasLocal = byStatus.local.length > 0;

    if (hasLocal && !hasMissing) {
      const formats = formatContainerNames(byStatus.local);
      const onlyWoff2 = formats.length > 0 && formats.every((f) => f === '.woff2');
      const formatTail = onlyWoff2
        ? ' The embedded format is .woff2.'
        : formats.length
          ? ` The embedded format is ${formats.join(' / ')}, which may be larger than .woff2 — use "Replace" below to optimise.`
          : ' Use "Replace" below to optimise with .woff2.';
      return buildCallout({
        found: true, icon: '✓', title: `${names('local')} detected on this device — embedded`, guide: true,
        body: el('p', {}, 'The font was read from your system and embedded in the output SVG. It will display correctly for ', el('em', {}, 'everyone'), `, not just users who have it installed.${formatTail}`),
      }, wasGuideOpen);
    }
    if (hasLocal && hasMissing) {
      return buildCallout({
        icon: '⚠', title: `Some fonts resolved locally; ${names('missing')} still missing`, guide: true,
        body: el('p', {}, 'Only some faces could be read from your device. Upload font files below for the remaining faces so the SVG renders everywhere.'),
      }, wasGuideOpen);
    }
    if (hasMissing) {
      const missingNames = names('missing');
      const onlyNetworkErrors = byStatus.missing.every((r) => r.status === 'network-error');
      const ttcNote = ttcRejected
        ? ' TrueType Collection (.ttc) fonts on your system cannot be embedded directly — upload individual .ttf or .woff2 files below.'
        : '';
      return buildCallout({
        icon: '⚠', guide: true,
        title: onlyNetworkErrors
          ? `${missingNames} could not be fetched from Fontsource`
          : `${missingNames} isn't on Fontsource — your preview may be misleading`,
        body: el('p', {}, 'If your preview looks correct, your browser is rendering it with your local copy of ', el('em', {}, missingNames), ". Other users who don't have it installed will see a different font. Upload the font file below to embed it in the SVG for everyone.", ttcNote),
      }, wasGuideOpen);
    }
    return buildCallout({ found: true, icon: '✓', title: `${names('upload')} embedded from uploaded font files` }, wasGuideOpen);
  }

  function buildDetectRow(localStatus) {
    const isRetry = localStatus === 'denied' || localStatus === 'notfound' || localStatus === 'error';
    const detectBtn = el('button', {
      type: 'button',
      className: 'detect-local-btn',
      'data-focus-id': 'detect',
      textContent: isRetry ? 'Retry font detection' : 'Detect installed fonts',
      title: localStatus === 'denied' ? 'Permission was blocked — allow "Local fonts" in your browser site settings, then retry' : null,
    });
    const detectNote = el('span', {
      className: 'detect-local-note',
      textContent: localStatus === 'denied' ? 'Blocked — allow in browser site settings first' : 'Chrome / Edge only · requires permission',
    });

    detectBtn.addEventListener('click', async () => {
      pendingFocusId = 'detect';
      detectBtn.disabled = true;
      detectBtn.textContent = 'Checking…';
      detectNote.className = 'detect-local-note detect-local-note--prompt';
      detectNote.textContent = "👆 Look for a permission prompt in your browser's address bar";

      let res;
      try {
        res = await callbacks.onDetectLocal();
      } catch {
        res = { status: 'error' };
      }
      if (!res || res.status === 'found' || res.status === 'stale') return;

      detectBtn.disabled = false;
      detectBtn.textContent = '↺ Retry';
      const [cls, text] = DETECT_FAIL_UI[res.status] ?? DETECT_FAIL_UI.notfound;
      detectNote.className = cls;
      detectNote.textContent = text;
      if (document.activeElement === document.body && pendingFocusId === 'detect' && detectBtn.isConnected) {
        detectBtn.focus();
        pendingFocusId = null;
      }
    });

    return el('div', { className: 'detect-local-row' }, detectBtn, detectNote);
  }

  function render({
    faceResults = [],
    subsetInfo = new Map(),
    localStatus = null,
    ttcRejected = false,
    hasQueryLocalFonts = 'queryLocalFonts' in window,
  }) {
    const hadContainerFocus = container.contains(document.activeElement);
    const restoreFocusId = hadContainerFocus
      ? (document.activeElement?.dataset?.focusId ?? pendingFocusId)
      : document.activeElement === document.body && pendingFocusId
        ? pendingFocusId
        : null;
    const shouldRestoreFocus = hadContainerFocus || restoreFocusId !== null;
    pendingFocusId = null;

    const wasGuideOpen = Boolean(container.querySelector('.system-font-os-guide')?.open);
    container.replaceChildren();

    const relevant = [];
    const byStatus = { missing: [], local: [], upload: [] };
    const familySets = { missing: new Set(), local: new Set(), upload: new Set() };
    for (const r of faceResults) {
      const bucket = r.status === 'network-error' ? 'missing' : r.status;
      if (!byStatus[bucket]) continue;
      relevant.push(r);
      byStatus[bucket].push(r);
      familySets[bucket].add(r.face.family);
    }

    if (!relevant.length) {
      container.hidden = true;
      if (shouldRestoreFocus) document.getElementById('close-btn')?.focus();
      return;
    }
    container.hidden = false;

    const names = (bucket) => [...familySets[bucket]].join(', ');
    container.appendChild(renderCallout(byStatus, names, ttcRejected, wasGuideOpen));

    if (byStatus.missing.length > 0) {
      const missingControl = hasQueryLocalFonts ? buildDetectRow(localStatus) : cloneTemplate('tpl-local-font-hint');
      if (missingControl) container.appendChild(missingControl);
    }

    for (const entry of relevant) container.appendChild(buildFaceRow(entry, subsetInfo));
    container.appendChild(
      el('div', { className: 'upload-license-note', textContent: 'Only embed fonts if your license permits. SVGOMG-Font does not verify font rights.' }),
    );

    if (shouldRestoreFocus) {
      const focusables = [...container.querySelectorAll('[data-focus-id]')];
      const target = (restoreFocusId && focusables.find((n) => n.dataset.focusId === restoreFocusId)) || focusables[0];
      target?.focus();
    }
  }

  return { render };
}
