import { describe, it, expect, vi } from 'vitest';
import { bufferToFontObject } from './fontUtils.js';
import {
  parseLocalFontStyle,
  matchLocalFont,
  queryAndMatchLocalFonts,
} from './localFonts.js';

describe('parseLocalFontStyle', () => {
  it('parses hyphenated, spaced, and italic font styles accurately', () => {
    expect(parseLocalFontStyle('Regular')).toEqual({ weight: 400, style: 'normal' });
    expect(parseLocalFontStyle('Semi-Bold')).toEqual({ weight: 600, style: 'normal' });
    expect(parseLocalFontStyle('Extra-Bold Italic')).toEqual({ weight: 800, style: 'italic' });
    expect(parseLocalFontStyle('Ultra Light')).toEqual({ weight: 200, style: 'normal' });
    expect(parseLocalFontStyle('Ultra Bold')).toEqual({ weight: 800, style: 'normal' });
    expect(parseLocalFontStyle('Demi Bold Oblique')).toEqual({ weight: 600, style: 'italic' });
    expect(parseLocalFontStyle('Thin')).toEqual({ weight: 100, style: 'normal' });
    expect(parseLocalFontStyle('Book')).toEqual({ weight: 400, style: 'normal' });
    expect(parseLocalFontStyle('Black Italic')).toEqual({ weight: 900, style: 'italic' });
    expect(parseLocalFontStyle('600')).toEqual({ weight: 600, style: 'normal' });
  });
});

describe('matchLocalFont (RULES.md)', () => {
  it('prefers exact .postscriptName match before .family matches', () => {
    const fonts = [
      { postscriptName: 'MarkerFelt-Thin', family: 'Marker Felt', style: 'Thin', fullName: 'Marker Felt Thin' },
      { postscriptName: 'MarkerFelt-Wide', family: 'Marker Felt', style: 'Wide', fullName: 'Marker Felt Wide' },
    ];
    const hit = matchLocalFont({ family: 'MarkerFelt-Wide', weight: 400, style: 'normal' }, fonts);
    expect(hit).not.toBeNull();
    expect(hit.matchedBy).toBe('postscriptName');
    expect(hit.match.postscriptName).toBe('MarkerFelt-Wide');
    expect(hit.substituted).toBe(false);
  });

  it('flags weight/style substitution when falling back to another variant', () => {
    const fonts = [
      { postscriptName: 'Optima-Regular', family: 'Optima', style: 'Regular', fullName: 'Optima Regular' },
    ];
    const hit = matchLocalFont({ family: 'Optima', weight: 700, style: 'normal' }, fonts);
    expect(hit).not.toBeNull();
    expect(hit.matchedBy).toBe('family');
    expect(hit.substituted).toBe(true);
    expect(hit.matchedStyle).toBe('Regular');
  });
});

describe('bufferToFontObject', () => {
  it('detects woff2/ttf/otf and rejects .ttc collections cleanly', () => {
    const face = { family: 'Optima', weight: 400, style: 'normal' };
    const ttf = new Uint8Array([0x00, 0x01, 0x00, 0x00, 1, 2, 3, 4]);
    const obj = bufferToFontObject(ttf, face, 'Optima.ttf', 'upload');
    expect(obj.mimeType).toBe('font/truetype');
    expect(obj.cssFormat).toBe('truetype');
    expect(obj.source).toBe('upload');

    const ttc = new Uint8Array([0x74, 0x74, 0x63, 0x66, 0, 1, 0, 0]);
    expect(() => bufferToFontObject(ttc, face, 'Optima.ttc', 'local')).toThrow(/TrueType Collections/);
  });
});

describe('queryAndMatchLocalFonts', () => {
  it('skips querying when allowPrompt is false and permission is still prompt', async () => {
    const queryLocalFonts = vi.fn();
    const permissions = { query: vi.fn().mockResolvedValue({ state: 'prompt' }) };
    const res = await queryAndMatchLocalFonts([{ family: 'Optima', weight: 400, style: 'normal' }], {
      allowPrompt: false,
      queryLocalFonts,
      permissions,
    });
    expect(res.status).toBe('prompt');
    expect(queryLocalFonts).not.toHaveBeenCalled();
  });

  it('skips querying and returns prompt when allowPrompt is false without permissions.query', async () => {
    const queryLocalFonts = vi.fn();
    const res = await queryAndMatchLocalFonts([{ family: 'Optima', weight: 400, style: 'normal' }], {
      allowPrompt: false,
      queryLocalFonts,
      permissions: null,
    });
    expect(res.status).toBe('prompt');
    expect(res.resolved.size).toBe(0);
    expect(queryLocalFonts).not.toHaveBeenCalled();
  });

  it('returns error instead of notfound on non-TTC blob read failures', async () => {
    const queryLocalFonts = vi.fn().mockResolvedValue([
      {
        postscriptName: 'Optima-Regular',
        family: 'Optima',
        style: 'Regular',
        fullName: 'Optima Regular',
        blob: vi.fn().mockRejectedValue(new Error('disk read failed')),
      },
    ]);
    const res = await queryAndMatchLocalFonts([{ family: 'Optima', weight: 400, style: 'normal' }], {
      allowPrompt: true,
      queryLocalFonts,
    });
    expect(res.status).toBe('error');
    expect(res.ttcRejected).toBe(false);
    expect(res.resolved.size).toBe(0);
  });

  it('classifies NotAllowedError as denied and SecurityError as prompt', async () => {
    const notAllowed = new DOMException('Blocked', 'NotAllowedError');
    const r1 = await queryAndMatchLocalFonts([{ family: 'Optima', weight: 400, style: 'normal' }], {
      allowPrompt: true,
      queryLocalFonts: vi.fn().mockRejectedValue(notAllowed),
    });
    expect(r1.status).toBe('denied');

    const secErr = new DOMException('No gesture', 'SecurityError');
    const r2 = await queryAndMatchLocalFonts([{ family: 'Optima', weight: 400, style: 'normal' }], {
      allowPrompt: true,
      queryLocalFonts: vi.fn().mockRejectedValue(secErr),
    });
    expect(r2.status).toBe('prompt');
  });
});
