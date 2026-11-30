/**
 * Font glyph subsetting for the browser.
 *
 * fontkit is loaded lazily on first call so it doesn't bloat the initial bundle
 * (RULES.md).
 *
 * fontkit's TTFSubset.encode() targets PDF embedding and omits standalone web
 * tables (`cmap`, `name`, `OS/2`, `post`). When subsetting uncompressed TrueType
 * fonts, we repack those required tables into a spec-valid SFNT binary and
 * round-trip validate with fontkit before accepting it; WOFF2, CFF/OTF, and
 * variable fonts cleanly retain the original font.
 */

import { base64ToBytes, bytesToBase64 } from './base64.js';
import { extractUsedCodepointsFromDoc, parseXmlDocSafe } from './parseSvg.js';

/**
 * Extract all Unicode codepoints used in text-bearing SVG elements, plus
 * the full Basic Latin block (U+0020–U+007E) as a safety baseline.
 * Returns `null` if the SVG fails XML parsing so callers avoid stripping glyphs
 * from truncated `<parsererror>` trees.
 *
 * @param {string} svgText
 * @returns {Set<number> | null}
 */
export function extractUsedCodepoints(svgText) {
  if (typeof svgText !== 'string' || typeof DOMParser === 'undefined') return null;
  const doc = parseXmlDocSafe(svgText);
  if (!doc || doc.querySelector('parsererror') || doc.documentElement?.localName !== 'svg') {
    return null;
  }
  return extractUsedCodepointsFromDoc(doc, /text-transform|small-caps/i.test(svgText));
}

function isUncompressedTtf(buf) {
  if (buf.length < 12) return false;
  const v =
    ((buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3]) >>> 0;
  // 0x00010000 (TrueType sfnt) or 0x74727565 ('true')
  return v === 0x00010000 || v === 0x74727565;
}

function readTag(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function readSfntTables(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const numTables = view.getUint16(4, false);
  const tables = new Map();
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (rec + 16 > buf.length) break;
    const tag = readTag(buf, rec);
    const offset = view.getUint32(rec + 8, false);
    const length = view.getUint32(rec + 12, false);
    if (offset + length <= buf.length) {
      tables.set(tag, buf.subarray(offset, offset + length));
    }
  }
  return tables;
}

function calcTableChecksum(bytes, start = 0, length = bytes.length) {
  let sum = 0;
  const end = start + length;
  for (let i = start; i < end; i += 4) {
    const b0 = bytes[i] ?? 0;
    const b1 = i + 1 < end ? (bytes[i + 1] ?? 0) : 0;
    const b2 = i + 2 < end ? (bytes[i + 2] ?? 0) : 0;
    const b3 = i + 3 < end ? (bytes[i + 3] ?? 0) : 0;
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

function groupContiguous(entries) {
  const segments = [];
  for (const [cp, gid] of entries) {
    const prev = segments[segments.length - 1];
    if (prev && cp === prev.endCode + 1 && gid === prev.startGid + (cp - prev.startCode)) {
      prev.endCode = cp;
    } else {
      segments.push({ startCode: cp, endCode: cp, startGid: gid });
    }
  }
  return segments;
}

function encodeCmapFormat4(bmpEntries) {
  const segments = groupContiguous(bmpEntries);
  // Mandatory sentinel segment (0xFFFF -> gid 0, so idDelta = (0 - 0xFFFF) & 0xFFFF = 1)
  segments.push({ startCode: 0xffff, endCode: 0xffff, startGid: 0 });

  const segCount = segments.length;
  const length = 16 + segCount * 8;
  if (length > 0xffff) return null;

  const entrySelector = Math.floor(Math.log2(segCount));
  const searchRange = (1 << entrySelector) * 2;
  const segCountX2 = segCount * 2;
  const rangeShift = segCountX2 - searchRange;

  const buf = new Uint8Array(length);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 4, false); // format
  view.setUint16(2, length, false);
  view.setUint16(4, 0, false); // language
  view.setUint16(6, segCountX2, false);
  view.setUint16(8, searchRange, false);
  view.setUint16(10, entrySelector, false);
  view.setUint16(12, rangeShift, false);

  const endOff = 14;
  const startOff = endOff + segCount * 2 + 2; // +2 for reservedPad
  const deltaOff = startOff + segCount * 2;
  const rangeOff = deltaOff + segCount * 2;

  for (let i = 0; i < segCount; i++) {
    const seg = segments[i];
    const idDelta = (seg.startGid - seg.startCode) & 0xffff;
    view.setUint16(endOff + i * 2, seg.endCode, false);
    view.setUint16(startOff + i * 2, seg.startCode, false);
    view.setUint16(deltaOff + i * 2, idDelta, false);
    view.setUint16(rangeOff + i * 2, 0, false);
  }
  return buf;
}

function encodeCmapFormat12(allEntries) {
  const groups = groupContiguous(allEntries);
  const length = 16 + groups.length * 12;
  const buf = new Uint8Array(length);
  const view = new DataView(buf.buffer);
  view.setUint16(0, 12, false); // format
  view.setUint16(2, 0, false); // reserved
  view.setUint32(4, length, false);
  view.setUint32(8, 0, false); // language
  view.setUint32(12, groups.length, false);
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const off = 16 + i * 12;
    view.setUint32(off, g.startCode, false);
    view.setUint32(off + 4, g.endCode, false);
    view.setUint32(off + 8, g.startGid, false);
  }
  return buf;
}

