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

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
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

function isAlreadyEmbedded(alreadyEmbedded, face) {
  if (alreadyEmbedded.has(faceKey(face))) return true;
  if (face.weightExplicit) return false;
  const parsed = parseFamily(face.family);
  if (!parsed.weightExplicit && !parsed.italic) return false;
  // Backward compatibility for legacy exports that wrote inferred weight/italic on PostScript aliases.
  return alreadyEmbedded.has(
    faceKey({
      family: face.family,
      weight: parsed.weightExplicit ? parsed.weight : face.weight,
      style: parsed.italic ? 'italic' : face.style,
    }),
  );
}

function getCachedCdnPromise(fontCache, face, resolveCdnFace) {
  const key = faceKey(face);
  if (!fontCache.has(key)) {
    // Do not bind caller AbortSignal to shared fontCache work so an aborted run
    // cannot reject or poison another run sharing the same entry.
    const p = Promise.resolve()
      .then(() => resolveCdnFace(face))
      .then((res) => {
        if (!res || res.status === 'error' || res.status === 'aborted') fontCache.delete(key);
        return res ?? { status: 'not_found' };
      })
      .catch((err) => {
        fontCache.delete(key);
        return { status: 'error', error: toError(err) };
      });
    fontCache.set(key, p);
  }
  return fontCache.get(key);
}

function logResolvedEntry({ face, status, font }, note) {
  if (status === 'fontsource') {
    const parsed = parseFamily(face.family);
    const assumed = !font.weightExplicit && !face.weightExplicit && !font.italic && parsed.base === face.family;
    const label = faceLabel(face, font, parsed);
    note(
      'ok',
      `  ✓ ${label} (${font.bytes.toLocaleString()} bytes raw)${assumed ? ' · weight 400 assumed (add "-Bold" if you meant Bold)' : ''}`,
      `✓ Fontsource: ${label} (${(font.bytes / 1024).toFixed(1)} KB)${assumed ? ' [weight assumed 400]' : ''}`,
    );
  } else if (status === 'local') {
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
    note('ok', `  ✓ ${label} — ${font.fileName}`, `✓ Uploaded: ${label} — ${font.fileName}`);
  }
}

async function applySubsetting(resolvedEntries, codepoints, subsetFont, signal) {
  let subsetter = subsetFont;
  if (!subsetter && resolvedEntries.some((e) => !e.font.cssFormat || e.font.cssFormat === 'truetype')) {
    ({ subsetFontIfPossible: subsetter } = await awaitWithSignal(import('./subsetFont.js'), signal));
  }
  if (!subsetter) return resolvedEntries.map((e) => e.font);
  return awaitWithSignal(Promise.all(resolvedEntries.map((e) => subsetter(e.font, codepoints))), signal);
}

function summarizeEmbeddedFonts(resolvedEntries, finalFonts, subsetInfo, usedCodepoints, note) {
  let origBytes = 0;
  let subBytes = 0;
  let b64Bytes = 0;
  let anyDroppedLayout = false;

  for (let i = 0; i < resolvedEntries.length; i++) {
    const orig = resolvedEntries[i].font;
    const sub = finalFonts[i];
    origBytes += orig.bytes;
    subBytes += sub.bytes;
    b64Bytes += sub.base64.length;
    if (sub.originalBytes != null) {
      const droppedLayoutTables = Boolean(sub.droppedLayoutTables);
      if (droppedLayoutTables) anyDroppedLayout = true;
      subsetInfo.set(faceKey(resolvedEntries[i].face), {
        subsetBytes: sub.bytes,
        originalBytes: sub.originalBytes,
        droppedLayoutTables,
      });
    }
  }

  if (subBytes < origBytes) {
    const cpNote = usedCodepoints ? ` (${usedCodepoints} unique codepoints)` : '';
    note('info', `  ✂ Subset: ${Math.round(origBytes / 1024)} KB → ${Math.round(subBytes / 1024)} KB${cpNote}`);
  }
  if (anyDroppedLayout) {
    note(
      'info',
      '  ℹ Kerning/OpenType layout tables were omitted when subsetting (uncheck "Subset glyphs" to preserve).',
      'ℹ Kerning/OpenType layout tables omitted when subsetting (uncheck "Subset glyphs" to preserve).',
    );
  }
  if (finalFonts.length > 0) {
    note(
      'info',
      `  📦 Embedded: ${Math.round(subBytes / 1024)} KB font · ~${Math.round(b64Bytes / 1024)} KB base64 payload in SVG`,
      `📦 Embedded: ${Math.round(subBytes / 1024)} KB font · ~${Math.round(b64Bytes / 1024)} KB base64 payload`,
    );
  }
}

