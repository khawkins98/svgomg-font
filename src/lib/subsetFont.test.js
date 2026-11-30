import { describe, it, expect } from 'vitest';
import { create as fontkitCreate } from 'fontkit';
import { bytesToBase64 } from './base64.js';
import { extractUsedCodepoints, subsetFontIfPossible } from './subsetFont.js';

const BASIC_LATIN_COUNT = 0x7e - 0x20 + 1;

/**
 * Build a minimal, spec-valid uncompressed TrueType (.ttf) font in memory with
 * Basic Latin (`0x20..0x7E`), `'é'` (`0x00E9`), plus `extraGlyphCount` extra
 * mapped glyphs so subsetting measurably shrinks the binary.
 */
function buildTestTtf(extraGlyphCount = 300, extraTables = []) {
  const cpMap = [];
  let gid = 1;
  for (let cp = 0x20; cp <= 0x7e; cp++) cpMap.push([cp, gid++]);
  cpMap.push([0x00e9, gid++]);
  for (let i = 0; i < extraGlyphCount; i++) cpMap.push([0x0100 + i, gid++]);
  const numGlyphs = gid;

  // Simple 1-contour 4-point glyph (~30 bytes each)
  const oneGlyph = new Uint8Array(30);
  const gv = new DataView(oneGlyph.buffer);
  gv.setInt16(0, 1, false); // numberOfContours = 1
  gv.setInt16(2, 50, false); // xMin
  gv.setInt16(4, 0, false); // yMin
  gv.setInt16(6, 500, false); // xMax
  gv.setInt16(8, 700, false); // yMax
  gv.setUint16(10, 3, false); // endPtsOfContours[0] = 3
  gv.setUint16(12, 0, false); // instructionLength = 0
  // 4 on-curve points using 1-byte positive deltas (flag 0x01 | 0x02 | 0x04 | 0x10? -> 0x07)
  oneGlyph[14] = 0x07;
  oneGlyph[15] = 0x07;
  oneGlyph[16] = 0x07;
  oneGlyph[17] = 0x07;
  // x deltas (4 bytes)
  oneGlyph[18] = 50;
  oneGlyph[19] = 200;
  oneGlyph[20] = 0;
  oneGlyph[21] = 0;
  // y deltas (4 bytes)
  oneGlyph[22] = 0;
  oneGlyph[23] = 0;
  oneGlyph[24] = 200;
  oneGlyph[25] = 0;

  const glyphSize = 32; // 4-byte padded
  const glyf = new Uint8Array(numGlyphs * glyphSize);
  const loca = new Uint8Array((numGlyphs + 1) * 4);
  const lv = new DataView(loca.buffer);
  for (let i = 0; i < numGlyphs; i++) {
    glyf.set(oneGlyph, i * glyphSize);
    lv.setUint32(i * 4, i * glyphSize, false);
  }
  lv.setUint32(numGlyphs * 4, numGlyphs * glyphSize, false);

  const head = new Uint8Array(54);
  const hv = new DataView(head.buffer);
  hv.setUint32(0, 0x00010000, false);
  hv.setUint32(4, 0x00010000, false);
  hv.setUint32(12, 0x5f0f3cf5, false);
  hv.setUint16(16, 0x0003, false);
  hv.setUint16(18, 1000, false);
  hv.setInt16(40, 500, false);
  hv.setInt16(42, 700, false);
  hv.setUint16(46, 8, false);
  hv.setInt16(48, 2, false);
  hv.setInt16(50, 1, false); // long loca format

  const hhea = new Uint8Array(36);
  const hhv = new DataView(hhea.buffer);
  hhv.setUint32(0, 0x00010000, false);
  hhv.setInt16(4, 800, false);
  hhv.setInt16(6, -200, false);
  hhv.setUint16(10, 600, false);
  hhv.setUint16(34, numGlyphs, false);

  const maxp = new Uint8Array(32);
  const mv = new DataView(maxp.buffer);
  mv.setUint32(0, 0x00010000, false);
  mv.setUint16(4, numGlyphs, false);
  mv.setUint16(6, 4, false);
  mv.setUint16(8, 1, false);

  const hmtx = new Uint8Array(numGlyphs * 4);
  const hmv = new DataView(hmtx.buffer);
  for (let i = 0; i < numGlyphs; i++) {
    hmv.setUint16(i * 4, 600, false);
    hmv.setInt16(i * 4 + 2, 50, false);
  }

  const os2 = new Uint8Array(78);
  const ov = new DataView(os2.buffer);
  ov.setUint16(0, 1, false);
  ov.setInt16(2, 500, false);
  ov.setUint16(4, 400, false);
  ov.setUint16(6, 5, false);
  ov.setUint16(64, 0x20, false);
  ov.setUint16(66, 0x0100 + extraGlyphCount - 1, false);

  const nameStr = 'TestFont';
  const nameBytes = new Uint8Array(nameStr.length * 2);
  const nvStr = new DataView(nameBytes.buffer);
  for (let i = 0; i < nameStr.length; i++) nvStr.setUint16(i * 2, nameStr.charCodeAt(i), false);
  const name = new Uint8Array(6 + 12 + nameBytes.length);
  const nv = new DataView(name.buffer);
  nv.setUint16(0, 0, false);
  nv.setUint16(2, 1, false);
  nv.setUint16(4, 18, false);
  nv.setUint16(6, 3, false);
  nv.setUint16(8, 1, false);
  nv.setUint16(10, 0x0409, false);
  nv.setUint16(12, 1, false);
  nv.setUint16(14, nameBytes.length, false);
  nv.setUint16(16, 0, false);
  name.set(nameBytes, 18);

  const post = new Uint8Array(32);
  new DataView(post.buffer).setUint32(0, 0x00030000, false);

  // Build Format 4 cmap for our 3 contiguous runs + sentinel
  const segs = [
    { start: 0x20, end: 0x7e, delta: (1 - 0x20) & 0xffff },
    { start: 0x00e9, end: 0x00e9, delta: (96 - 0x00e9) & 0xffff },
    { start: 0x0100, end: 0x0100 + extraGlyphCount - 1, delta: (97 - 0x0100) & 0xffff },
    { start: 0xffff, end: 0xffff, delta: 1 },
  ];
  const f4Len = 16 + segs.length * 8;
  const cmap = new Uint8Array(4 + 8 + f4Len);
  const cv = new DataView(cmap.buffer);
  cv.setUint16(0, 0, false);
  cv.setUint16(2, 1, false);
  cv.setUint16(4, 3, false);
  cv.setUint16(6, 1, false);
  cv.setUint32(8, 12, false);
  cv.setUint16(12, 4, false);
  cv.setUint16(14, f4Len, false);
  cv.setUint16(18, segs.length * 2, false);
  cv.setUint16(20, 8, false);
  cv.setUint16(22, 2, false);
  cv.setUint16(24, 0, false);
  for (let i = 0; i < segs.length; i++) {
    cv.setUint16(26 + i * 2, segs[i].end, false);
    cv.setUint16(26 + segs.length * 2 + 2 + i * 2, segs[i].start, false);
    cv.setUint16(26 + segs.length * 4 + 2 + i * 2, segs[i].delta, false);
    cv.setUint16(26 + segs.length * 6 + 2 + i * 2, 0, false);
  }

  const tables = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', name],
    ['post', post],
    ...extraTables,
  ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const headerSize = 12 + tables.length * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, buf] of tables) {
    offsets.push(total);
    total += (buf.length + 3) & ~3;
  }

  const entrySelector = Math.floor(Math.log2(tables.length));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = tables.length * 16 - searchRange;

  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, tables.length, false);
  dv.setUint16(6, searchRange, false);
  dv.setUint16(8, entrySelector, false);
  dv.setUint16(10, rangeShift, false);
  for (let i = 0; i < tables.length; i++) {
    const [tag, buf] = tables[i];
    out.set(buf, offsets[i]);
    const rec = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[rec + c] = tag.charCodeAt(c);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, buf.length, false);
  }
  return out;
}

