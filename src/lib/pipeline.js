import { utf8ByteLength } from './base64.js';
import { embedFontFaces } from './embedFonts.js';
import { parseFamily, resolveFontsourceFace } from './fetchFont.js';
import { faceKey, formatFaceLabel, toError } from './fontUtils.js';
import { svgoPass } from './optimize.js';
import { analyzeSvg, stripDeprecatedSvgFonts } from './parseSvg.js';

function faceLabel(face, font = null, parsed = parseFamily(face.family)) {
  return formatFaceLabel(face, {
    weight: font?.weight ?? face.weight,
    style: font?.style ?? face.style,
    verbatimFamily: parsed.weightExplicit || parsed.italic,
  });
}

function abortError(signal) {
  return signal?.reason?.name === 'AbortError'
    ? signal.reason
    : new DOMException('Aborted', 'AbortError');
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));

  // Prevent unhandled rejection warnings if abort wins the race before `promise` settles.
  promise.catch(() => {});

  let onAbort;
  const abortPromise = new Promise((_, reject) => {
    onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
  });

  return Promise.race([promise, abortPromise]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

/**
 * Run the SVG font-embedding pipeline cleanly outside DOM state.
 *
 * @param {string} svgText
 * @param {{embed: boolean, svgo: boolean, strip: boolean, subset: boolean}} opts
 * @param {{
 *   fontCache?: Map<string, Promise<object>>,
 *   userFonts?: Map<string, object>,
 *   resolveCdnFace?: (face: object, opts?: object) => Promise<object>,
 *   resolveLocalFonts?: (faces: Array<object>, opts?: object) => Promise<object>,
 *   allowLocalPrompt?: boolean,
 *   subsetFont?: ((font: object, codepoints: Set<number>) => Promise<object>) | null,
 *   optimizeSvg?: (svg: string) => Promise<string>,
 *   signal?: AbortSignal,
 *   onLog?: (level: string, msg: string) => void,
 *   analysis?: object | null,
 * }} [deps]
 * @returns {Promise<object>}
 */
export async function runPipeline(svgText, opts, deps = {}) {
  const {
    fontCache = new Map(),
    userFonts = new Map(),
    resolveCdnFace = resolveFontsourceFace,
    resolveLocalFonts = null,
    allowLocalPrompt = false,
    subsetFont = null,
    optimizeSvg = svgoPass,
    signal,
    onLog = () => {},
    analysis = null,
  } = deps;

  signal?.throwIfAborted();

  let out = svgText;
  const lines = [];
  let strippedBytes = 0;
  let noFontFound = false;
  let anyMissing = false;
  let anyLocalFont = false;
  let anyNetworkError = false;
  let embeddedCount = 0;
  let alreadyEmbeddedCount = 0;

  const faceResults = [];
  const missingFaces = [];
  const newlyResolvedLocal = new Map();
  let localStatus = null;
  let ttcRejected = false;
  const subsetInfo = new Map();

  function note(level, lineText, consoleText = lineText) {
    lines.push(lineText);
    onLog(level, consoleText);
  }

  if (opts.strip && (analysis ? analysis.hasDeprecatedFonts : /<font(?=[\s/>])/i.test(out))) {
    const beforeBytes = utf8ByteLength(out);
    const stripped = stripDeprecatedSvgFonts(out);
    if (stripped !== out) {
      out = stripped;
      strippedBytes = Math.max(0, beforeBytes - utf8ByteLength(out));
      lines.push(`Stripped deprecated <font> blocks (-${strippedBytes.toLocaleString()} bytes).`);
    }
  }

  if (opts.embed) {
    const svgAnalysis = analysis ?? analyzeSvg(out);
    const requestedFaces = svgAnalysis.faceSpecs;
    const alreadyEmbedded = svgAnalysis.embeddedFaces;

    if (!requestedFaces.length && !alreadyEmbedded.size) {
      noFontFound = true;
    } else {
      const cdnCandidates = [];
      const resolvedEntries = [];

      for (const face of requestedFaces) {
        const key = faceKey(face);
        if (alreadyEmbedded.has(key)) {
          alreadyEmbeddedCount++;
          faceResults.push({ face, status: 'already-embedded' });
          lines.push(`  ✓ ${faceLabel(face)} — already embedded`);
          continue;
        }
        const existingUserFont = userFonts.get(key);
        if (existingUserFont) {
          resolvedEntries.push({
            face,
            status: existingUserFont.source === 'local' ? 'local' : 'upload',
            font: existingUserFont,
          });
          continue;
        }
        cdnCandidates.push(face);
      }

      if (cdnCandidates.length) {
        const uniqueFamilies = new Set(cdnCandidates.map((f) => f.family));
        lines.push(
          `Resolving ${cdnCandidates.length} face${cdnCandidates.length === 1 ? '' : 's'} (${uniqueFamilies.size} famil${uniqueFamilies.size === 1 ? 'y' : 'ies'}) via Fontsource…`,
        );

        const cdnResults = await awaitWithSignal(
          Promise.all(
            cdnCandidates.map((face) => {
              const key = faceKey(face);
              if (!fontCache.has(key)) {
                // Do not bind the caller's AbortSignal to shared fontCache work so an
                // aborted run cannot reject/poison another run sharing the same entry.
                const p = Promise.resolve()
                  .then(() => resolveCdnFace(face))
                  .then((res) => {
                    // Only cache stable CDN hits or true 404 misses; evict transient errors / aborts.
                    if (!res || res.status === 'error' || res.status === 'aborted') {
                      fontCache.delete(key);
                    }
                    return res ?? { status: 'not_found' };
                  })
                  .catch((err) => {
                    fontCache.delete(key);
                    return { status: 'error', error: toError(err) };
                  });
                fontCache.set(key, p);
              }
              return fontCache.get(key);
            }),
          ),
          signal,
        );
        signal?.throwIfAborted();

        const unresolved = [];
        for (let i = 0; i < cdnCandidates.length; i++) {
          const face = cdnCandidates[i];
          const res = cdnResults[i];
          if (res?.status === 'ok' && res.font) {
            resolvedEntries.push({ face, status: 'fontsource', font: res.font });
          } else {
            const isNetErr = res?.status === 'error';
            if (isNetErr) anyNetworkError = true;
            unresolved.push({ face, cdnStatus: isNetErr ? 'error' : 'not_found', error: res?.error });
            const label = faceLabel(face);
            onLog(
              'warn',
              isNetErr
                ? `⚠ Fontsource: ${label} — network/CDN error (${res?.error?.message ?? 'failed'})`
                : `✗ Fontsource: ${label} — not on CDN (commercial/proprietary?)`,
            );
          }
        }

        if (unresolved.length) {
          let localRes = { resolved: new Map(), status: null, ttcRejected: false };
          if (typeof resolveLocalFonts === 'function') {
            localRes = await awaitWithSignal(
              resolveLocalFonts(
                unresolved.map((u) => u.face),
                { allowPrompt: allowLocalPrompt },
              ),
              signal,
            );
            localStatus = localRes.status ?? null;
            ttcRejected = Boolean(localRes.ttcRejected);
          }
          signal?.throwIfAborted();

          for (const item of unresolved) {
            const key = faceKey(item.face);
            const localFont = localRes.resolved?.get(key);
            if (localFont) {
              newlyResolvedLocal.set(key, localFont);
              resolvedEntries.push({ face: item.face, status: 'local', font: localFont });
            } else {
              anyMissing = true;
              const status = item.cdnStatus === 'error' ? 'network-error' : 'missing';
              missingFaces.push({ ...item.face, reason: status, error: item.error });
              faceResults.push({ face: item.face, status, error: item.error });
              const label = faceLabel(item.face);
              if (status === 'network-error') {
                note(
                  'err',
                  `  ⚠ ${label} — CDN unreachable (${item.error?.message ?? 'network error'})`,
                  `⚠ Network error: ${label} — ${item.error?.message ?? 'failed'}`,
                );
              } else {
                note(
                  'err',
                  `  ✗ ${label} — not found`,
                  `✗ Missing: ${label} — upload a font file to embed it`,
                );
              }
            }
          }
        }
      }

      for (const entry of resolvedEntries) {
        const { face, status, font } = entry;
        faceResults.push(entry);

        if (status === 'fontsource') {
          const parsedName = parseFamily(face.family);
          const weightAssumed =
            !font.weightExplicit &&
            !face.weightExplicit &&
            !font.italic &&
            parsedName.base === face.family;
          const weightNote = weightAssumed
            ? ' · weight 400 assumed (add "-Bold" if you meant Bold)'
            : '';
          const label = faceLabel(face, font, parsedName);
          note(
            'ok',
            `  ✓ ${label} (${font.bytes.toLocaleString()} bytes raw)${weightNote}`,
            `✓ Fontsource: ${label} (${(font.bytes / 1024).toFixed(1)} KB)${weightAssumed ? ' [weight assumed 400]' : ''}`,
          );
        } else if (status === 'local') {
          anyLocalFont = true;
          const kb = Math.round(font.bytes / 1024);
          const subNote = font.substituted ? ` · matched ${font.matchedStyle}` : '';
          const label = faceLabel(face, font);
          note(
            'local',
            `  ✓ ${label} — system (${font.cssFormat}, ${kb} KB${subNote})`,
            `✓ Local font: ${label} (${font.cssFormat}, ${kb} KB, source: ${font.localFullName ?? 'system'})`,
          );
        } else if (status === 'upload') {
          const label = faceLabel(face, font);
          note(
            'ok',
            `  ✓ ${label} — ${font.fileName}`,
            `✓ Uploaded: ${label} — ${font.fileName}`,
          );
        }
      }

      let finalFonts = resolvedEntries.map((e) => e.font);
      const codepoints = svgAnalysis.codepoints;
      const usedCodepointCount = codepoints?.size ?? 0;

      if (opts.subset && resolvedEntries.length > 0 && usedCodepointCount > 0) {
        let subsetter = subsetFont;
        if (
          !subsetter &&
          resolvedEntries.some((e) => !e.font.cssFormat || e.font.cssFormat === 'truetype')
        ) {
          ({ subsetFontIfPossible: subsetter } = await awaitWithSignal(
            import('./subsetFont.js'),
            signal,
          ));
        }
        if (subsetter) {
          finalFonts = await awaitWithSignal(
            Promise.all(resolvedEntries.map((e) => subsetter(e.font, codepoints))),
            signal,
          );
        }
      }
      signal?.throwIfAborted();

      let totalOriginalBytes = 0;
      let totalSubsetBytes = 0;
      let totalBase64Bytes = 0;
      let anyDroppedLayout = false;
      for (let i = 0; i < resolvedEntries.length; i++) {
        const entry = resolvedEntries[i];
        const orig = entry.font;
        const sub = finalFonts[i];
        totalOriginalBytes += orig.bytes;
        totalSubsetBytes += sub.bytes;
        totalBase64Bytes += sub.base64.length;
        if (sub.originalBytes != null) {
          const droppedLayoutTables = Boolean(sub.droppedLayoutTables);
          if (droppedLayoutTables) anyDroppedLayout = true;
          subsetInfo.set(faceKey(entry.face), {
            subsetBytes: sub.bytes,
            originalBytes: sub.originalBytes,
            droppedLayoutTables,
          });
        }
      }

      if (totalSubsetBytes < totalOriginalBytes) {
        const fromKb = Math.round(totalOriginalBytes / 1024);
        const toKb = Math.round(totalSubsetBytes / 1024);
        const cpNote = usedCodepointCount ? ` (${usedCodepointCount} unique codepoints)` : '';
        note(
          'info',
          `  ✂ Subset: ${fromKb} KB → ${toKb} KB${cpNote}`,
          `✂ Subset: ${fromKb} KB → ${toKb} KB${cpNote}`,
        );
      }

      if (anyDroppedLayout) {
        note(
          'info',
          '  ℹ Kerning/OpenType layout tables were omitted when subsetting (uncheck "Subset glyphs" to preserve).',
          'ℹ Kerning/OpenType layout tables omitted when subsetting (uncheck "Subset glyphs" to preserve).',
        );
      }

      if (finalFonts.length > 0) {
        const finalKb = Math.round(totalSubsetBytes / 1024);
        const b64Kb = Math.round(totalBase64Bytes / 1024);
        note(
          'info',
          `  📦 Embedded: ${finalKb} KB font · ~${b64Kb} KB base64 payload in SVG`,
          `📦 Embedded: ${finalKb} KB font · ~${b64Kb} KB base64 payload`,
        );
      }

      out = embedFontFaces(out, finalFonts);
      embeddedCount = finalFonts.length;
    }
  }

  const preSvgoSvg = out;
  const preSvgoLines = [...lines];
  const preSvgoBytes = utf8ByteLength(out);
  let outputBytes = preSvgoBytes;

  if (opts.svgo) {
    try {
      out = await awaitWithSignal(optimizeSvg(out), signal);
      signal?.throwIfAborted();
      outputBytes = utf8ByteLength(out);
      lines.push(`SVGO: ${preSvgoBytes.toLocaleString()} → ${outputBytes.toLocaleString()} bytes.`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      lines.push(`SVGO failed: ${toError(err).message}`);
    }
  }

  return {
    svg: out,
    preSvgoSvg,
    preSvgoLines,
    preSvgoBytes,
    outputBytes,
    strippedBytes,
    faces: faceResults,
    missingFaces,
    newlyResolvedLocal,
    localStatus,
    ttcRejected,
    subsetInfo,
    embeddedCount,
    alreadyEmbeddedCount,
    anyMissing,
    anyLocalFont,
    anyNetworkError,
    noFontFound,
    lines,
  };
}