function buildCmapTable(cpToGid) {
  const sorted = [...cpToGid.entries()].sort((a, b) => a[0] - b[0]);
  const bmpEntries = sorted.filter(([cp]) => cp >= 0 && cp < 0xffff);
  const hasNonBmp = sorted.some(([cp]) => cp >= 0x10000);

  const subtable4 = encodeCmapFormat4(bmpEntries);
  if (!subtable4) return null;

  const subtable12 = hasNonBmp ? encodeCmapFormat12(sorted) : null;

  // Sorted strictly by (platformID, encodingID) per OpenType spec
  const records = [
    { platformID: 0, encodingID: 3, subtable: subtable4 },
    ...(subtable12 ? [{ platformID: 0, encodingID: 4, subtable: subtable12 }] : []),
    { platformID: 3, encodingID: 1, subtable: subtable4 },
    ...(subtable12 ? [{ platformID: 3, encodingID: 10, subtable: subtable12 }] : []),
  ];

  const headerSize = 4 + records.length * 8;
  const subtableOffsets = new Map();
  let cursor = headerSize;
  const uniqueSubtables = [];
  for (const rec of records) {
    if (!subtableOffsets.has(rec.subtable)) {
      subtableOffsets.set(rec.subtable, cursor);
      uniqueSubtables.push(rec.subtable);
      cursor += (rec.subtable.length + 3) & ~3;
    }
  }

  const out = new Uint8Array(cursor);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0, false); // version
  view.setUint16(2, records.length, false);
  for (let i = 0; i < records.length; i++) {
    const recOff = 4 + i * 8;
    view.setUint16(recOff, records[i].platformID, false);
    view.setUint16(recOff + 2, records[i].encodingID, false);
    view.setUint32(recOff + 4, subtableOffsets.get(records[i].subtable), false);
  }
  for (const st of uniqueSubtables) {
    out.set(st, subtableOffsets.get(st));
  }
  return out;
}

function buildPostV3Table(origPost) {
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00030000, false); // format 3.0 (no glyph name array)
  if (origPost && origPost.length >= 16) {
    out.set(origPost.subarray(4, Math.min(32, origPost.length)), 4);
  }
  return out;
}

function patchOs2CharRange(origOs2, cpToGid) {
  const copy = new Uint8Array(origOs2);
  if (copy.length >= 68 && cpToGid.size > 0) {
    let minBmp = 0xffff;
    let maxBmp = 0;
    for (const cp of cpToGid.keys()) {
      const clamped = cp > 0xffff ? 0xffff : cp;
      if (clamped < minBmp) minBmp = clamped;
      if (clamped > maxBmp) maxBmp = clamped;
    }
    const view = new DataView(copy.buffer);
    view.setUint16(64, minBmp, false); // usFirstCharIndex
    view.setUint16(66, maxBmp, false); // usLastCharIndex
  }
  return copy;
}