describe('extractUsedCodepoints', () => {
  it('includes the Basic Latin baseline (U+0020..U+007E)', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"></svg>`;
    const cps = extractUsedCodepoints(svg);
    expect(cps.size).toBe(BASIC_LATIN_COUNT);
    for (let cp = 0x20; cp <= 0x7e; cp++) {
      expect(cps.has(cp)).toBe(true);
    }
  });

  it('picks up characters from <text> elements', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>Héllo</text></svg>`;
    const cps = extractUsedCodepoints(svg);
    expect(cps.has(0x00e9)).toBe(true);
    expect(cps.size).toBe(BASIC_LATIN_COUNT + 1);
  });

  it('picks up characters from <tspan> children', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>a<tspan>β</tspan></text></svg>`;
    const cps = extractUsedCodepoints(svg);
    expect(cps.has('β'.codePointAt(0))).toBe(true);
  });

  it('handles supplementary-plane characters (U+10000+)', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>😀</text></svg>`;
    const cps = extractUsedCodepoints(svg);
    expect(cps.has(0x1f600)).toBe(true);
  });

  it('ignores text in non-text-bearing elements', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style>font-family: Roboto</style></svg>`;
    const cps = extractUsedCodepoints(svg);
    expect(cps.size).toBe(BASIC_LATIN_COUNT);
  });

  it('dedupes across multiple text elements', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <text>éé</text>
      <text>é</text>
    </svg>`;
    const cps = extractUsedCodepoints(svg);
    expect(cps.size).toBe(BASIC_LATIN_COUNT + 1);
  });

  it('returns null on malformed XML (<parsererror>) or non-SVG roots instead of stripping glyphs', () => {
    const brokenSvg = `<svg xmlns="http://www.w3.org/2000/svg"><text>é</text>`;
    expect(extractUsedCodepoints(brokenSvg)).toBeNull();
    expect(extractUsedCodepoints(`<html><body><text>é</text></body></html>`)).toBeNull();
  });

  it('captures uppercase case variants when text-transform: uppercase is present', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text style="text-transform: uppercase">é</text></svg>`;
    const cps = extractUsedCodepoints(svg);
    expect(cps.has('é'.codePointAt(0))).toBe(true);
    expect(cps.has('É'.codePointAt(0))).toBe(true);
  });
});

