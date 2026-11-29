import { describe, it, expect, vi } from 'vitest';
import { embedFontFaces } from './embedFonts.js';
import { svgoPass } from './optimize.js';

describe('svgoPass (RULES.md)', () => {
  it('preserves embedded @font-face rules and base64 payloads without console warnings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const payload = 'd09GMgABAAAAAAFcAA0AAAAABlAAAAEQAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
      const svg = embedFontFaces(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80">
          <style>.title { font-family: 'Inter'; font-size: 20px; fill: #111; }</style>
          <text x="10" y="40" class="title">Hello World</text>
        </svg>`,
        [
          {
            family: 'Inter',
            weight: 400,
            style: 'normal',
            mimeType: 'font/woff2',
            cssFormat: 'woff2',
            base64: payload,
          },
        ],
      );

      const optimized = await svgoPass(svg);
      expect(optimized).toContain('@font-face');
      expect(optimized).toContain(`data:font/woff2;base64,${payload}`);
      expect(optimized).toContain('viewBox="0 0 200 80"');
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});
