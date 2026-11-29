import { describe, it, expect } from 'vitest';
import {
  extractFontFamilies,
  extractFontFaces,
  extractEmbeddedFontFaces,
  hasDeprecatedSvgFonts,
  stripDeprecatedSvgFonts,
} from './parseSvg.js';

describe('extractFontFamilies', () => {
  it('finds families in inline attributes', () => {
    const svg = `<svg><text font-family="Roboto">Hi</text></svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Roboto']);
  });

  it('finds families in <style> blocks', () => {
    const svg = `<svg><style>.a { font-family: Inter; }</style><text class="a">Hi</text></svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Inter']);
  });

  // LEARNINGS.md: minified CSS with `{}` boundaries used to be captured as one
  // giant family name. The `{}` characters must be in the negated set.
  it('stops at rule boundaries in compact CSS (LEARNINGS.md)', () => {
    const svg = `<svg><style>.l{font-family:Roboto-Bold}.m{font-family:Roboto-Regular}.n{fill:#2d2d2d}</style></svg>`;
    const families = extractFontFamilies(svg);
    expect(families).toContain('Roboto-Bold');
    expect(families).toContain('Roboto-Regular');
    // Regression: must not swallow the rule boundary
    expect(families.some((f) => f.includes('}'))).toBe(false);
    expect(families.some((f) => f.includes('{'))).toBe(false);
  });

  it('splits comma-separated font stacks and drops generics', () => {
    const svg = `<svg><text font-family="Open Sans, Arial, sans-serif">Hi</text></svg>`;
    const families = extractFontFamilies(svg);
    expect(families).toContain('Open Sans');
    expect(families).toContain('Arial');
    expect(families).not.toContain('sans-serif');
  });

  it('handles quoted family names inside font-family attributes and stacks', () => {
    const svg = `<svg><text font-family="'Open Sans', Arial, sans-serif">Hi</text></svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Open Sans', 'Arial']);
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Open Sans', weight: 400, style: 'normal' },
    ]);
  });

  it('decodes XML entities like &apos; and &quot; in style attributes', () => {
    const svg = `<svg><text style="font-family:&apos;CourierNewPSMT&apos;, &quot;Open Sans&quot;; font-weight:700">Hi</text></svg>`;
    expect(extractFontFamilies(svg)).toEqual(['CourierNewPSMT', 'Open Sans']);
    expect(extractFontFaces(svg)).toEqual([
      { family: 'CourierNewPSMT', weight: 700, style: 'normal' },
    ]);
  });

  it('deduplicates repeated families', () => {
    const svg = `<svg>
      <text font-family="Roboto">a</text>
      <text font-family="Roboto">b</text>
    </svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Roboto']);
  });

  it('strips wrapping quotes from CSS values', () => {
    const svg = `<svg><style>.h { font-family: "Playfair Display"; }</style></svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Playfair Display']);
  });

  it('ignores XML comments, CSS comments, and existing @font-face rules', () => {
    const svg = `<svg>
      <!-- <text font-family="GhostComment">x</text> -->
      <style>
        /* .c { font-family: CssComment; } */
        @font-face { font-family: 'EmbeddedFace'; src: url(data:font/woff2;base64,AAA=); }
        .h { font-family: 'Inter'; }
      </style>
      <text class="h">Hi</text>
    </svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Inter']);
    expect(extractEmbeddedFontFaces(svg)).toEqual(new Set(['EmbeddedFace|400|normal']));
  });
});

