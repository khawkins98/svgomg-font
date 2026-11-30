import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  parseFamily,
  normalizePostScriptName,
  fetchFontAsBase64,
  resolveFontsourceFace,
} from './fetchFont.js';

describe('parseFamily', () => {
  it('parses a bare family name to weight 400 and flags it as inferred', () => {
    expect(parseFamily('Roboto')).toEqual({
      base: 'Roboto', weight: 400, italic: false, weightExplicit: false,
    });
  });

  it('parses hyphenated weight suffixes', () => {
    expect(parseFamily('Roboto-Bold')).toEqual({
      base: 'Roboto', weight: 700, italic: false, weightExplicit: true,
    });
    expect(parseFamily('OpenSans-SemiBold')).toEqual({
      base: 'OpenSans', weight: 600, italic: false, weightExplicit: true,
    });
  });

  it('parses space-separated and double-separated weight suffixes', () => {
    expect(parseFamily('Roboto Bold')).toEqual({
      base: 'Roboto', weight: 700, italic: false, weightExplicit: true,
    });
    expect(parseFamily('Roboto--Bold')).toEqual({
      base: 'Roboto', weight: 700, italic: false, weightExplicit: true,
    });
  });

  it('parses italic and combined weight+italic suffixes', () => {
    expect(parseFamily('Roboto-Italic')).toEqual({
      base: 'Roboto', weight: 400, italic: true, weightExplicit: false,
    });
    expect(parseFamily('Roboto-Bold-Italic')).toEqual({
      base: 'Roboto', weight: 700, italic: true, weightExplicit: true,
    });
    expect(parseFamily('Roboto-BoldItalic')).toEqual({
      base: 'Roboto', weight: 700, italic: true, weightExplicit: true,
    });
    expect(parseFamily('Inter-SemiBoldItalic')).toEqual({
      base: 'Inter', weight: 600, italic: true, weightExplicit: true,
    });
    expect(parseFamily('Arial-BoldItalicMT')).toEqual({
      base: 'Arial', weight: 700, italic: true, weightExplicit: true,
    });
    expect(parseFamily('Helvetica-ObliqueMT')).toEqual({
      base: 'Helvetica', weight: 400, italic: true, weightExplicit: false,
    });
  });

  // LEARNINGS.md: macOS PostScript names append PSMT/MT/PS; these must be
  // stripped before the weight-keyword lookup or "BoldMT" isn't recognised.
  it('strips PostScript suffixes before weight lookup (LEARNINGS.md)', () => {
    expect(parseFamily('Helvetica-BoldMT').weight).toBe(700);
    expect(parseFamily('Helvetica-BoldPS').weight).toBe(700);
    expect(parseFamily('Times-BoldPSMT').weight).toBe(700);
  });

  it('leaves unknown suffix tokens as part of the base', () => {
    expect(parseFamily('Roboto-Condensed').base).toBe('Roboto-Condensed');
    expect(parseFamily('Roboto-Condensed').weight).toBe(400);
  });
});

describe('normalizePostScriptName', () => {
  it('strips PSMT/MT/PS and splits CamelCase', () => {
    expect(normalizePostScriptName('CourierNewPSMT')).toBe('Courier New');
    expect(normalizePostScriptName('HelveticaNeue')).toBe('Helvetica Neue');
    expect(normalizePostScriptName('TimesNewRoman')).toBe('Times New Roman');
  });

  it('leaves already-clean names alone', () => {
    expect(normalizePostScriptName('Roboto')).toBe('Roboto');
  });
});

