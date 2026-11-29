import { faceKey } from '../lib/fontUtils.js';

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'hidden') node.hidden = Boolean(v);
    else node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child == null) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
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
  // Retain a single file input attached to the DOM so Safari does not GC it
  // before the asynchronous `change` event fires.
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = '.woff2,.ttf,.otf,.woff';
  fileInput.hidden = true;
  document.body.appendChild(fileInput);

  let pendingFace = null;
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    const targetFace = pendingFace;
    pendingFace = null;
    if (file && targetFace) {
      callbacks.onUploadFace(targetFace, file);
    }
  });

  function triggerFontUpload(face) {
    pendingFace = face;
    fileInput.value = '';
    fileInput.click();
  }

  function buildOsGuide() {
    return el(
      'details',
      { className: 'system-font-os-guide' },
      el('summary', {}, 'How to temporarily disable it to verify'),
      el(
        'ul',
        {},
        el(
          'li',
          {},
          el('strong', {}, 'macOS'),
          ' — Open ',
          el('em', {}, 'Font Book'),
          ', find the font, then choose ',
          el('em', {}, 'File › Disable Font'),
          '. Re-enable the same way when done.',
        ),
        el(
          'li',
          {},
          el('strong', {}, 'Windows'),
          ' — ',
          el('em', {}, 'Settings › Personalization › Fonts'),
          ', find the font, and uncheck "Show in the font list". Or open ',
          el('em', {}, 'Control Panel › Fonts'),
          ' and right-click › Hide.',
        ),
        el(
          'li',
          {},
          el('strong', {}, 'Linux'),
          ' — Move the font file out of ',
          el('code', {}, '~/.fonts/'),
          ' or ',
          el('code', {}, '/usr/share/fonts/'),
          ', then run ',
          el('code', {}, 'fc-cache -f'),
          '.',
        ),
      ),
    );
  }

  function render({
    faceResults = [],
    subsetInfo = new Map(),
    localStatus = null,
    ttcRejected = false,
    hasQueryLocalFonts = 'queryLocalFonts' in window,
  }) {
    container.innerHTML = '';

    const relevant = faceResults.filter(
      (r) =>
        r.status === 'missing' ||
        r.status === 'network-error' ||
        r.status === 'local' ||
        r.status === 'upload',
    );

    if (!relevant.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;

    const missingEntries = relevant.filter(
      (r) => r.status === 'missing' || r.status === 'network-error',
    );
    const localEntries = relevant.filter((r) => r.status === 'local');
    const uploadedEntries = relevant.filter((r) => r.status === 'upload');

    const hasMissing = missingEntries.length > 0;
    const hasLocal = localEntries.length > 0;
    const hasUploaded = uploadedEntries.length > 0;

    // 1. Honest status callout
    if (hasLocal && !hasMissing) {
      const localNames = [...new Set(localEntries.map((r) => r.face.family))].join(', ');
      container.appendChild(
        el(
          'div',
          { className: 'system-font-callout system-font-callout--found' },
          el('div', { className: 'system-font-callout-icon', textContent: '✓' }),
          el(
            'div',
            { className: 'system-font-callout-body' },
            el('strong', {}, `${localNames} detected on this device — embedded`),
            el(
              'p',
              {},
              'The font was read from your system and embedded in the output SVG. It will display correctly for ',
              el('em', {}, 'everyone'),
              ', not just users who have it installed. The embedded format is TrueType, which may be larger than .woff2 — use "Replace" below to optimise.',
            ),
            buildOsGuide(),
          ),
        ),
      );
    } else if (hasLocal && hasMissing) {
      const missingNames = [...new Set(missingEntries.map((r) => r.face.family))].join(', ');
      container.appendChild(
        el(
          'div',
          { className: 'system-font-callout' },
          el('div', { className: 'system-font-callout-icon', textContent: '⚠' }),
          el(
            'div',
            { className: 'system-font-callout-body' },
            el('strong', {}, `Some fonts resolved locally; ${missingNames} still missing`),
            el(
              'p',
              {},
              'Only some faces could be read from your device. Upload font files below for the remaining faces so the SVG renders everywhere.',
            ),
            buildOsGuide(),
          ),
        ),
      );
    } else if (hasMissing) {
      const missingNames = [...new Set(missingEntries.map((r) => r.face.family))].join(', ');
      const onlyNetworkErrors = missingEntries.every((r) => r.status === 'network-error');
      const ttcNote = ttcRejected
        ? ' TrueType Collection (.ttc) fonts on your system cannot be embedded directly — upload individual .ttf or .woff2 files below.'
        : '';
      container.appendChild(
        el(
          'div',
          { className: 'system-font-callout' },
          el('div', { className: 'system-font-callout-icon', textContent: '⚠' }),
          el(
            'div',
            { className: 'system-font-callout-body' },
            el(
              'strong',
              {},
              onlyNetworkErrors
                ? `${missingNames} could not be fetched from Fontsource`
                : `${missingNames} isn't on Fontsource — your preview may be misleading`,
            ),
            el(
              'p',
              {},
              'If your preview looks correct, your browser is rendering it with your local copy of ',
              el('em', {}, missingNames),
              '. Other users who don\'t have it installed will see a different font. Upload the font file below to embed it in the SVG for everyone.',
              ttcNote,
            ),
            buildOsGuide(),
          ),
        ),
      );
    } else if (hasUploaded) {
      const uploadedNames = [...new Set(uploadedEntries.map((r) => r.face.family))].join(', ');
      container.appendChild(
        el(
          'div',
          { className: 'system-font-callout system-font-callout--found' },
          el('div', { className: 'system-font-callout-icon', textContent: '✓' }),
          el(
            'div',
            { className: 'system-font-callout-body' },
            el('strong', {}, `${uploadedNames} embedded from uploaded font files`),
          ),
        ),
      );
    }

    // 2. Local Font Access detection button whenever unresolved faces exist
    if (hasMissing && !hasQueryLocalFonts) {
      container.appendChild(
        el(
          'p',
          { className: 'detect-local-browser-hint' },
          'Using ',
          el('strong', {}, 'Chrome or Edge'),
          '? We can automatically detect and embed this font if it\'s installed on your device. ',
          el(
            'a',
            {
              href: 'https://developer.mozilla.org/en-US/docs/Web/API/Local_Font_Access_API#browser_compatibility',
              target: '_blank',
              rel: 'noopener noreferrer',
            },
            'Firefox and Safari don\'t yet support this API.',
          ),
        ),
      );
    } else if (hasMissing && hasQueryLocalFonts) {
      const isRetry =
        localStatus === 'denied' || localStatus === 'notfound' || localStatus === 'error';
      const detectBtn = el('button', {
        type: 'button',
        className: 'detect-local-btn',
        textContent: isRetry ? 'Retry font detection' : 'Detect installed fonts',
        title:
          localStatus === 'denied'
            ? 'Permission was blocked — allow "Local fonts" in your browser site settings, then retry'
            : null,
      });

      const detectNote = el('span', {
        className: 'detect-local-note',
        textContent:
          localStatus === 'denied'
            ? 'Blocked — allow in browser site settings first'
            : 'Chrome / Edge only · requires permission',
      });

      detectBtn.addEventListener('click', async () => {
        detectBtn.disabled = true;
        detectBtn.textContent = 'Checking…';
        detectNote.className = 'detect-local-note detect-local-note--prompt';
        detectNote.textContent = "👆 Look for a permission prompt in your browser's address bar";

        const res = await callbacks.onDetectLocal();
        if (!res || res.status === 'found' || res.status === 'stale') return;

        detectBtn.disabled = false;
        detectBtn.textContent = '↺ Retry';
        if (res.status === 'denied') {
          detectNote.className = 'detect-local-note detect-local-note--err';
          detectNote.textContent =
            '🚫 Permission blocked — click the 🔒 icon in your address bar and allow "Local fonts", then retry';
        } else if (res.status === 'error') {
          detectNote.className = 'detect-local-note detect-local-note--err';
          detectNote.textContent = 'Local font query failed. Upload a font file below.';
        } else {
          detectNote.className = 'detect-local-note';
          detectNote.textContent = 'Font not found on this device. Upload a file below.';
        }
      });

      container.appendChild(
        el('div', { className: 'detect-local-row' }, detectBtn, detectNote),
      );
    }

    // 3. Per-face rows
    for (const entry of relevant) {
      const { face, status, font } = entry;
      const key = faceKey(face);
      const weightLabel =
        face.weight === 400 ? 'Regular' : face.weight === 700 ? 'Bold' : String(face.weight);
      const styleLabel = face.style !== 'normal' ? ` ${face.style}` : '';
      const faceLabel = `${face.family} ${weightLabel}${styleLabel}`;

      const row = el('div', { className: 'upload-face-row' });

      if (status === 'local' && font) {
        const kb = Math.round(font.bytes / 1024);
        const sub = subsetInfo.get(key);
        const sizeStr = sub
          ? `${Math.round(sub.originalBytes / 1024)} KB → ${Math.round(sub.subsetBytes / 1024)} KB (subset)`
          : `${kb} KB`;
        const subNote = font.substituted ? ` · matched ${font.matchedStyle}` : '';
        const label = el(
          'span',
          { className: 'upload-face-label' },
          el('span', { className: 'face-local', textContent: '✓' }),
          ` ${faceLabel} `,
          el('span', {
            className: 'face-local-note',
            textContent: `· system font · ${font.cssFormat} · ${sizeStr}${subNote}`,
          }),
        );
        const replaceBtn = el('button', {
          type: 'button',
          className: 'upload-face-replace',
          title: 'Replace system font with your own .woff2 for smaller output',
          'aria-label': `Replace ${faceLabel} with a .woff2 file`,
          textContent: 'Replace with .woff2',
        });
        replaceBtn.addEventListener('click', () => triggerFontUpload(face));
        row.append(label, replaceBtn);
      } else if (status === 'upload' && font) {
        const sub = subsetInfo.get(key);
        const sizeNote = sub
          ? ` · ${Math.round(sub.originalBytes / 1024)} KB → ${Math.round(sub.subsetBytes / 1024)} KB (subset)`
          : '';
        const label = el(
          'span',
          { className: 'upload-face-label' },
          el('span', { className: 'face-ok', textContent: '✓' }),
          ` ${faceLabel} `,
          el('span', {
            className: 'face-upload-meta',
            textContent: `· ${font.fileName}${sizeNote}`,
          }),
        );
        const removeBtn = el('button', {
          type: 'button',
          className: 'upload-face-remove',
          title: 'Remove uploaded font',
          'aria-label': `Remove ${faceLabel}`,
          textContent: '×',
        });
        removeBtn.addEventListener('click', () => callbacks.onRemoveFace(face));
        row.append(label, removeBtn);
      } else {
        const isNetErr = status === 'network-error';
        const label = el(
          'span',
          { className: 'upload-face-label' },
          el('span', { className: 'face-miss', textContent: isNetErr ? '⚠' : '✗' }),
          ` ${faceLabel}`,
          isNetErr ? el('span', { className: 'face-upload-meta', textContent: ' · CDN error' }) : null,
        );
        const uploadBtn = el('button', {
          type: 'button',
          className: 'upload-face-btn',
          'aria-label': `Upload font file for ${faceLabel}`,
          textContent: 'Upload font',
        });
        uploadBtn.addEventListener('click', () => triggerFontUpload(face));
        const dragHint = el('span', {
          className: 'upload-drag-hint',
          textContent: 'or drag here',
        });
        row.append(label, uploadBtn, dragHint);

        row.addEventListener('dragover', (ev) => {
          if ([...(ev.dataTransfer?.types ?? [])].includes('Files')) {
            ev.preventDefault();
            ev.stopPropagation();
            row.classList.add('drag-over');
          }
        });
        row.addEventListener('dragleave', (ev) => {
          ev.stopPropagation();
          if (!row.contains(ev.relatedTarget)) {
            row.classList.remove('drag-over');
          }
        });
        row.addEventListener('drop', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          row.classList.remove('drag-over');
          const droppedFile = ev.dataTransfer?.files?.[0];
          if (!droppedFile) return;
          if (!/\.(woff2?|ttf|otf)$/i.test(droppedFile.name)) {
            callbacks.onDropError(
              `"${droppedFile.name}" is not a font file. Drop a .woff2, .ttf, or .otf file.`,
            );
            return;
          }
          callbacks.onUploadFace(face, droppedFile);
        });
      }

      container.appendChild(row);
    }

    container.appendChild(
      el('div', {
        className: 'upload-license-note',
        textContent:
          'Only embed fonts if your license permits. SVGOMG-Font does not verify font rights.',
      }),
    );
  }

  return { render };
}
