import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bytesToBase64 } from './base64.js';
import { faceKey } from './fontUtils.js';
import { parseXmlDocSafe } from './parseSvg.js';
import { runPipeline, finalizeSvgo } from './pipeline.js';

const SAMPLES_DIR = join(process.cwd(), 'public', 'samples');
const WOFF2_STUB = bytesToBase64(new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]));

function makeStubFont(face, source = 'fontsource') {
  return {
    family: face.family,
    weight: face.weight,
    style: face.style ?? 'normal',
    italic: face.style === 'italic' || face.style === 'oblique',
    weightExplicit: Boolean(face.weightExplicit),
    mimeType: 'font/woff2',
    cssFormat: 'woff2',
    base64: WOFF2_STUB,
    bytes: 8,
    source,
  };
}

describe('runPipeline across bundled samples', () => {
  it('resolves Inter weights 400, 600, and 700 on inter-headline.svg', async () => {
    const svg = readFileSync(join(SAMPLES_DIR, 'inter-headline.svg'), 'utf8');
    const requested = [];
    const res = await runPipeline(
      svg,
      { embed: true, svgo: false, strip: true, subset: false },
      {
        resolveCdnFace: async (face) => {
          requested.push(faceKey(face));
          return { status: 'ok', font: makeStubFont(face) };
        },
      },
    );

    expect(requested).toEqual(
      expect.arrayContaining(['Inter|700|normal', 'Inter|400|normal', 'Inter|600|normal']),
    );
    expect(res.embeddedCount).toBe(3);
    expect(res.anyMissing).toBe(false);
  });

  it('resolves Open Sans weights 400 and 700 via CSS inheritance on open-sans-list.svg', async () => {
    const svg = readFileSync(join(SAMPLES_DIR, 'open-sans-list.svg'), 'utf8');
    const requested = [];
    const res = await runPipeline(
      svg,
      { embed: true, svgo: false, strip: true, subset: false },
      {
        resolveCdnFace: async (face) => {
          requested.push(faceKey(face));
          return { status: 'ok', font: makeStubFont(face) };
        },
      },
    );

    expect(requested).toEqual(
      expect.arrayContaining(['Open Sans|400|normal', 'Open Sans|700|normal']),
    );
    expect(res.embeddedCount).toBe(2);
    expect(res.anyMissing).toBe(false);
  });

  it('strips deprecated <font> and resolves Roboto-Bold + Roboto-Regular on roboto-card.svg', async () => {
    const svg = readFileSync(join(SAMPLES_DIR, 'roboto-card.svg'), 'utf8');
    const requested = [];
    const res = await runPipeline(
      svg,
      { embed: true, svgo: false, strip: true, subset: false },
      {
        resolveCdnFace: async (face) => {
          requested.push(face.family);
          return { status: 'ok', font: makeStubFont(face) };
        },
      },
    );

    expect(res.strippedBytes).toBeGreaterThan(0);
    expect(res.svg).not.toContain('<font ');
    expect(requested).toEqual(expect.arrayContaining(['Roboto-Bold', 'Roboto-Regular']));
    expect(res.anyMissing).toBe(false);
  });

  it('resolves Lato-Bold + Lato-Regular on lato-mixed.svg', async () => {
    const svg = readFileSync(join(SAMPLES_DIR, 'lato-mixed.svg'), 'utf8');
    const requested = [];
    const res = await runPipeline(
      svg,
      { embed: true, svgo: false, strip: true, subset: false },
      {
        resolveCdnFace: async (face) => {
          requested.push(face.family);
          return { status: 'ok', font: makeStubFont(face) };
        },
      },
    );

    expect(requested).toEqual(expect.arrayContaining(['Lato-Bold', 'Lato-Regular']));
    expect(res.embeddedCount).toBe(2);
    expect(res.anyMissing).toBe(false);
  });

  it('requests only primary family faces (not fallbacks) on helvetica-neue-report.svg and optima-quote.svg', async () => {
    for (const [file, expectedFamily, unexpected] of [
      ['helvetica-neue-report.svg', 'Helvetica Neue', ['Helvetica']],
      ['optima-quote.svg', 'Optima', ['Optima Nova', 'URW Classico']],
    ]) {
      const svg = readFileSync(join(SAMPLES_DIR, file), 'utf8');
      const requested = [];
      const res = await runPipeline(
        svg,
        { embed: true, svgo: false, strip: true, subset: false },
        {
          resolveCdnFace: async (face) => {
            requested.push(face.family);
            return { status: 'not_found' };
          },
        },
      );

      expect(requested.every((f) => f === expectedFamily)).toBe(true);
      for (const bad of unexpected) expect(requested).not.toContain(bad);
      expect(res.anyMissing).toBe(true);
      expect(res.missingFaces.map((f) => f.weight)).toEqual(expect.arrayContaining([700, 400]));
    }
  });

  it('keeps Inter text and all three embedded weights through SVGO and re-import', async () => {
    const svg = readFileSync(join(SAMPLES_DIR, 'inter-headline.svg'), 'utf8');
    // Distinct payloads make a swap between weights observable.
    const payload = (weight) => bytesToBase64(new TextEncoder().encode(`wOF2-${weight}`));
    const resolveCdnFace = vi.fn(async (face) => ({
      status: 'ok',
      font: { ...makeStubFont(face), base64: payload(face.weight) },
    }));
    const opts = { embed: true, svgo: true, strip: true, subset: false };
    const optimized = await runPipeline(svg, opts, { resolveCdnFace });
    expect(optimized.svgoOk).toBe(true);
    expect(optimized.svg).not.toBe(optimized.preSvgoSvg);

    const text = (doc) => Array.from(doc.querySelectorAll('text'), (node) => node.textContent);
    const original = parseXmlDocSafe(svg);
    const output = parseXmlDocSafe(optimized.svg);
    expect(output.querySelector('parsererror')).toBeNull();
    expect(output.documentElement.getAttribute('viewBox')).toBe('0 0 480 220');
    expect(text(output)).toEqual(text(original));
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(Array.from(output.querySelectorAll('style'), (node) => node.textContent).join('\n'));
    const css = Array.from(sheet.cssRules);
    // Each text element in this sample has one matching class rule.
    const weights = Array.from(output.querySelectorAll('text'), (node) => {
      const match = css.find((rule) => rule.type === CSSRule.STYLE_RULE && node.matches(rule.selectorText));
      return match?.style.getPropertyValue('font-weight');
    });
    expect(weights).toEqual(['600', '700', '700', '400']);

    const rules = css.filter((rule) => rule.type === CSSRule.FONT_FACE_RULE);
    expect(rules).toHaveLength(3);
    for (const weight of [400, 600, 700]) {
      const rule = rules.find(({ style }) => style.getPropertyValue('font-weight') === String(weight));
      expect(rule, `missing Inter weight ${weight}`).toBeDefined();
      const src = rule.style.getPropertyValue('src');
      expect(src.match(/data:font\/woff2;base64,[A-Za-z0-9+/=]+/g)).toEqual([
        `data:font/woff2;base64,${payload(weight)}`,
      ]);
    }

    resolveCdnFace.mockClear();
    const imported = await runPipeline(optimized.svg, { ...opts, svgo: false }, { resolveCdnFace });
    expect(resolveCdnFace).not.toHaveBeenCalled();
    expect(imported.faces.map(({ face }) => faceKey(face)).sort()).toEqual([
      'Inter|400|normal', 'Inter|600|normal', 'Inter|700|normal',
    ]);
    expect(imported.alreadyEmbeddedCount).toBe(3);
    expect(imported.svg).toBe(optimized.svg);
  });

  it('is idempotent when re-processing an already-embedded SVG', async () => {
    const svg = readFileSync(join(SAMPLES_DIR, 'inter-headline.svg'), 'utf8');
    const resolveCdnFace = vi.fn(async (face) => ({ status: 'ok', font: makeStubFont(face) }));

    const first = await runPipeline(
      svg,
      { embed: true, svgo: false, strip: true, subset: false },
      { resolveCdnFace },
    );
    expect(first.embeddedCount).toBe(3);

    resolveCdnFace.mockClear();
    const second = await runPipeline(
      first.svg,
      { embed: true, svgo: false, strip: true, subset: false },
      { resolveCdnFace },
    );

    expect(resolveCdnFace).not.toHaveBeenCalled();
    expect(second.alreadyEmbeddedCount).toBe(3);
    expect(second.embeddedCount).toBe(0);
    expect(second.svg).toBe(first.svg);
  });

  it('does not cache transient CDN errors and keeps local fallback + SVGO working', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40">
      <text font-family="Inter">Hi</text>
      <text font-family="Optima">Sys</text>
    </svg>`;
    const fontCache = new Map();
    let callCount = 0;

    const first = await runPipeline(
      svg,
      { embed: true, svgo: true, strip: true, subset: false },
      {
        fontCache,
        resolveCdnFace: async (face) => {
          callCount++;
          if (face.family === 'Inter') return { status: 'error', error: new Error('offline') };
          return { status: 'not_found' };
        },
        resolveLocalFonts: async (faces) => {
          const resolved = new Map();
          const opt = faces.find((f) => f.family === 'Optima');
          if (opt) resolved.set(faceKey(opt), makeStubFont(opt, 'local'));
          return { resolved, status: 'found' };
        },
      },
    );

    expect(first.anyNetworkError).toBe(true);
    expect(first.anyLocalFont).toBe(true);
    expect(first.embeddedCount).toBe(1); // Optima embedded locally
    expect(fontCache.has('Inter|400|normal')).toBe(false); // Transient error evicted
    expect(fontCache.has('Optima|400|normal')).toBe(true); // Stable 404 cached

    // Retry with CDN back online succeeds for Inter
    const retry = await runPipeline(
      svg,
      { embed: true, svgo: false, strip: true, subset: false },
      {
        fontCache,
        resolveCdnFace: async (face) => {
          callCount++;
          if (face.family === 'Inter') return { status: 'ok', font: makeStubFont(face) };
          return { status: 'not_found' };
        },
      },
    );

    expect(callCount).toBe(3); // 2 on first run + 1 retry for Inter (Optima was cached miss)
    expect(retry.anyNetworkError).toBe(false);
    expect(retry.embeddedCount).toBe(1);
  });

  it('does not poison shared fontCache when an aborted run races with a new run (P0-1)', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Inter">Hi</text></svg>`;
    const fontCache = new Map();
    let resolveDeferred;
    const resolveCdnFace = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    const acA = new AbortController();
    const acB = new AbortController();

    const runA = runPipeline(
      svg,
      { embed: true, svgo: false, strip: false, subset: false },
      { fontCache, signal: acA.signal, resolveCdnFace },
    ).catch((err) => ({ rejected: err }));

    acA.abort();
    const runB = runPipeline(
      svg,
      { embed: true, svgo: false, strip: false, subset: false },
      { fontCache, signal: acB.signal, resolveCdnFace },
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(resolveCdnFace).toHaveBeenCalledTimes(1);

    resolveDeferred({
      status: 'ok',
      font: makeStubFont({ family: 'Inter', weight: 400, style: 'normal' }),
    });

    const settledA = await runA;
    expect(settledA.rejected?.name).toBe('AbortError');

    const resB = await runB;
    expect(resB.anyNetworkError).toBe(false);
    expect(resB.embeddedCount).toBe(1);
    expect(resolveCdnFace).toHaveBeenCalledTimes(1);
  });

  it('exposes preSvgoSvg, preSvgoLines, preSvgoBytes, and outputBytes', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Inter">Hi</text></svg>`;
    const res = await runPipeline(
      svg,
      { embed: true, svgo: true, strip: false, subset: false },
      {
        resolveCdnFace: async (face) => ({ status: 'ok', font: makeStubFont(face) }),
        optimizeSvg: async (s) => s.replace('>Hi<', '>H<'),
      },
    );

    expect(res.preSvgoSvg).toContain('@font-face');
    expect(res.preSvgoSvg).toContain('>Hi<');
    expect(res.svg).toContain('>H<');
    expect(res.preSvgoBytes).toBe(new TextEncoder().encode(res.preSvgoSvg).byteLength);
    expect(res.outputBytes).toBe(new TextEncoder().encode(res.svg).byteLength);
    expect(res.outputBytes).toBeLessThan(res.preSvgoBytes);
    expect(res.preSvgoLines.length).toBeLessThan(res.lines.length);
    expect(res.svgoOk).toBe(true);
  });

  it('is idempotent on PostScript alias and oblique faces using real resolveFontsourceFace', async () => {
    const woff2Bytes = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 1, 2, 3, 4]);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => woff2Bytes.buffer.slice(0),
    }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg">
        <text font-family="Inter-Bold">Hi</text>
        <text font-family="Inter" font-style="oblique">Hi</text>
      </svg>`;
      const opts = { embed: true, svgo: false, strip: false, subset: false };

      const first = await runPipeline(svg, opts);
      expect(first.embeddedCount).toBe(2);
      expect((first.svg.match(/@font-face/g) ?? []).length).toBe(2);

      fetchMock.mockClear();
      const second = await runPipeline(first.svg, opts);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(second.alreadyEmbeddedCount).toBe(2);
      expect(second.embeddedCount).toBe(0);
      expect((second.svg.match(/@font-face/g) ?? []).length).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('recognizes legacy embedded PostScript alias exports with inferred weight on reprocess', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>@font-face{font-family:'Inter-Bold';font-weight:700;src:url(data:font/woff2;base64,${WOFF2_STUB}) format('woff2');}</style>
      <text font-family="Inter-Bold">Hi</text>
    </svg>`;
    const resolveCdnFace = vi.fn();
    const res = await runPipeline(
      svg,
      { embed: true, svgo: false, strip: false, subset: false },
      { resolveCdnFace },
    );

    expect(resolveCdnFace).not.toHaveBeenCalled();
    expect(res.alreadyEmbeddedCount).toBe(1);
    expect(res.embeddedCount).toBe(0);
    expect(res.anyMissing).toBe(false);
  });

  it('rejects with AbortError when resolver returns status: aborted instead of reporting missing font', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Inter">Hi</text></svg>`;
    const fontCache = new Map();
    const resolveLocalFonts = vi.fn();

    await expect(
      runPipeline(
        svg,
        { embed: true, svgo: false, strip: false, subset: false },
        {
          fontCache,
          resolveCdnFace: async () => ({ status: 'aborted' }),
          resolveLocalFonts,
        },
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(resolveLocalFonts).not.toHaveBeenCalled();
    expect(fontCache.size).toBe(0);
  });

  it('finalizeSvgo handles disabled, success, and non-abort error fallback', async () => {
    const base = {
      svg: '<svg xmlns="http://www.w3.org/2000/svg"><text>Hi</text></svg>',
      outputBytes: 63,
      lines: ['Embedded 1 face'],
    };

    const disabled = await finalizeSvgo(base, { svgo: false });
    expect(disabled.svgoOk).toBe(false);
    expect(disabled.svg).toBe(base.svg);
    expect(disabled.lines).toEqual(base.lines);

    const ok = await finalizeSvgo(base, {
      svgo: true,
      optimizeSvg: async (s) => s.replace('>Hi<', '>H<'),
    });
    expect(ok.svgoOk).toBe(true);
    expect(ok.svg).toContain('>H<');
    expect(ok.outputBytes).toBe(new TextEncoder().encode(ok.svg).byteLength);
    expect(ok.lines.at(-1)).toMatch(/^SVGO: 63 → \d+ bytes\.$/);

    const failed = await finalizeSvgo(base, {
      svgo: true,
      optimizeSvg: async () => {
        throw new Error('svgo boom');
      },
    });
    expect(failed.svgoOk).toBe(false);
    expect(failed.svg).toBe(base.svg);
    expect(failed.outputBytes).toBe(63);
    expect(failed.lines.at(-1)).toBe('SVGO failed: svgo boom');
  });
});
