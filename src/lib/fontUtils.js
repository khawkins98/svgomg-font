import { bytesToBase64 } from './base64.js';

/** Canonical CSS / PostScript weight keyword map. */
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

const FONT_SIGS = [
  { magic: [0x77, 0x4f, 0x46, 0x32], mime: 'font/woff2', css: 'woff2' },
  { magic: [0x77, 0x4f, 0x46, 0x46], mime: 'font/woff', css: 'woff' },
  { magic: [0x4f, 0x54, 0x54, 0x4f], mime: 'font/opentype', css: 'opentype' },
  { magic: [0x00, 0x01, 0x00, 0x00], mime: 'font/truetype', css: 'truetype' },
  { magic: [0x74, 0x72, 0x75, 0x65], mime: 'font/truetype', css: 'truetype' },
];

const TTC_MAGIC = [0x74, 0x74, 0x63, 0x66];

const matchesMagic = (buf, magic) => magic.every((b, i) => buf[i] === b);

/** Strip a trailing `!important` directive and surrounding whitespace from a CSS value. */
export function stripCssImportant(raw) {
  return String(raw ?? '').replace(/\s*!important\s*$/i, '').trim();
}

/** Coerce any thrown or rejected value into an `Error` instance. */
export const toError = (err) => (err instanceof Error ? err : new Error(String(err)));

/** Format a human-readable font face label (e.g. `"Inter 700 italic"` or `"Inter Bold"`). */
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
  const weightText =
    friendlyWeight && (weight === 400 || weight === 700)
      ? weight === 400
        ? 'Regular'
        : 'Bold'
      : String(weight);
  const stylePart = style && style !== 'normal' ? ` ${style}` : '';
  return `${face.family} ${weightText}${stylePart}`;
}

/** Normalize a CSS or attribute font-weight value into a numeric weight (1..1000). */
export function normalizeWeight(raw) {
  if (raw == null) return 400;
  const cleaned = stripCssImportant(raw).toLowerCase();
  if (/^\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    return n >= 1 && n <= 1000 ? n : 400;
  }
  return WEIGHT_MAP[cleaned.replace(/[-_\s]+/g, '')] ?? 400;
}

/** Normalize a CSS or attribute font-style value. */
export function normalizeStyle(raw) {
  const v = stripCssImportant(raw).toLowerCase();
  return v === 'italic' || v === 'oblique' ? v : 'normal';
}

/** Canonical cache/map key for a font face tuple. */
export function faceKey(face) {
  const style = face.style ?? (face.italic ? 'italic' : 'normal');
  return `${face.family}|${face.weight}|${style}`;
}

/** Validate a font byte buffer and convert it into a standardized FontAsset object. */
export function bufferToFontObject(buf, face, fileName, source = 'upload') {
  if (buf.length < 4) {
    throw new Error('Font data is too small to be a valid font.');
  }
  if (matchesMagic(buf, TTC_MAGIC)) {
    throw new Error(
      'TrueType Collections (.ttc) cannot be embedded directly — convert or extract a single .woff2/.ttf face first.',
    );
  }
  const detected = FONT_SIGS.find((sig) => matchesMagic(buf, sig.magic));
  if (!detected) {
    throw new Error('Unrecognised font format (expected woff2/woff/ttf/otf).');
  }

  const style = normalizeStyle(face.style ?? (face.italic ? 'italic' : 'normal'));
  return {
    family: face.family,
    weight: face.weight,
    style,
    italic: style !== 'normal',
    mimeType: detected.mime,
    cssFormat: detected.css,
    base64: bytesToBase64(buf),
    bytes: buf.length,
    fileName,
    source,
  };
}
