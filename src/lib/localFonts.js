import { parseFamily, normalizePostScriptName } from './fetchFont.js';
import { bufferToFontObject, faceKey, normalizeWeight } from './fontUtils.js';

/**
 * Parse a Local Font Access API `.style` descriptor (e.g. "Bold", "Semi-Bold Italic",
 * "Ultra Light") into numeric weight + CSS style.
 *
 * @param {string} styleStr
 * @returns {{weight: number, style: 'normal'|'italic'}}
 */
export function parseLocalFontStyle(styleStr) {
  const s = String(styleStr ?? '').toLowerCase();
  const isItalic = s.includes('italic') || s.includes('oblique');
  const compact = s.replace(/[-_\s]+/g, '');

  let weight = 400;
  if (compact.includes('extralight') || compact.includes('ultralight')) weight = 200;
  else if (compact.includes('thin')) weight = 100;
  else if (compact.includes('light')) weight = 300;
  else if (compact.includes('medium')) weight = 500;
  else if (compact.includes('semibold') || compact.includes('demibold')) weight = 600;
  else if (compact.includes('extrabold') || compact.includes('ultrabold')) weight = 800;
  else if (compact.includes('black') || compact.includes('heavy')) weight = 900;
  else if (compact.includes('bold')) weight = 700;
  else if (/^\d+$/.test(compact)) weight = normalizeWeight(compact);

  return { weight, style: isItalic ? 'italic' : 'normal' };
}

function pickBestVariant(candidates, effectiveWeight, effectiveStyle) {
  const exact = candidates.find((f) => {
    const p = parseLocalFontStyle(f.style);
    return p.weight === effectiveWeight && p.style === effectiveStyle;
  });
  if (exact) return { match: exact, substituted: false };

  const weightHit = candidates.find(
    (f) => parseLocalFontStyle(f.style).weight === effectiveWeight,
  );
  if (weightHit) return { match: weightHit, substituted: true };

  return { match: candidates[0], substituted: true };
}

/**
 * Match a requested SVG face against a Local Font Access list.
 * Enforces RULES.md: `.postscriptName` first, `.family` second.
 *
 * @param {{family: string, weight: number, style: string}} face
 * @param {Array<{postscriptName: string, family: string, style: string, fullName?: string}>} localFontList
 * @returns {{match: object, substituted: boolean, matchedBy: 'postscriptName'|'family', matchedStyle: string} | null}
 */
export function matchLocalFont(face, localFontList) {
  const parsed = parseFamily(face.family);
  const effectiveWeight = parsed.weightExplicit ? parsed.weight : face.weight;
  const effectiveStyle = parsed.italic
    ? 'italic'
    : face.style === 'oblique'
      ? 'italic'
      : face.style;

  // 1. Strict .postscriptName match first (RULES.md)
  const targetPs = face.family.toLowerCase();
  const psMatches = localFontList.filter(
    (f) => f.postscriptName && f.postscriptName.toLowerCase() === targetPs,
  );
  if (psMatches.length) {
    const picked = pickBestVariant(psMatches, effectiveWeight, effectiveStyle);
    return {
      match: picked.match,
      substituted: false,
      matchedBy: 'postscriptName',
      matchedStyle: picked.match.style,
    };
  }

  // 2. Fall back to .family matching (with PostScript normalization)
  const psNorm = normalizePostScriptName(parsed.base);
  const tryFamilies = new Set(
    [face.family, parsed.base, psNorm].filter(Boolean).map((s) => s.toLowerCase()),
  );
  const familyMatches = localFontList.filter(
    (f) => f.family && tryFamilies.has(f.family.toLowerCase()),
  );
  if (!familyMatches.length) return null;

  const picked = pickBestVariant(familyMatches, effectiveWeight, effectiveStyle);
  return {
    match: picked.match,
    substituted: picked.substituted,
    matchedBy: 'family',
    matchedStyle: picked.match.style,
  };
}

/**
 * Query browser Local Font Access API safely (respecting user-gesture rules when
 * `!allowPrompt`) and resolve matching font blobs without mutating caller globals.
 *
 * @param {Array<{family: string, weight: number, style: string}>} faces
 * @param {{
 *   allowPrompt?: boolean,
 *   queryLocalFonts?: () => Promise<Array<object>>,
 *   permissions?: { query?: (desc: {name: string}) => Promise<{state: string}> },
 * }} [opts]
 * @returns {Promise<{
 *   resolved: Map<string, object>,
 *   status: 'unavailable'|'prompt'|'denied'|'error'|'notfound'|'found',
 *   totalLocalFonts?: number,
 *   ttcRejected?: boolean,
 * }>}
 */
export async function queryAndMatchLocalFonts(
  faces,
  {
    allowPrompt = false,
    queryLocalFonts = typeof window !== 'undefined' && typeof window.queryLocalFonts === 'function'
      ? window.queryLocalFonts.bind(window)
      : null,
    permissions = typeof navigator !== 'undefined' ? navigator.permissions : null,
  } = {},
) {
  if (typeof queryLocalFonts !== 'function') {
    return { resolved: new Map(), status: 'unavailable' };
  }

  if (!allowPrompt && typeof permissions?.query === 'function') {
    const perm = await permissions.query({ name: 'local-fonts' }).catch(() => null);
    if (perm?.state === 'denied') {
      return { resolved: new Map(), status: 'denied' };
    }
    if (perm?.state !== 'granted') {
      return { resolved: new Map(), status: 'prompt' };
    }
  }

  let localFontList;
  try {
    localFontList = await queryLocalFonts();
  } catch (err) {
    if (err?.name === 'NotAllowedError') {
      return { resolved: new Map(), status: 'denied' };
    }
    if (err?.name === 'SecurityError') {
      return { resolved: new Map(), status: 'prompt' };
    }
    return { resolved: new Map(), status: 'error' };
  }

  const resolved = new Map();
  let ttcRejected = false;

  for (const face of faces) {
    const hit = matchLocalFont(face, localFontList);
    if (!hit) continue;
    try {
      const blob = await hit.match.blob();
      const buf = new Uint8Array(await blob.arrayBuffer());
      const fontObj = bufferToFontObject(buf, face, hit.match.fullName, 'local');
      fontObj.localFullName = hit.match.fullName;
      fontObj.substituted = hit.substituted;
      fontObj.matchedStyle = hit.matchedStyle;
      fontObj.matchedBy = hit.matchedBy;
      resolved.set(faceKey(face), fontObj);
    } catch (err) {
      if (/TrueType Collections/i.test(err?.message ?? '')) {
        ttcRejected = true;
      }
      // Skip un-embeddable face; manual upload remains available
    }
  }

  return {
    resolved,
    status: resolved.size > 0 ? 'found' : 'notfound',
    totalLocalFonts: localFontList.length,
    ttcRejected,
  };
}
