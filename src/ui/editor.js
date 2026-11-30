import { utf8ByteLength } from '../lib/base64.js';
import { bufferToFontObject, faceKey, toError } from '../lib/fontUtils.js';
import { queryAndMatchLocalFonts } from '../lib/localFonts.js';
import { analyzeSvg } from '../lib/parseSvg.js';
import { finalizeSvgo, runPipeline } from '../lib/pipeline.js';
import { $, el } from './dom.js';
import { createUploadPanel, formatContainerNames } from './uploadPanel.js';
import { createViewportController } from './viewport.js';

const SVG_CANDIDATE_RE = /<svg(?=[\s/>])/i;

/**
 * Create the lazy-loaded editor controller (preview viewport, font pipeline,
 * HUD options, upload slots, and export actions).
 *
 * @param {{
 *   clog: (level: string, ...parts: unknown[]) => void,
 *   reportInputError: (msg: string) => void,
 *   onClose: () => void,
 * }} deps
 */
export function createEditor({ clog, reportInputError, onClose }) {
  const els = {
    loadedName: $('#loaded-name'),
    closeBtn: $('#close-btn'),
    splitView: $('#split-view'),
    splitHandle: $('#split-handle'),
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
  };

  // Cross-file Fontsource cache (keyed by faceKey; transient failures are evicted).
  const fontCache = new Map();

  let session = null;
  let copyResetTimer = null;

  function log(level, msg) {
    const cls = level === 'ok' ? 'ok' : level === 'err' ? 'err' : level === 'warn' ? 'warn' : '';
    els.report.replaceChildren(el('span', { className: cls, textContent: msg }));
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
    onPreviewError: (pane) => {
      clog('warn', `Preview (${pane ?? 'image'}) failed to decode in this browser — export output is unaffected.`);
      if (els.report.querySelector('[data-preview-warn]')) return;
      const prefix = els.report.childNodes.length ? '\n' : '';
      els.report.append(
        el('span', {
          className: 'warn',
          'data-preview-warn': '1',
          textContent: `${prefix}⚠ Preview image failed to decode in this browser — export output is unaffected.`,
        }),
      );
    },
  });

  function getLocalFontList(targetSession, forceRefresh = false) {
    if (typeof window.queryLocalFonts !== 'function') {
      return Promise.reject(new Error('Local Font Access API unavailable'));
    }
    if (forceRefresh) {
      targetSession.localFontListPromise = null;
      targetSession.localInventoryGen++;
      targetSession.localNotFoundKeys.clear();
    }
    if (!targetSession.localFontListPromise) {
      const p = Promise.resolve()
        .then(() => window.queryLocalFonts())
        .catch((err) => {
          if (targetSession.localFontListPromise === p) {
            targetSession.localFontListPromise = null;
          }
          throw err;
        });
      targetSession.localFontListPromise = p;
    }
    return targetSession.localFontListPromise;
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
      let callGen = targetSession.localInventoryGen;
      const freshQuery =
        typeof window.queryLocalFonts === 'function'
          ? () => {
              const p = getLocalFontList(targetSession, true);
              callGen = targetSession.localInventoryGen;
              return p;
            }
          : undefined;
      const res = await queryAndMatchLocalFonts(missingFaces, {
        allowPrompt: true,
        ...(freshQuery ? { queryLocalFonts: freshQuery } : {}),
      });
      if (session !== targetSession) return { status: 'stale' };

      targetSession.localStatus = res.status;
      targetSession.ttcRejected = Boolean(res.ttcRejected);
      if (
        targetSession.localInventoryGen === callGen &&
        (res.status === 'found' || res.status === 'notfound')
      ) {
        for (const face of missingFaces) {
          const k = faceKey(face);
          if (!res.resolved?.has(k)) targetSession.localNotFoundKeys.add(k);
        }
      }

      let added = false;
      for (const [k, fontObj] of res.resolved) {
        if (!targetSession.userFonts.has(k)) {
          targetSession.userFonts.set(k, fontObj);
          added = true;
        }
      }
      if (added) {
        targetSession.userFontsVersion++;
        process();
      }
      return { status: res.status };
    },
    onDropError(msg) {
      log('err', msg);
    },
  });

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
        : `${faceLabel} · embedded ✓`,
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
      const localEntries = (result.faces ?? []).filter((r) => r.status === 'local');
      const formats = formatContainerNames(localEntries);
      const onlyWoff2 = formats.length > 0 && formats.every((f) => f === '.woff2');
      const formatNote = onlyWoff2
        ? 'Embedded as .woff2.\n\n'
        : formats.length
          ? `Embedded as ${formats.join(' / ')}, which may be larger than .woff2.\nUpload .woff2 files below to reduce output size:\n\n`
          : 'Upload .woff2 files below to reduce output size:\n\n';
      return 'Font not found on Fontsource CDN — loaded from your device instead.\n' + formatNote;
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
    return `${opts.strip ? 1 : 0}|${opts.embed ? 1 : 0}|${opts.embed && opts.subset ? 1 : 0}|${userFontsVersion}`;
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
      const cached = s.preSvgoCache?.key === cacheKey ? s.preSvgoCache : null;
      let result;

      if (cached) {
        if (!opts.svgo) {
          result = cached.baseResult;
        } else if (cached.svgoResult) {
          result = cached.svgoResult;
        } else {
          result = await finalizeSvgo(cached.baseResult, {
            svgo: true,
            signal: controller.signal,
          });
          if (session !== s || s.runId !== myRunId) return;
          if (result.svgoOk) cached.svgoResult = result;
        }
      } else {
        result = await runPipeline(s.svg, opts, {
          analysis: s.analysis,
          inputBytes: s.inputBytes,
          fontCache,
          userFonts: s.userFonts,
          allowLocalPrompt: false,
          signal: controller.signal,
          onLog: clog,
          resolveLocalFonts: async (faces, localOpts) => {
            if (s.localStatus === 'denied') {
              return { resolved: new Map(), status: 'denied', ttcRejected: s.ttcRejected };
            }
            const candidates = faces.filter((f) => !s.localNotFoundKeys.has(faceKey(f)));
            if (!candidates.length) {
              return { resolved: new Map(), status: 'notfound', ttcRejected: s.ttcRejected };
            }
            const startGen = s.localInventoryGen;
            const res = await queryAndMatchLocalFonts(candidates, {
              ...localOpts,
              ...(typeof window.queryLocalFonts === 'function'
                ? { queryLocalFonts: () => getLocalFontList(s) }
                : {}),
            });
            if (
              s.localInventoryGen === startGen &&
              (res.status === 'found' || res.status === 'notfound')
            ) {
              for (const face of candidates) {
                const k = faceKey(face);
                if (!res.resolved?.has(k)) s.localNotFoundKeys.add(k);
              }
            }
            return res;
          },
        });

        if (session !== s || s.runId !== myRunId) return;

        if (result.localStatus) s.localStatus = result.localStatus;
        if (result.ttcRejected) s.ttcRejected = true;
        if (result.newlyResolvedLocal.size > 0) {
          let added = false;
          for (const [k, fontObj] of result.newlyResolvedLocal) {
            if (!s.userFonts.has(k)) {
              s.userFonts.set(k, fontObj);
              added = true;
            }
          }
          if (added) s.userFontsVersion++;
        }

        if (!result.anyNetworkError) {
          const baseResult = {
            ...result,
            newlyResolvedLocal: new Map(),
            svg: result.preSvgoSvg,
            lines: result.preSvgoLines,
            outputBytes: result.preSvgoBytes,
          };
          s.preSvgoCache = {
            key: makeCacheKey(opts, s.userFontsVersion),
            baseResult,
            svgoResult: opts.svgo && result.svgoOk ? result : null,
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

  function setInput(text, sourceName, downloadName, analysis) {
    session?.abortController?.abort();
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
    if (els.copyBtnLabel) els.copyBtnLabel.textContent = 'Copy SVG';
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
      localFontListPromise: null,
      localInventoryGen: 0,
      localNotFoundKeys: new Set(),
      localStatus: null,
      ttcRejected: false,
      lastMissingFaces: [],
      runId: 0,
      abortController: null,
    };

    els.fontUploads.replaceChildren();
    els.fontUploads.hidden = true;
    els.download.hidden = true;
    els.copyBtn.hidden = true;
    els.loadedName.textContent = sourceName;
    els.beforeMeta.textContent = describe(analysis, inputBytes);
    els.afterMeta.textContent = '';
    els.report.replaceChildren();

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

  function ingestSvg(text, sourceName, downloadName) {
    if (!SVG_CANDIDATE_RE.test(text)) {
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

  function closeFile() {
    session?.abortController?.abort();
    session = null;
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
    if (els.copyBtnLabel) els.copyBtnLabel.textContent = 'Copy SVG';
    viewport.reset();

    els.beforeMeta.textContent = '';
    els.afterMeta.textContent = '';
    els.report.replaceChildren();
    els.fontUploads.replaceChildren();
    els.fontUploads.hidden = true;
    els.loadedName.textContent = '';
    els.download.hidden = true;
    els.copyBtn.hidden = true;
    onClose();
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

  els.closeBtn.addEventListener('click', closeFile);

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

  return {
    ingestSvg,
    logError: (msg) => log('err', msg),
  };
}
