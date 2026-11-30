import { bytesToBase64 } from './base64.js';
import { toError, WEIGHT_MAP } from './fontUtils.js';

const COMBINED_WEIGHT_ITALIC_RE = /^([a-z]+?)(italic|oblique)$/i;
const POSTSCRIPT_SUFFIX_RE = /PSMT$|MT$|PS$/;
const VALID_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Parse a family/PostScript font name into base family, numeric weight, italic flag,
 * and whether weight was explicitly encoded in the name.
 *
 * Strips uppercase PostScript suffixes (PSMT, MT, PS) before weight/italic matching.
 *
 * @param {string} name
 * @returns {{base: string, weight: number, italic: boolean, weightExplicit: boolean}}
 */
export function parseFamily(name) {
  let weight = 400;
  let weightExplicit = false;
  let base = name;
  let italic = false;

  const rawTokens = name.split(/[-_ ]+/).filter(Boolean);
  const tokens = [...rawTokens];

  if (tokens.length > 1) {
    // Strip PostScript suffixes (always uppercase: PSMT, MT, PS) once per inspected token
    // so "BoldMT" is recognised as "Bold", "BoldPS" as "Bold", etc.
    let lastLower = tokens[tokens.length - 1].replace(POSTSCRIPT_SUFFIX_RE, '').toLowerCase();
    if (lastLower === 'italic' || lastLower === 'oblique') {
      italic = true;
      tokens.pop();
      lastLower = null;
    } else {
      const combined = lastLower.match(COMBINED_WEIGHT_ITALIC_RE);
      if (combined && WEIGHT_MAP[combined[1]] !== undefined) {
        weight = WEIGHT_MAP[combined[1]];
        weightExplicit = true;
        italic = true;
        tokens.pop();
        lastLower = null;
      }
    }

    if (tokens.length > 1 && !weightExplicit) {
      if (lastLower === null) {
        lastLower = tokens[tokens.length - 1].replace(POSTSCRIPT_SUFFIX_RE, '').toLowerCase();
      }
      if (WEIGHT_MAP[lastLower] !== undefined) {
        weight = WEIGHT_MAP[lastLower];
        weightExplicit = true;
        tokens.pop();
      }
    }
  }

  if (tokens.length !== rawTokens.length) {
    base = tokens.join(' ');
  }

  return { base, weight, italic, weightExplicit };
}

/**
 * Normalise a PostScript-style font name to a human-readable family name.
 * "CourierNewPSMT" -> "Courier New"
 * "HelveticaNeue"  -> "Helvetica Neue"
 * "TimesNewRoman"  -> "Times New Roman"
 *
 * @param {string} name
 * @returns {string}
 */
export function normalizePostScriptName(name) {
  const stripped = name.replace(POSTSCRIPT_SUFFIX_RE, '');
  return stripped.replace(/([A-Z][a-z]+)/g, ' $1').trim().replace(/\s+/g, ' ');
}

function fontsourceSlug(base) {
  const slug = base
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return VALID_SLUG_RE.test(slug) ? slug : null;
}

function buildTimeoutSignal(callerSignal, timeoutMs) {
  if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
    return callerSignal;
  }
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSig;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSig]);
  }
  // Without AbortSignal.any, drop the per-request timeout so caller cancellation
  // stays wired without leaking manual 'abort' listeners across retries.
  return callerSignal;
}

function classifyFetchError(err, signal) {
  if (err?.name === 'AbortError' && signal?.aborted) {
    return { status: 'aborted' };
  }
  return { status: 'error', error: toError(err) };
}

/**
 * Fetch a WOFF2 URL and validate WOFF2 magic bytes (`0x77 0x4F 0x46 0x32`).
 * Distinguishes clean 404/invalid payloads from transient network/server errors
 * and caller-initiated aborts.
 *
 * @param {string} url
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [opts]
 * @returns {Promise<{status: 'ok', bytes: Uint8Array} | {status: 'not_found'} | {status: 'aborted'} | {status: 'error', error: Error}>}
 */
