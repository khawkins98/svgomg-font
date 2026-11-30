import { bytesToBase64 } from './base64.js';

/**
 * Canonical CSS / PostScript weight keyword map.
 */
export const WEIGHT_MAP = {
  thin: 100,
  extralight: 200,
  ultralight: 200,
  light: 300,
  regular: 400,
  normal: 400,
  book: 400,
  medium: 500,
  semibold: 600,
  demibold: 600,
  bold: 700,
  extrabold: 800,
  ultrabold: 800,
  black: 900,
  heavy: 900,
};

/**
 * Supported binary font file magic headers.
 */
const FONT_SIGS = {
  woff2:    { magic: [0x77, 0x4f, 0x46, 0x32], mime: 'font/woff2',    css: 'woff2' },
  woff:     { magic: [0x77, 0x4f, 0x46, 0x46], mime: 'font/woff',     css: 'woff' },
  otf:      { magic: [0x4f, 0x54, 0x54, 0x4f], mime: 'font/opentype', css: 'opentype' },
  ttf:      { magic: [0x00, 0x01, 0x00, 0x00], mime: 'font/truetype', css: 'truetype' },
  ttf_true: { magic: [0x74, 0x72, 0x75, 0x65], mime: 'font/truetype', css: 'truetype' },
};

/**
 * TrueType Collection ("ttcf") magic header bytes.
 */
const TTC_MAGIC = [0x74, 0x74, 0x63, 0x66];

/**
 * Strip a trailing `!important` directive and surrounding whitespace from a CSS value.
 *
 * @param {string|number|null|undefined} raw
 * @returns {string}
 */
export function stripCssImportant(raw) {
  return String(raw ?? '').replace(/\s*!important\s*$/i, '').trim();
}

/**
 * Coerce any thrown or rejected value into an `Error` instance.
 *
 * @param {unknown} err
 * @returns {Error}
 */
export const toError = (err) => (err instanceof Error ? err : new Error(String(err)));

/**
 * Format a human-readable font face label (e.g. `"Inter 700 italic"` or `"Inter Bold"`).
 *
 * @param {{family: string, weight?: number, style?: string}} face
 * @param {{weight?: number, style?: string, friendlyWeight?: boolean, verbatimFamily?: boolean}} [opts]
 * @returns {string}
 */
export function formatFaceLabel(
  face,
  {
    weight = face.weight,
    style = face.style,
    friendlyWeight = false,
    verbatimFamily = false,
  } = {},
) {
  if (verbatimFamily) return face.family;
  const weightText = friendlyWeight
    ? weight === 400
      ? 'Regular'
      : weight === 700
        ? 'Bold'
        : String(weight)
    : String(weight);
  const stylePart = style && style !== 'normal' ? ` ${style}` : '';
  return `${face.family} ${weightText}${stylePart}`;
}

/**
 * Normalize a CSS or attribute font-weight value into a numeric weight (1..1000).
 *
 * @param {string|number|null|undefined} raw
 * @returns {number}
 */
export function normalizeWeight(raw) {
  if (raw == null) return 400;
  const cleaned = stripCssImportant(raw).toLowerCase();
  if (/^\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    if (n >= 1 && n <= 1000) return n;
    return 400;
  }
  const token = cleaned.replace(/[-_\s]+/g, '');
  return WEIGHT_MAP[token] ?? 400;
}

/**
 * Normalize a CSS or attribute font-style value.
 *
 * @param {string|null|undefined} raw
 * @returns {'normal'|'italic'|'oblique'}
 */
export function normalizeStyle(raw) {
  const v = stripCssImportant(raw).toLowerCase();
  return v === 'italic' || v === 'oblique' ? v : 'normal';
}

/**
 * Canonical cache/map key for a font face tuple.
 *
 * @param {{family: string, weight: number, style?: string, italic?: boolean}} face
 * @returns {string}
 */
export function faceKey(face) {
  const style = face.style ?? (face.italic ? 'italic' : 'normal');
  return `${face.family}|${face.weight}|${style}`;
}

/**
 * Check if a font buffer has a TrueType Collection ("ttcf") header.
 *
 * @param {Uint8Array} buf
 * @returns {boolean}
 */
function isTtcCollection(buf) {
  return buf.length >= 4 && TTC_MAGIC.every((b, i) => buf[i] === b);
}

/**
 * Detect a supported font container format from its magic bytes.
 *
 * @param {Uint8Array} buf
 * @returns {{mimeType: string, cssFormat: string} | null}
 */
function detectFontFormat(buf) {
  if (buf.length < 4) return null;
  for (const sig of Object.values(FONT_SIGS)) {
    if (sig.magic.every((b, i) => buf[i] === b)) {
      return { mimeType: sig.mime, cssFormat: sig.css };
    }
  }
  return null;
}

/**
 * Validate a font byte buffer and convert it into a standardized FontAsset object.
 *
 * @param {Uint8Array} buf
 * @param {{family: string, weight: number, style?: string, italic?: boolean}} face
 * @param {string} fileName
 * @param {'upload'|'local'} [source='upload']
 * @returns {object}
 */
export function bufferToFontObject(buf, face, fileName, source = 'upload') {
  if (buf.length < 4) {
    throw new Error('Font data is too small to be a valid font.');
  }
  if (isTtcCollection(buf)) {
    throw new Error(
      'TrueType Collections (.ttc) cannot be embedded directly — convert or extract a single .woff2/.ttf face first.',
    );
  }
  const detected = detectFontFormat(buf);
  if (!detected) {
    throw new Error('Unrecognised font format (expected woff2/woff/ttf/otf).');
  }

  const style = normalizeStyle(face.style ?? (face.italic ? 'italic' : 'normal'));
  return {
    family: face.family,
    weight: face.weight,
    style,
    italic: style !== 'normal',
    mimeType: detected.mimeType,
    cssFormat: detected.cssFormat,
    base64: bytesToBase64(buf),
    bytes: buf.length,
    fileName,
    source,
  };
}