function packSfnt(tableMap) {
  // OpenType requires table records sorted ascending by 4-byte ASCII tag
  const entries = [...tableMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const numTables = entries.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;

  const headerSize = 12 + numTables * 16;
  let totalSize = headerSize;
  const layouts = [];

  for (const [tag, raw] of entries) {
    const data = tag === 'head' ? new Uint8Array(raw) : raw;
    if (tag === 'head' && data.length >= 12) {
      // Zero checkSumAdjustment before computing table & whole-font checksums
      data[8] = 0;
      data[9] = 0;
      data[10] = 0;
      data[11] = 0;
    }
    const paddedLen = (data.length + 3) & ~3;
    layouts.push({ tag, data, offset: totalSize, length: data.length, paddedLen });
    totalSize += paddedLen;
  }

  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x00010000, false);
  view.setUint16(4, numTables, false);
  view.setUint16(6, searchRange, false);
  view.setUint16(8, entrySelector, false);
  view.setUint16(10, rangeShift, false);

  let headOffset = -1;
  for (let i = 0; i < layouts.length; i++) {
    const l = layouts[i];
    out.set(l.data, l.offset);
    if (l.tag === 'head') headOffset = l.offset;
    const rec = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[rec + c] = l.tag.charCodeAt(c);
    view.setUint32(rec + 4, calcTableChecksum(out, l.offset, l.length), false);
    view.setUint32(rec + 8, l.offset, false);
    view.setUint32(rec + 12, l.length, false);
  }

  if (headOffset >= 0 && headOffset + 12 <= out.length) {
    const wholeChecksum = calcTableChecksum(out, 0, out.length);
    view.setUint32(headOffset + 8, (0xb1b0afba - wholeChecksum) >>> 0, false);
  }

  return out;
}

const REQUIRED_WEB_TABLES = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'glyf', 'loca'];
const UNSUPPORTED_SUBSET_TABLES = [
  'CFF ',
  'CFF2',
  'fvar',
  'COLR',
  'CPAL',
  'SVG ',
  'CBDT',
  'CBLC',
  'sbix',
  'vhea',
  'vmtx',
];

function needsComplexShaping(codepoints) {
  for (const cp of codepoints) {
    if (
      cp === 0x200c ||
      cp === 0x200d ||
      (cp >= 0x0300 && cp <= 0x036f) ||
      (cp >= 0x1ab0 && cp <= 0x1aff) ||
      (cp >= 0x1dc0 && cp <= 0x1dff) ||
      (cp >= 0x20d0 && cp <= 0x20ff) ||
      (cp >= 0xfe00 && cp <= 0xfe0f) ||
      (cp >= 0xfe20 && cp <= 0xfe2f) ||
      (cp >= 0xe0100 && cp <= 0xe01ef) ||
      (cp >= 0x0590 && cp <= 0x109f) ||
      (cp >= 0x1100 && cp <= 0x11ff) ||
      (cp >= 0x1700 && cp <= 0x18af) ||
      (cp >= 0x1900 && cp <= 0x1a9f) ||
      (cp >= 0xfb1d && cp <= 0xfeff)
    ) {
      return true;
    }
  }
  return false;
}

function validateSubsetFont(fontkitCreate, bytes, cpToGid) {
  const verified = fontkitCreate(bytes);
  const tables = verified?.directory?.tables;
  if (!tables) return false;
  for (const tag of REQUIRED_WEB_TABLES) {
    if (!tables[tag]) return false;
  }
  for (const [cp, expectedGid] of cpToGid) {
    if (cp === 0xffff) continue;
    const glyph = verified.glyphForCodePoint(cp);
    if (!glyph || glyph.id !== expectedGid) return false;
  }
  return true;
}

const subsetCache = new WeakMap();