/** Apply optional SVGO optimization to a pre-SVGO pipeline result. */
export async function finalizeSvgo(
  baseResult,
  { svgo = true, optimizeSvg = svgoPass, signal = null } = {},
) {
  if (!svgo) return { ...baseResult, svgoOk: false };
  throwIfAborted(signal);
  const baseBytes = baseResult.outputBytes ?? utf8ByteLength(baseResult.svg);
  const baseLines = baseResult.lines ?? [];
  try {
    const optSvg = await awaitWithSignal(optimizeSvg(baseResult.svg), signal);
    throwIfAborted(signal);
    const outputBytes = utf8ByteLength(optSvg);
    return {
      ...baseResult,
      svg: optSvg,
      outputBytes,
      svgoOk: true,
      lines: [...baseLines, `SVGO: ${baseBytes.toLocaleString()} → ${outputBytes.toLocaleString()} bytes.`],
    };
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      throw err?.name === 'AbortError' ? err : abortError(signal);
    }
    return {
      ...baseResult,
      svgoOk: false,
      lines: [...baseLines, `SVGO failed: ${toError(err).message}`],
    };
  }
}

/** Run the SVG font-embedding pipeline cleanly outside DOM state. */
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
    inputBytes = null,
  } = deps;

  throwIfAborted(signal);

  let out = svgText;
  let knownBytes = inputBytes;
  const lines = [];
  let strippedBytes = 0;
  let noFontFound = false;
  let anyMissing = false;
  let anyLocalFont = false;
  let anyNetworkError = false;
  let embeddedCount = 0;
  let alreadyEmbeddedCount = 0;
  let localStatus = null;
  let ttcRejected = false;
  const faceResults = [];
  const missingFaces = [];
  const newlyResolvedLocal = new Map();
  const subsetInfo = new Map();

  const note = (level, lineText, consoleText = lineText) => {
    lines.push(lineText);
    onLog(level, consoleText);
  };

  if (opts.strip && (analysis ? analysis.hasDeprecatedFonts : /<font(?=[\s/>])/i.test(out))) {
    const beforeBytes = knownBytes ?? utf8ByteLength(out);
    const stripped = stripDeprecatedSvgFonts(out);
    if (stripped !== out) {
      out = stripped;
      knownBytes = utf8ByteLength(out);
      strippedBytes = Math.max(0, beforeBytes - knownBytes);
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
        if (isAlreadyEmbedded(alreadyEmbedded, face)) {
          alreadyEmbeddedCount++;
          faceResults.push({ face, status: 'already-embedded' });
          lines.push(`  ✓ ${faceLabel(face)} — already embedded`);
          continue;
        }
        const existingUserFont = userFonts.get(faceKey(face));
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
          Promise.all(cdnCandidates.map((face) => getCachedCdnPromise(fontCache, face, resolveCdnFace))),
          signal,
        );
        throwIfAborted(signal);
        if (cdnResults.some((res) => res?.status === 'aborted')) throw abortError(signal);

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
              resolveLocalFonts(unresolved.map((u) => u.face), { allowPrompt: allowLocalPrompt }),
              signal,
            );
            localStatus = localRes.status ?? null;
            ttcRejected = Boolean(localRes.ttcRejected);
          }
          throwIfAborted(signal);
          if (localRes?.status === 'aborted') throw abortError(signal);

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
              note(
                'err',
                status === 'network-error'
                  ? `  ⚠ ${label} — CDN unreachable (${item.error?.message ?? 'network error'})`
                  : `  ✗ ${label} — not found`,
                status === 'network-error'
                  ? `⚠ Network error: ${label} — ${item.error?.message ?? 'failed'}`
                  : `✗ Missing: ${label} — upload a font file to embed it`,
              );
            }
          }
        }
      }

      for (const entry of resolvedEntries) {
        faceResults.push(entry);
        if (entry.status === 'local') anyLocalFont = true;
        logResolvedEntry(entry, note);
      }

      const codepoints = svgAnalysis.codepoints;
      const usedCodepointCount = codepoints?.size ?? 0;
      const finalFonts =
        opts.subset && resolvedEntries.length > 0 && usedCodepointCount > 0
          ? await applySubsetting(resolvedEntries, codepoints, subsetFont, signal)
          : resolvedEntries.map((e) => e.font);
      throwIfAborted(signal);

      summarizeEmbeddedFonts(resolvedEntries, finalFonts, subsetInfo, usedCodepointCount, note);

      const embeddableFonts = finalFonts.map((font, i) => ({
        ...font,
        cssWeight: resolvedEntries[i].face.weight,
        cssStyle: resolvedEntries[i].face.style,
      }));
      const nextOut = embedFontFaces(out, embeddableFonts);
      if (nextOut !== out) {
        out = nextOut;
        knownBytes = null;
      }
      embeddedCount = finalFonts.length;
    }
  }

  const preSvgoBytes = knownBytes ?? utf8ByteLength(out);
  const baseResult = {
    svg: out,
    preSvgoSvg: out,
    preSvgoLines: [...lines],
    preSvgoBytes,
    outputBytes: preSvgoBytes,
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

  return finalizeSvgo(baseResult, { svgo: opts.svgo, optimizeSvg, signal });
}