async function tryFetchWoff2(url, { signal, timeoutMs = 8000 } = {}) {
  if (signal?.aborted) {
    return { status: 'aborted' };
  }

  let res;
  try {
    const reqSignal = buildTimeoutSignal(signal, timeoutMs);
    res = await fetch(url, reqSignal ? { signal: reqSignal } : undefined);
  } catch (err) {
    return classifyFetchError(err, signal);
  }

  if (!res.ok) {
    if (res.status === 404 || res.status === 400 || res.status === 410) {
      return { status: 'not_found' };
    }
    return { status: 'error', error: new Error(`HTTP ${res.status}`) };
  }

  let buf;
  try {
    buf = new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    return classifyFetchError(err, signal);
  }

  // Sanity check: woff2 files start with 0x77 0x4F 0x46 0x32 ("wOF2")
  if (buf.length < 4 || buf[0] !== 0x77 || buf[1] !== 0x4f || buf[2] !== 0x46 || buf[3] !== 0x32) {
    return { status: 'not_found' };
  }
  return { status: 'ok', bytes: buf };
}

/**
 * Resolve a font face (or family name string) from Fontsource via jsDelivr.
 * Returns structured status so callers can distinguish CDN misses from transient
 * network errors / caller aborts and avoid caching non-final outcomes.
 *
 * @param {string | {family: string, weight?: number, style?: string, weightExplicit?: boolean}} faceOrName
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [opts]
 * @returns {Promise<{status: 'ok', font: object} | {status: 'not_found'} | {status: 'aborted'} | {status: 'error', error: Error}>}
 */
export async function resolveFontsourceFace(faceOrName, opts = {}) {
  if (opts.signal?.aborted) {
    return { status: 'aborted' };
  }

  const face =
    typeof faceOrName === 'string'
      ? { family: faceOrName, weight: 400, style: 'normal', weightExplicit: false }
      : faceOrName;

  const parsed = parseFamily(face.family);
  const weight = parsed.weightExplicit ? parsed.weight : (face.weight ?? 400);
  const resolvedStyle = parsed.italic
    ? 'italic'
    : face.style === 'italic' || face.style === 'oblique'
      ? 'italic'
      : 'normal';
  const weightExplicit = parsed.weightExplicit || face.weightExplicit === true;

  const slugs = [];
  const primarySlug = fontsourceSlug(parsed.base);
  if (primarySlug) slugs.push(primarySlug);
  const psSlug = fontsourceSlug(normalizePostScriptName(parsed.base));
  if (psSlug && !slugs.includes(psSlug)) slugs.push(psSlug);

  if (!slugs.length) return { status: 'not_found' };

  const candidates = [];
  for (const slug of slugs) {
    candidates.push(
      `https://cdn.jsdelivr.net/npm/@fontsource/${slug}/files/${slug}-latin-${weight}-${resolvedStyle}.woff2`,
      `https://cdn.jsdelivr.net/npm/@fontsource/${slug}/files/${slug}-latin-ext-${weight}-${resolvedStyle}.woff2`,
    );
  }

  let lastError = null;
  for (const url of candidates) {
    if (opts.signal?.aborted) {
      return { status: 'aborted' };
    }
    const result = await tryFetchWoff2(url, opts);
    if (result.status === 'aborted') {
      return result;
    }
    if (result.status === 'ok') {
      return {
        status: 'ok',
        font: {
          family: face.family, // preserve original name so existing CSS still matches
          weight,
          style: resolvedStyle,
          italic: resolvedStyle !== 'normal',
          weightExplicit,
          mimeType: 'font/woff2',
          cssFormat: 'woff2',
          base64: bytesToBase64(result.bytes),
          bytes: result.bytes.length,
          source: 'fontsource',
          sourceUrl: url,
        },
      };
    }
    if (result.status === 'error') {
      lastError = result.error;
    }
  }

  if (lastError) {
    return { status: 'error', error: lastError };
  }
  return { status: 'not_found' };
}

/**
 * Convenience wrapper matching the historical signature (`fetchFontAsBase64(name)`).
 *
 * @param {string | {family: string, weight?: number, style?: string, weightExplicit?: boolean}} fullName
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [opts]
 * @returns {Promise<object | null>}
 */
export async function fetchFontAsBase64(fullName, opts = {}) {
  const res = await resolveFontsourceFace(fullName, opts);
  return res.status === 'ok' ? res.font : null;
}
