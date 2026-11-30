import { describe, it, expect } from 'vitest';
import { create as fontkitCreate } from 'fontkit';
import { base64ToBytes, bytesToBase64 } from './base64.js';
import { extractUsedCodepoints, subsetFontIfPossible } from './subsetFont.js';

const BASIC_LATIN_COUNT = 0x7e - 0x20 + 1;

/**
 * Build a minimal, spec-valid uncompressed TrueType (.ttf) font in memory with
 * Basic Latin (`0x20..0x7E`), `'é'` (`0x00E9`), `extraGlyphCount` extra mapped
 * glyphs, optional `extraRanges`, and optional `extraTables` so subsetting and
 * eligibility guards can be exercised directly.
 */
function buildTestTtf({ extraGlyphCount = 300, extraTables = [], extraRanges = [] } = {}) {
  const ranges = [
    [0x20, 0x7e],
    [0x00e9, 0x00e9],
    ...(extraGlyphCount > 0 ? [[0x0100, 0x0100 + extraGlyphCount - 1]] : []),
    ...extraRanges,
  ].sort((a, b) => a[0] - b[0]);

  let gid = 1;
  const segs = [];
  for (const [start, end] of ranges) {
    segs.push({ start, end, delta: (gid - start) & 0xffff });
    gid += end - start + 1;
  }
  segs.push({ start: 0xffff, end: 0xffff, delta: 1 });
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
  // 4 on-curve points using 1-byte positive deltas
  oneGlyph[14] = 0x07;
  oneGlyph[15] = 0x07;
  oneGlyph[16] = 0x07;
  oneGlyph[17] = 0x07;
  oneGlyph[18] = 50;
  oneGlyph[19] = 200;
  oneGlyph[20] = 0;
  oneGlyph[21] = 0;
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
  ov.setUint16(64, ranges[0][0], false);
  ov.setUint16(66, ranges[ranges.length - 1][1], false);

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

  // Build Format 4 cmap for contiguous runs + sentinel
  const segCount = segs.length;
  const f4EntrySelector = Math.floor(Math.log2(segCount));
  const f4SearchRange = (1 << f4EntrySelector) * 2;
  const segCountX2 = segCount * 2;
  const f4RangeShift = segCountX2 - f4SearchRange;
  const f4Len = 16 + segCount * 8;
  const cmap = new Uint8Array(4 + 8 + f4Len);
  const cv = new DataView(cmap.buffer);
  cv.setUint16(0, 0, false);
  cv.setUint16(2, 1, false);
  cv.setUint16(4, 3, false);
  cv.setUint16(6, 1, false);
  cv.setUint32(8, 12, false);
  cv.setUint16(12, 4, false);
  cv.setUint16(14, f4Len, false);
  cv.setUint16(18, segCountX2, false);
  cv.setUint16(20, f4SearchRange, false);
  cv.setUint16(22, f4EntrySelector, false);
  cv.setUint16(24, f4RangeShift, false);
  for (let i = 0; i < segCount; i++) {
    cv.setUint16(26 + i * 2, segs[i].end, false);
    cv.setUint16(26 + segCount * 2 + 2 + i * 2, segs[i].start, false);
    cv.setUint16(26 + segCount * 4 + 2 + i * 2, segs[i].delta, false);
    cv.setUint16(26 + segCount * 6 + 2 + i * 2, 0, false);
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

function makeTestFontObj(rawTtf) {
  return {
    family: 'TestFont',
    weight: 400,
    style: 'normal',
    mimeType: 'font/truetype',
    cssFormat: 'truetype',
    base64: bytesToBase64(rawTtf),
    bytes: rawTtf.length,
  };
}

function sumUint32Be(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const b3 = bytes[i + 3] ?? 0;
    sum = (sum + (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0)) >>> 0;
  }
  return sum >>> 0;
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
    const rawTtf = buildTestTtf();
    const fontObj = makeTestFontObj(rawTtf);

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
    const reparsed = fontkitCreate(base64ToBytes(result.base64));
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

  it('retains the original font unchanged when Arabic text (سلام) requires GSUB shaping', async () => {
    const gsub = new Uint8Array([0, 1, 0, 0, 0, 10, 0, 10, 0, 10, 0, 0]);
    const rawTtf = buildTestTtf({
      extraRanges: [[0x0627, 0x064a]],
      extraTables: [['GSUB', gsub]],
    });
    const fontObj = makeTestFontObj(rawTtf);

    const arabicCps = new Set([...'سلام'].map((ch) => ch.codePointAt(0)));
    expect(await subsetFontIfPossible(fontObj, arabicCps)).toBe(fontObj);

    const svgCps = extractUsedCodepoints(
      `<svg xmlns="http://www.w3.org/2000/svg"><text>سلام</text></svg>`,
    );
    expect(await subsetFontIfPossible(fontObj, svgCps)).toBe(fontObj);

    // Simple Latin text with GSUB still subsets cleanly
    const latinResult = await subsetFontIfPossible(fontObj, new Set([65, 66]));
    expect(latinResult).not.toBe(fontObj);
    expect(latinResult.droppedLayoutTables).toBe(true);
  });

  it('retains the original font unchanged for morx with combining marks', async () => {
    const morx = new Uint8Array([0, 2, 0, 0, 0, 0, 0, 0]);
    const rawTtf = buildTestTtf({
      extraTables: [['morx', morx]],
    });
    const fontObj = makeTestFontObj(rawTtf);
    expect(await subsetFontIfPossible(fontObj, new Set([65, 0x0301]))).toBe(fontObj);
  });

  it('retains the original font unchanged for COLR, vhea, and other unsupported tables', async () => {
    const cps = new Set([65, 66]);
    for (const tag of ['COLR', 'vhea', 'vmtx', 'SVG ', 'fvar']) {
      const dummyTable = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0]);
      const rawTtf = buildTestTtf({
        extraTables: [[tag, dummyTable]],
      });
      const fontObj = makeTestFontObj(rawTtf);
      expect(await subsetFontIfPossible(fontObj, cps)).toBe(fontObj);
    }
  });

  it('caches equivalent calls and invalidates when codepoints Set or base64 mutates', async () => {
    const rawTtf = buildTestTtf();
    const fontObj = makeTestFontObj(rawTtf);
    const cps = new Set([65, 66]);

    const firstPromise = subsetFontIfPossible(fontObj, cps);
    const secondPromise = subsetFontIfPossible(fontObj, cps);
    expect(secondPromise).toBe(firstPromise);

    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(second).toBe(first);
    expect(fontkitCreate(base64ToBytes(first.base64)).glyphForCodePoint(0x0100).id).toBe(0);

    // Mutating the Set in place must miss the cache and include the new codepoint
    cps.add(0x0100);
    const updated = await subsetFontIfPossible(fontObj, cps);
    expect(updated).not.toBe(first);
    expect(
      fontkitCreate(base64ToBytes(updated.base64)).glyphForCodePoint(0x0100).id,
    ).toBeGreaterThan(0);

    // Unmutated repeat returns exact same cached result
    expect(await subsetFontIfPossible(fontObj, cps)).toBe(updated);

    // Mutating fontObj.base64 must miss the cache instead of returning a stale subset
    const altRawTtf = buildTestTtf({ extraGlyphCount: 310 });
    fontObj.base64 = bytesToBase64(altRawTtf);
    fontObj.bytes = altRawTtf.length;
    const afterBase64Mutation = await subsetFontIfPossible(fontObj, cps);
    expect(afterBase64Mutation).not.toBe(updated);
    expect(afterBase64Mutation.originalBytes).toBe(altRawTtf.length);

    // Mutating codepoints synchronously while a call is in-flight must not pollute the first call
    const freshFont = makeTestFontObj(rawTtf);
    const raceCps = new Set([65, 66]);
    const inFlight = subsetFontIfPossible(freshFont, raceCps);
    raceCps.add(0x0101);
    const later = subsetFontIfPossible(freshFont, raceCps);
    expect(later).not.toBe(inFlight);
    const [resA, resB] = await Promise.all([inFlight, later]);
    expect(fontkitCreate(base64ToBytes(resA.base64)).glyphForCodePoint(0x0101).id).toBe(0);
    expect(
      fontkitCreate(base64ToBytes(resB.base64)).glyphForCodePoint(0x0101).id,
    ).toBeGreaterThan(0);
  });

  it('preserves gasp table and reports droppedLayoutTables when kern/GPOS is present', async () => {
    const gasp = new Uint8Array([0, 0, 0, 1, 0xff, 0xff, 0, 2]);
    const kern = new Uint8Array([0, 0, 0, 0]);
    const rawTtf = buildTestTtf({
      extraTables: [
        ['gasp', gasp],
        ['kern', kern],
      ],
    });
    const fontObj = makeTestFontObj(rawTtf);
    const cps = new Set([65, 66]);
    const result = await subsetFontIfPossible(fontObj, cps);

    expect(result).not.toBe(fontObj);
    expect(result.droppedLayoutTables).toBe(true);

    const reparsed = fontkitCreate(base64ToBytes(result.base64));
    expect(reparsed.directory.tables.gasp).toBeDefined();
    expect(reparsed.directory.tables.kern).toBeUndefined();
  });

  it('produces an OpenType-valid SFNT binary (directory order, 4-byte alignment, checksums, gasp, cmap sentinel)', async () => {
    const gasp = new Uint8Array([0, 0, 0, 1, 0xff, 0xff, 0, 2]);
    const gpos = new Uint8Array([0, 1, 0, 0, 0, 10, 0, 10, 0, 10]);
    const rawTtf = buildTestTtf({
      extraTables: [
        ['gasp', gasp],
        ['GPOS', gpos],
      ],
    });
    const fontObj = makeTestFontObj(rawTtf);
    const result = await subsetFontIfPossible(fontObj, new Set([65, 66, 0x00e9]));

    expect(result).not.toBe(fontObj);
    expect(result.droppedLayoutTables).toBe(true);

    const raw = base64ToBytes(result.base64);
    expect(raw.length % 4).toBe(0);

    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    expect(view.getUint32(0, false)).toBe(0x00010000);
    const numTables = view.getUint16(4, false);
    const expectedEntrySelector = Math.floor(Math.log2(numTables));
    const expectedSearchRange = (1 << expectedEntrySelector) * 16;
    expect(view.getUint16(6, false)).toBe(expectedSearchRange);
    expect(view.getUint16(8, false)).toBe(expectedEntrySelector);
    expect(view.getUint16(10, false)).toBe(numTables * 16 - expectedSearchRange);

    const parsedTables = new Map();
    let prevTag = '';
    for (let i = 0; i < numTables; i++) {
      const rec = 12 + i * 16;
      const tag = String.fromCharCode(raw[rec], raw[rec + 1], raw[rec + 2], raw[rec + 3]);
      if (prevTag) expect(prevTag < tag).toBe(true);
      prevTag = tag;

      const checkSum = view.getUint32(rec + 4, false);
      const offset = view.getUint32(rec + 8, false);
      const length = view.getUint32(rec + 12, false);
      expect(offset % 4).toBe(0);
      expect(offset + length).toBeLessThanOrEqual(raw.length);

      const tableSlice = raw.subarray(offset, offset + length);
      const bytesForSum =
        tag === 'head'
          ? (() => {
              const copy = new Uint8Array(tableSlice);
              copy.fill(0, 8, 12);
              return copy;
            })()
          : tableSlice;
      expect(sumUint32Be(bytesForSum)).toBe(checkSum);
      parsedTables.set(tag, tableSlice);
    }

    // Whole-font checksum adjustment in head must make entire SFNT sum mod 2^32 === 0xb1b0afba
    expect(sumUint32Be(raw)).toBe(0xb1b0afba);

    // gasp table must be preserved byte-for-byte
    expect(parsedTables.get('gasp')).toEqual(gasp);
    expect(parsedTables.has('GPOS')).toBe(false);

    // Verify format-4 cmap sentinel segment (0xFFFF -> gid 0) directly in raw bytes
    const cmap = parsedTables.get('cmap');
    const cv = new DataView(cmap.buffer, cmap.byteOffset, cmap.byteLength);
    const numSubtables = cv.getUint16(2, false);
    expect(numSubtables).toBeGreaterThanOrEqual(1);
    let checkedFormat4 = false;
    for (let i = 0; i < numSubtables; i++) {
      const stOff = cv.getUint32(4 + i * 8 + 4, false);
      if (cv.getUint16(stOff, false) !== 4) continue;
      checkedFormat4 = true;
      const segCount = cv.getUint16(stOff + 6, false) / 2;
      const last = segCount - 1;
      const endOff = stOff + 14;
      const startOff = endOff + segCount * 2 + 2;
      const deltaOff = startOff + segCount * 2;
      const rangeOff = deltaOff + segCount * 2;
      expect(cv.getUint16(endOff + last * 2, false)).toBe(0xffff);
      expect(cv.getUint16(startOff + last * 2, false)).toBe(0xffff);
      expect(cv.getUint16(rangeOff + last * 2, false)).toBe(0);
      const idDelta = cv.getInt16(deltaOff + last * 2, false);
      expect((0xffff + idDelta) & 0xffff).toBe(0);
    }
    expect(checkedFormat4).toBe(true);
  });
});