describe('subsetFontIfPossible', () => {
  it('produces a valid standalone TTF subset with cmap, name, OS/2, and post tables', async () => {
    const rawTtf = buildTestTtf(300);
    const fontObj = {
      family: 'TestFont',
      weight: 400,
      style: 'normal',
      mimeType: 'font/truetype',
      cssFormat: 'truetype',
      base64: bytesToBase64(rawTtf),
      bytes: rawTtf.length,
    };

    const cps = extractUsedCodepoints(
      `<svg xmlns="http://www.w3.org/2000/svg"><text>ABé</text></svg>`,
    );
    const result = await subsetFontIfPossible(fontObj, cps);

    expect(result).not.toBe(fontObj);
    expect(result.originalBytes).toBe(rawTtf.length);
    expect(result.bytes).toBeLessThan(rawTtf.length);
    expect(result.mimeType).toBe('font/truetype');
    expect(result.cssFormat).toBe('truetype');
    expect(result.droppedLayoutTables).toBe(false);

    // Re-parse subset output with fontkit to verify standalone web-font tables
    const reparsed = fontkitCreate(
      Uint8Array.from(atob(result.base64), (c) => c.charCodeAt(0)),
    );
    for (const tag of ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'glyf', 'loca']) {
      expect(reparsed.directory.tables[tag]).toBeDefined();
    }
    expect(reparsed.glyphForCodePoint('A'.codePointAt(0)).id).toBeGreaterThan(0);
    expect(reparsed.glyphForCodePoint('B'.codePointAt(0)).id).toBeGreaterThan(0);
    expect(reparsed.glyphForCodePoint(0x00e9).id).toBeGreaterThan(0);
    // P1-1: cmap format 4 sentinel (0xFFFF) maps to .notdef glyph 0
    expect(reparsed.glyphForCodePoint(0xffff).id).toBe(0);
  });

  it('retains the original font unchanged for WOFF2, OTF/CFF, and null codepoints', async () => {
    const woff2Font = {
      family: 'Inter',
      weight: 400,
      style: 'normal',
      mimeType: 'font/woff2',
      cssFormat: 'woff2',
      base64: bytesToBase64(new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0, 0, 0, 0, 0, 0, 0, 0])),
      bytes: 12,
    };
    const cps = new Set([65, 66]);
    expect(await subsetFontIfPossible(woff2Font, cps)).toBe(woff2Font);

    const otfFont = {
      ...woff2Font,
      mimeType: 'font/opentype',
      cssFormat: 'opentype',
      base64: bytesToBase64(new Uint8Array([0x4f, 0x54, 0x54, 0x4f, 0, 0, 0, 0, 0, 0, 0, 0])),
    };
    expect(await subsetFontIfPossible(otfFont, cps)).toBe(otfFont);
    expect(await subsetFontIfPossible(otfFont, null)).toBe(otfFont);
  });

  it('caches subsetting promises/results in WeakMap for identical fontObj and codepoints Set', async () => {
    const rawTtf = buildTestTtf(300);
    const fontObj = {
      family: 'TestFont',
      weight: 400,
      style: 'normal',
      mimeType: 'font/truetype',
      cssFormat: 'truetype',
      base64: bytesToBase64(rawTtf),
      bytes: rawTtf.length,
    };
    const cps = new Set([65, 66]);
    const firstPromise = subsetFontIfPossible(fontObj, cps);
    const secondPromise = subsetFontIfPossible(fontObj, cps);
    expect(secondPromise).toBe(firstPromise);

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(second).toBe(first);
  });

  it('preserves gasp table and reports droppedLayoutTables when kern/GPOS is present', async () => {
    const gasp = new Uint8Array([0, 0, 0, 1, 0xff, 0xff, 0, 2]);
    const kern = new Uint8Array([0, 0, 0, 0]);
    const rawTtf = buildTestTtf(300, [
      ['gasp', gasp],
      ['kern', kern],
    ]);
    const fontObj = {
      family: 'TestFont',
      weight: 400,
      style: 'normal',
      mimeType: 'font/truetype',
      cssFormat: 'truetype',
      base64: bytesToBase64(rawTtf),
      bytes: rawTtf.length,
    };
    const cps = new Set([65, 66]);
    const result = await subsetFontIfPossible(fontObj, cps);

    expect(result).not.toBe(fontObj);
    expect(result.droppedLayoutTables).toBe(true);

    const reparsed = fontkitCreate(
      Uint8Array.from(atob(result.base64), (c) => c.charCodeAt(0)),
    );
    expect(reparsed.directory.tables.gasp).toBeDefined();
    expect(reparsed.directory.tables.kern).toBeUndefined();
  });
});