function repackSubsetTtf(fontObj, fontBuffer, codepoints, fontkitCreate) {
  const font = fontkitCreate(fontBuffer);
  const tables = font?.directory?.tables;
  if (
    !font?.createSubset ||
    !tables?.glyf ||
    !tables?.loca ||
    UNSUPPORTED_SUBSET_TABLES.some((tag) => Boolean(tables[tag]))
  ) {
    return fontObj;
  }

  const origTables = readSfntTables(fontBuffer);
  if (
    (origTables.has('GSUB') || origTables.has('morx') || origTables.has('mort')) &&
    needsComplexShaping(codepoints)
  ) {
    return fontObj;
  }

  const origName = origTables.get('name');
  const origOs2 = origTables.get('OS/2');
  if (!origName || !origOs2) return fontObj;

  const subset = font.createSubset();
  const cpToGid = new Map();
  for (const cp of codepoints) {
    if (font.hasGlyphForCodePoint(cp)) {
      const glyph = font.glyphForCodePoint(cp);
      if (glyph && glyph.id > 0) {
        const newGid = subset.includeGlyph(glyph);
        cpToGid.set(cp, newGid);
      }
    }
  }
  if (cpToGid.size === 0) return fontObj;

  const pdfSubsetBytes = new Uint8Array(subset.encode());
  const subsetTables = readSfntTables(pdfSubsetBytes);

  const cmapTable = buildCmapTable(cpToGid);
  if (!cmapTable) return fontObj;

  subsetTables.set('cmap', cmapTable);
  subsetTables.set('name', origName);
  subsetTables.set('OS/2', patchOs2CharRange(origOs2, cpToGid));
  subsetTables.set('post', buildPostV3Table(origTables.get('post')));
  const origGasp = origTables.get('gasp');
  if (origGasp) subsetTables.set('gasp', origGasp);

  const droppedLayoutTables =
    origTables.has('GPOS') || origTables.has('GSUB') || origTables.has('kern');

  const repacked = packSfnt(subsetTables);
  const origBytes = fontObj.bytes ?? fontBuffer.length;
  if (repacked.length >= origBytes) return fontObj;
  if (!validateSubsetFont(fontkitCreate, repacked, cpToGid)) return fontObj;

  return {
    ...fontObj,
    base64: bytesToBase64(repacked),
    bytes: repacked.length,
    mimeType: 'font/truetype',
    cssFormat: 'truetype',
    originalBytes: origBytes,
    droppedLayoutTables,
  };
}

/**
 * Attempt to subset `fontObj` to only the given Unicode `codepoints`.
 *
 * Returns a *new* fontObj with updated `base64`, `bytes`, `mimeType`,
 * `cssFormat`, and `droppedLayoutTables`. If subsetting is inapplicable
 * (WOFF2/OTF/CFF/variable/color/vertical/complex-shaping), fails, increases
 * size, or fails standalone OpenType validation, returns the original `fontObj`
 * unchanged. Results are cached per `(fontObj, base64, sorted codepoints)` in
 * a WeakMap.
 *
 * @param {object} fontObj
 * @param {Set<number> | null} codepoints
 * @returns {Promise<object>}
 */
export function subsetFontIfPossible(fontObj, codepoints) {
  if (
    !fontObj ||
    typeof fontObj.base64 !== 'string' ||
    !fontObj.base64 ||
    !codepoints?.size ||
    (fontObj.cssFormat && fontObj.cssFormat !== 'truetype')
  ) {
    return Promise.resolve(fontObj);
  }

  const sortedCodepoints = [...codepoints].sort((a, b) => a - b);
  const cpKey = sortedCodepoints.join(',');
  const base64 = fontObj.base64;
  const cached = subsetCache.get(fontObj);
  if (cached && cached.base64 === base64 && cached.cpKey === cpKey) {
    return cached.promise;
  }

  const promise = (async () => {
    try {
      const fontBuffer = base64ToBytes(base64);
      if (!isUncompressedTtf(fontBuffer)) {
        // fontkit's TTFSubset cannot encode WOFF2 (transformed glyf/loca),
        // and CFFSubset writes raw CFF rather than SFNT. Keep original safely.
        return fontObj;
      }
      const { create: fontkitCreate } = await import('fontkit');
      return repackSubsetTtf(fontObj, fontBuffer, sortedCodepoints, fontkitCreate);
    } catch (e) {
      console.warn('[svgomg-font] subsetting failed, using full font:', e.message);
      return fontObj;
    }
  })();

  subsetCache.set(fontObj, { base64, cpKey, promise });
  return promise;
}