describe('extractFontFaces', () => {
  it('captures family + weight from a style block', () => {
    const svg = `<svg><style>.h { font-family: Inter; font-weight: 700; }</style></svg>`;
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Inter', weight: 700, style: 'normal' },
    ]);
  });

  it('maps keyword weights to numeric', () => {
    const svg = `<svg><style>.b { font-family: Inter; font-weight: bold; }</style></svg>`;
    expect(extractFontFaces(svg)[0].weight).toBe(700);
  });

  it('handles Inkscape inline style with single-quoted font-family', () => {
    const svg = `<svg><text style="font-weight:bold;font-family:'Open Sans'">Hi</text></svg>`;
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Open Sans', weight: 700, style: 'normal' },
    ]);
  });

  it('handles single-quoted style attribute with double-quoted font-family', () => {
    const svg = `<svg><text style='font-family: "Helvetica Neue", Helvetica; font-weight: 700'>Hi</text></svg>`;
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Helvetica Neue', weight: 700, style: 'normal' },
    ]);
  });

  it('merges presentation attributes and inline style on the same element', () => {
    const svg = `<svg><text font-family="Inter" style="font-weight: 600">Hi</text></svg>`;
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Inter', weight: 600, style: 'normal' },
    ]);
  });

  it('resolves inherited CSS font-family + class font-weight across text elements', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: "Open Sans"; }
        .title { font-weight: 700; }
      </style>
      <text class="title">Heading</text>
      <text class="body">Body</text>
    </svg>`;
    const faces = extractFontFaces(svg);
    expect(faces).toContainEqual({ family: 'Open Sans', weight: 400, style: 'normal' });
    expect(faces).toContainEqual({ family: 'Open Sans', weight: 700, style: 'normal' });
  });

  it('parses CSS font shorthand declarations', () => {
    const svg = `<svg><text style="font: italic bold 14px/1.2 'Roboto', sans-serif">Hi</text></svg>`;
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Roboto', weight: 700, style: 'italic' },
    ]);
  });

  it('captures italic style from attributes', () => {
    const svg = `<svg><text font-family="Inter" font-style="italic">Hi</text></svg>`;
    expect(extractFontFaces(svg)[0].style).toBe('italic');
  });

  it('defaults missing weight to 400 and ignores invalid numeric weights like 0px', () => {
    const svg = `<svg><text font-family="Inter" font-weight="0px">Hi</text></svg>`;
    expect(extractFontFaces(svg)[0].weight).toBe(400);
  });

  it('deduplicates the same face across sources', () => {
    const svg = `<svg>
      <style>.a { font-family: Inter; font-weight: 700; }</style>
      <text font-family="Inter" font-weight="700">Hi</text>
    </svg>`;
    expect(extractFontFaces(svg)).toHaveLength(1);
  });
});

describe('deprecated <font> block handling', () => {
  it('detects a <font> block', () => {
    const svg = `<svg><font id="fnt"><font-face font-family="X"/><glyph unicode="a" d="M0,0"/></font></svg>`;
    expect(hasDeprecatedSvgFonts(svg)).toBe(true);
  });

  it('detects self-closing <font/> and ignores XML comments', () => {
    expect(hasDeprecatedSvgFonts('<svg><font/></svg>')).toBe(true);
    expect(hasDeprecatedSvgFonts('<svg><!-- <font id="c"/> --></svg>')).toBe(false);
  });

  it('does not confuse font-family attributes for <font> blocks', () => {
    const svg = `<svg><text font-family="Roboto">Hi</text></svg>`;
    expect(hasDeprecatedSvgFonts(svg)).toBe(false);
  });

  it('strips <font>...</font> blocks whole', () => {
    const svg = `<svg><font id="x"><glyph/></font><text>keep</text></svg>`;
    const stripped = stripDeprecatedSvgFonts(svg);
    expect(stripped).not.toContain('<font');
    expect(stripped).toContain('keep');
  });

  it('preserves artwork between self-closing <font id="a"/> and paired <font id="b">', () => {
    const svg = `<svg><font id="a"/><text>KEEP ME</text><font id="b"><glyph/></font></svg>`;
    const stripped = stripDeprecatedSvgFonts(svg);
    expect(stripped).toBe(`<svg><text>KEEP ME</text></svg>`);
  });

  it('strips bare <font>, newline attributes, and self-closing <font/>', () => {
    expect(stripDeprecatedSvgFonts('<svg><font><glyph/></font><text>a</text></svg>')).toBe(
      '<svg><text>a</text></svg>',
    );
    expect(stripDeprecatedSvgFonts('<svg><font\nid="n"><glyph/></font><text>b</text></svg>')).toBe(
      '<svg><text>b</text></svg>',
    );
    expect(stripDeprecatedSvgFonts(`<svg><font/><text>keep</text></svg>`)).toBe(
      '<svg><text>keep</text></svg>',
    );
  });
});