describe('fetchFontAsBase64 & resolveFontsourceFace', () => {
  const WOFF2_HEADER = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0xff, 0xff, 0xff, 0xff]);
  const HTML_404 = new TextEncoder().encode('<!doctype html><h1>404</h1>');

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns null / not_found on 404 responses', async () => {
    fetch.mockResolvedValue({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) });
    expect(await fetchFontAsBase64('Roboto-Bold')).toBeNull();
    expect((await resolveFontsourceFace('Roboto-Bold')).status).toBe('not_found');
  });

  it('returns status: error without throwing on network rejection or 503', async () => {
    fetch.mockRejectedValue(new Error('network down'));
    const netRes = await resolveFontsourceFace('Roboto');
    expect(netRes.status).toBe('error');
    expect(netRes.error.message).toBe('network down');

    fetch.mockResolvedValue({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) });
    const srvRes = await resolveFontsourceFace('Roboto');
    expect(srvRes.status).toBe('error');
  });

  // LEARNINGS.md: a 404 HTML page base64-encoded into a data: URI fails silently.
  // The magic-byte check catches it.
  it('rejects payloads without WOFF2 magic bytes (LEARNINGS.md)', async () => {
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => HTML_404.buffer,
    });
    expect(await fetchFontAsBase64('Roboto-Bold')).toBeNull();
  });

  it('accepts a valid WOFF2 payload and returns standardized FontAsset', async () => {
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => WOFF2_HEADER.buffer,
    });
    const result = await fetchFontAsBase64('Roboto-Bold');
    expect(result).not.toBeNull();
    expect(result.family).toBe('Roboto-Bold');
    expect(result.weight).toBe(700);
    expect(result.style).toBe('normal');
    expect(result.mimeType).toBe('font/woff2');
    expect(result.cssFormat).toBe('woff2');
    expect(result.base64).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(result.bytes).toBe(WOFF2_HEADER.length);
    expect(result.sourceUrl).toMatch(/roboto.*700.*normal\.woff2/);
  });

  it('uses explicit face weight and style for CSS-styled families', async () => {
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => WOFF2_HEADER.buffer,
    });
    const res = await resolveFontsourceFace({
      family: 'Inter',
      weight: 600,
      style: 'italic',
      weightExplicit: true,
    });
    expect(res.status).toBe('ok');
    expect(res.font.weight).toBe(600);
    expect(res.font.style).toBe('italic');
    expect(res.font.weightExplicit).toBe(true);
    expect(res.font.sourceUrl).toMatch(/inter\/files\/inter-latin-600-italic\.woff2/);
  });

  it('falls back to latin-ext when latin subset is missing', async () => {
    fetch
      .mockResolvedValueOnce({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })
      .mockResolvedValueOnce({ ok: true, status: 200, arrayBuffer: async () => WOFF2_HEADER.buffer });
    const result = await fetchFontAsBase64('Inter');
    expect(result).not.toBeNull();
    expect(result.sourceUrl).toContain('latin-ext');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('tries CamelCase slug fallback (OpenSans-SemiBold -> open-sans)', async () => {
    fetch
      .mockResolvedValueOnce({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })
      .mockResolvedValueOnce({ ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) })
      .mockResolvedValueOnce({ ok: true, status: 200, arrayBuffer: async () => WOFF2_HEADER.buffer });
    const res = await resolveFontsourceFace('OpenSans-SemiBold');
    expect(res.status).toBe('ok');
    expect(res.font.weight).toBe(600);
    expect(res.font.sourceUrl).toContain('@fontsource/open-sans/files/open-sans-latin-600-normal.woff2');
  });

  it('rejects unsafe path/query characters without hitting fetch', async () => {
    const res = await resolveFontsourceFace('../../evil?x=1#y');
    expect(res.status).toBe('not_found');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('returns status: aborted when AbortSignal is aborted, while keeping TimeoutError as error', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await resolveFontsourceFace('Roboto', { signal: preAborted.signal })).toEqual({
      status: 'aborted',
    });
    expect(fetch).not.toHaveBeenCalled();

    const inFlightAc = new AbortController();
    fetch.mockImplementationOnce(async () => {
      inFlightAc.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    expect(await resolveFontsourceFace('Roboto', { signal: inFlightAc.signal })).toEqual({
      status: 'aborted',
    });
    expect(fetch).toHaveBeenCalledTimes(1);

    const customAc = new AbortController();
    fetch.mockImplementationOnce(async () => {
      const reason = new Error('custom');
      customAc.abort(reason);
      throw reason;
    });
    expect(await resolveFontsourceFace('Roboto', { signal: customAc.signal })).toEqual({
      status: 'aborted',
    });

    const activeAc = new AbortController();
    fetch.mockRejectedValue(new DOMException('Timed out', 'TimeoutError'));
    const timeoutRes = await resolveFontsourceFace('Roboto', { signal: activeAc.signal });
    expect(timeoutRes.status).toBe('error');
    expect(timeoutRes.error.name).toBe('TimeoutError');
  });
});
