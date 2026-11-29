import { utf8ByteLength } from './base64.js';
import { embedFontFaces } from './embedFonts.js';
import { parseFamily, resolveFontsourceFace } from './fetchFont.js';
import { faceKey } from './fontUtils.js';
import { svgoPass } from './optimize.js';
import {
  extractEmbeddedFontFaces,
  extractFontFaceSpecs,
  hasDeprecatedSvgFonts,
  stripDeprecatedSvgFonts,
} from './parseSvg.js';
import { extractUsedCodepoints, subsetFontIfPossible } from './subsetFont.js';

function formatFaceLabel(face, font = null) {
  const parsed = parseFamily(face.family);
  if (parsed.weightExplicit || parsed.italic) {
    return face.family;
  }
  const weight = font?.weight ?? face.weight;
  const style = font?.style ?? face.style;
  const stylePart = style && style !== 'normal' ? ` ${style}` : '';
  return `${face.family} ${weight}${stylePart}`;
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
 *   subsetFont?: (font: object, codepoints: Set<number>) => Promise<object>,
 *   optimizeSvg?: (svg: string) => Promise<string>,
 *   signal?: AbortSignal,
 *   onLog?: (level: string, msg: string) => void,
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
    subsetFont = subsetFontIfPossible,
    optimizeSvg = svgoPass,
    signal,
    onLog = () => {},
  } = deps;

  let out = svgText;
  const lines = [];
  let strippedBytes = 0;
  let noFontFound = false;
  let anyMissing = false;
  let anyLocalFont = false;
  let anyNetworkError = false;
  let embeddedCount = 0;
  let alreadyEmbeddedCount = 0;
  let svgoError = null;

  const faceResults = [];
  const missingFaces = [];
  const newlyResolvedLocal = new Map();
  let localStatus = null;
  let ttcRejected = false;
  const subsetInfo = new Map();
  let totalOriginalBytes = 0;
  let totalSubsetBytes = 0;
  let totalBase64Bytes = 0;
  let usedCodepointCount = 0;

  if (opts.strip && hasDeprecatedSvgFonts(out)) {
    const beforeBytes = utf8ByteLength(out);
    const stripped = stripDeprecatedSvgFonts(out);
    if (stripped !== out) {
      out = stripped;
      strippedBytes = Math.max(0, beforeBytes - utf8ByteLength(out));
      lines.push(`Stripped deprecated <font> blocks (-${strippedBytes.toLocaleString()} bytes).`);
    }
  }

  if (opts.embed) {
    const requestedFaces = extractFontFaceSpecs(out);
    const alreadyEmbedded = extractEmbeddedFontFaces(out);

    if (!requestedFaces.length && !alreadyEmbedded.size) {
      noFontFound = true;
    } else {
      const cdnCandidates = [];
      const resolvedEntries = [];

      for (const face of requestedFaces) {
        const key = faceKey(face);
        if (alreadyEmbedded.has(key)) {
          alreadyEmbeddedCount++;
          const entry = { face, status: 'already-embedded' };
          faceResults.push(entry);
          lines.push(`  ✓ ${formatFaceLabel(face)} — already embedded`);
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

        const settled = await Promise.allSettled(
          cdnCandidates.map((face) => {
            const key = faceKey(face);
            if (!fontCache.has(key)) {
              const p = Promise.resolve()
                .then(() => resolveCdnFace(face, { signal }))
                .then((res) => {
                  // Only cache stable CDN hits or true 404 misses; evict transient network/server errors.
                  if (!res || res.status === 'error') {
                    fontCache.delete(key);
                  }
                  return res ?? { status: 'not_found' };
                })
                .catch((err) => {
                  fontCache.delete(key);
                  return {
                    status: 'error',
                    error: err instanceof Error ? err : new Error(String(err)),
                  };
                });
              fontCache.set(key, p);
            }
            return fontCache.get(key);
          }),
        );

        if (signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }

        const unresolved = [];
        for (let i = 0; i < cdnCandidates.length; i++) {
          const face = cdnCandidates[i];
          const outcome = settled[i];
          const res =
            outcome.status === 'fulfilled'
              ? outcome.value
              : {
                  status: 'error',
                  error:
                    outcome.reason instanceof Error
                      ? outcome.reason
                      : new Error(String(outcome.reason)),
                };

          if (res?.status === 'ok' && res.font) {
            resolvedEntries.push({ face, status: 'fontsource', font: res.font });
          } else {
            const isNetErr = res?.status === 'error';
            if (isNetErr) anyNetworkError = true;
            unresolved.push({ face, cdnStatus: isNetErr ? 'error' : 'not_found', error: res?.error });
            onLog(
              'warn',
              isNetErr
                ? `⚠ Fontsource: ${formatFaceLabel(face)} — network/CDN error (${res?.error?.message ?? 'failed'})`
                : `✗ Fontsource: ${formatFaceLabel(face)} — not on CDN (commercial/proprietary?)`,
            );
          }
        }

        if (unresolved.length) {
          let localRes = { resolved: new Map(), status: null, ttcRejected: false };
          if (typeof resolveLocalFonts === 'function') {
            localRes = await resolveLocalFonts(
              unresolved.map((u) => u.face),
              { allowPrompt: allowLocalPrompt },
            );
            localStatus = localRes.status ?? null;
            ttcRejected = Boolean(localRes.ttcRejected);
          }

          if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }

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
              if (status === 'network-error') {
                lines.push(
                  `  ⚠ ${formatFaceLabel(item.face)} — CDN unreachable (${item.error?.message ?? 'network error'})`,
                );
                onLog('err', `⚠ Network error: ${formatFaceLabel(item.face)} — ${item.error?.message ?? 'failed'}`);
              } else {
                lines.push(`  ✗ ${formatFaceLabel(item.face)} — not found`);
                onLog('err', `✗ Missing: ${formatFaceLabel(item.face)} — upload a font file to embed it`);
              }
            }
          }
        }
      }

      const fontsToEmbed = [];
      const embeddedEntries = [];
      for (const entry of resolvedEntries) {
        const { face, status, font } = entry;
        faceResults.push(entry);
        fontsToEmbed.push(font);
        embeddedEntries.push(entry);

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
          lines.push(`  ✓ ${formatFaceLabel(face, font)} (${font.bytes.toLocaleString()} bytes raw)${weightNote}`);
          onLog(
            'ok',
            `✓ Fontsource: ${formatFaceLabel(face, font)} (${(font.bytes / 1024).toFixed(1)} KB)${weightAssumed ? ' [weight assumed 400]' : ''}`,
          );
        } else if (status === 'local') {
          anyLocalFont = true;
          const kb = Math.round(font.bytes / 1024);
          const subNote = font.substituted ? ` · matched ${font.matchedStyle}` : '';
          lines.push(`  ✓ ${formatFaceLabel(face, font)} — system (${font.cssFormat}, ${kb} KB${subNote})`);
          onLog(
            'local',
            `✓ Local font: ${formatFaceLabel(face, font)} (${font.cssFormat}, ${kb} KB, source: ${font.localFullName ?? 'system'})`,
          );
        } else if (status === 'upload') {
          lines.push(`  ✓ ${formatFaceLabel(face, font)} — ${font.fileName}`);
          onLog('ok', `✓ Uploaded: ${formatFaceLabel(face, font)} — ${font.fileName}`);
        }
      }

      const usedCodepoints = opts.subset && fontsToEmbed.length > 0 ? extractUsedCodepoints(out) : null;
      usedCodepointCount = usedCodepoints?.size ?? 0;

      const finalFonts =
        opts.subset && usedCodepoints
          ? await Promise.all(fontsToEmbed.map((f) => subsetFont(f, usedCodepoints)))
          : fontsToEmbed;

      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      for (let i = 0; i < fontsToEmbed.length; i++) {
        const orig = fontsToEmbed[i];
        const sub = finalFonts[i];
        const entry = embeddedEntries[i];
        totalOriginalBytes += orig.bytes;
        totalSubsetBytes += sub.bytes;
        totalBase64Bytes += sub.base64.length;
        if (sub.originalBytes != null) {
          subsetInfo.set(faceKey(entry.face), {
            subsetBytes: sub.bytes,
            originalBytes: sub.originalBytes,
          });
        }
      }

      if (totalSubsetBytes < totalOriginalBytes) {
        const fromKb = Math.round(totalOriginalBytes / 1024);
        const toKb = Math.round(totalSubsetBytes / 1024);
        const cpNote = usedCodepointCount ? ` (${usedCodepointCount} unique codepoints)` : '';
        lines.push(`  ✂ Subset: ${fromKb} KB → ${toKb} KB${cpNote}`);
        onLog('info', `✂ Subset: ${fromKb} KB → ${toKb} KB${cpNote}`);
      }

      if (finalFonts.length > 0) {
        const finalKb = Math.round(totalSubsetBytes / 1024);
        const b64Kb = Math.round(totalBase64Bytes / 1024);
        lines.push(`  📦 Embedded: ${finalKb} KB font · ~${b64Kb} KB base64 payload in SVG`);
        onLog('info', `📦 Embedded: ${finalKb} KB font · ~${b64Kb} KB base64 payload`);
      }

      out = embedFontFaces(out, finalFonts);
      embeddedCount = finalFonts.length;
    }
  }

  if (opts.svgo) {
    try {
      const beforeBytes = utf8ByteLength(out);
      out = await optimizeSvg(out);
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      lines.push(`SVGO: ${beforeBytes.toLocaleString()} → ${utf8ByteLength(out).toLocaleString()} bytes.`);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      svgoError = err instanceof Error ? err.message : String(err);
      lines.push(`SVGO failed: ${svgoError}`);
    }
  }

  return {
    svg: out,
    strippedBytes,
    faces: faceResults,
    missingFaces,
    newlyResolvedLocal,
    localStatus,
    ttcRejected,
    subsetInfo,
    totalOriginalBytes,
    totalSubsetBytes,
    totalBase64Bytes,
    usedCodepointCount,
    embeddedCount,
    alreadyEmbeddedCount,
    anyMissing,
    anyLocalFont,
    anyNetworkError,
    noFontFound,
    svgoError,
    lines,
  };
}
