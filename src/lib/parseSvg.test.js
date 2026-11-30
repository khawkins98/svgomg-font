import { describe, it, expect } from 'vitest';
import {
  analyzeSvg,
  extractFontFamilies,
  extractFontFaces,
  extractFontFaceSpecs,
  extractEmbeddedFontFaces,
  extractSvgDimensions,
  extractUsedCodepointsFromDoc,
  hasDeprecatedSvgFonts,
  parseXmlDocSafe,
  scanCssTopLevel,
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

  it('keeps quoted /* ... */ intact and parses unquoted escaped commas like Foo\\,Bar', () => {
    const svg = `<svg>
      <style>
        /* .drop { font-family: Dropped; } */
        .keep { font-family: "Foo /* keep */", Foo\\,Bar, sans-serif; }
      </style>
    </svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Foo /* keep */', 'Foo,Bar']);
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

  it('does not emit a phantom 400 face when CSS font-family is overridden with font-weight on all rendered text', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: Lato; }
        .b { font-weight: 700; }
      </style>
      <text class="b">Hi</text>
    </svg>`;
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Lato', weight: 700, style: 'normal' },
    ]);
  });

  it('does not emit a phantom 400 face for wrapper <text> with only <tspan> children', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <text font-family="Lato"><tspan font-weight="700">Bold</tspan></text>
    </svg>`;
    expect(extractFontFaces(svg)).toEqual([
      { family: 'Lato', weight: 700, style: 'normal' },
    ]);
  });

  it('keeps 400 face for empty <text> without <tspan> and for mixed direct text + <tspan>', () => {
    const emptyTextSvg = `<svg xmlns="http://www.w3.org/2000/svg"><text font-family="Lato"/></svg>`;
    expect(extractFontFaces(emptyTextSvg)).toEqual([
      { family: 'Lato', weight: 400, style: 'normal' },
    ]);

    const mixedSvg = `<svg xmlns="http://www.w3.org/2000/svg">
      <text font-family="Lato"><tspan font-weight="700">Bold</tspan> regular</text>
    </svg>`;
    const faces = extractFontFaces(mixedSvg);
    expect(faces).toContainEqual({ family: 'Lato', weight: 400, style: 'normal' });
    expect(faces).toContainEqual({ family: 'Lato', weight: 700, style: 'normal' });
    expect(faces).toHaveLength(2);
  });

  it('handles self-closing <style/> before paired <style> and <font-face> without swallowing markup', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style/>
      <font-face font-family="LegacyFace"/>
      <text font-family="KeepTag">Tag</text>
      <style>.a { font-family: Inter; font-weight: 700; }</style>
      <text class="a">Hi</text>
      <font id="f"><glyph/></font>
    </svg>`;
    expect(extractFontFamilies(svg)).toEqual(['Inter', 'KeepTag']);
    const faces = extractFontFaces(svg);
    expect(faces).toContainEqual({ family: 'Inter', weight: 700, style: 'normal' });
    expect(faces).toContainEqual({ family: 'KeepTag', weight: 400, style: 'normal' });
    expect(faces.some((f) => f.family === 'LegacyFace')).toBe(false);
  });

  it('resolves child <a> inside <text> without emitting a phantom 400 on <text>', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <text font-family="F"><a font-family="F" font-weight="700">X</a></text>
    </svg>`;
    expect(extractFontFaces(svg)).toEqual([{ family: 'F', weight: 700, style: 'normal' }]);
  });

  it('preserves both base and @media print faces while letting inline styles beat normal conditional rules', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: F; font-weight: 400; }
        @media print { text { font-weight: 700; } }
      </style>
      <text>Hi</text>
    </svg>`;
    const faces = extractFontFaces(svg);
    expect(faces).toContainEqual({ family: 'F', weight: 400, style: 'normal' });
    expect(faces).toContainEqual({ family: 'F', weight: 700, style: 'normal' });
    expect(faces).toHaveLength(2);

    const inlineWins = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: F; font-weight: 400; }
        @media print { text { font-weight: 700; } }
      </style>
      <text style="font-weight: 500">Hi</text>
    </svg>`;
    expect(extractFontFaces(inlineWins)).toEqual([{ family: 'F', weight: 500, style: 'normal' }]);

    const mediaAttrSvg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>text { font-family: F; font-weight: 400; }</style>
      <style media="screen">text { font-weight: 600; }</style>
      <text>Hi</text>
    </svg>`;
    const mediaFaces = extractFontFaces(mediaAttrSvg);
    expect(mediaFaces).toContainEqual({ family: 'F', weight: 400, style: 'normal' });
    expect(mediaFaces).toContainEqual({ family: 'F', weight: 600, style: 'normal' });
  });

  it('enforces !important cascade priority over later normal rules and normal inline styles', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: F; font-weight: 700 !important; }
        .x { font-weight: 400; }
      </style>
      <text class="x" style="font-weight: 400">Hi</text>
    </svg>`;
    expect(extractFontFaces(svg)).toEqual([{ family: 'F', weight: 700, style: 'normal' }]);

    const inlineImportant = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>text { font-family: F; font-weight: 700 !important; }</style>
      <text style="font-weight: 300 !important">Hi</text>
    </svg>`;
    expect(extractFontFaces(inlineImportant)).toEqual([{ family: 'F', weight: 300, style: 'normal' }]);
  });

  it('propagates @media on ancestor <g> and keeps @layer unconditional', () => {
    const ancestorMediaSvg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: F; }
        @media print { .wrap { font-weight: 700; } }
      </style>
      <g class="wrap"><text>Hi</text></g>
    </svg>`;
    const faces = extractFontFaces(ancestorMediaSvg);
    expect(faces).toContainEqual({ family: 'F', weight: 400, style: 'normal' });
    expect(faces).toContainEqual({ family: 'F', weight: 700, style: 'normal' });
    expect(faces).toHaveLength(2);

    const layerSvg = `<svg xmlns="http://www.w3.org/2000/svg">
      <style>
        text { font-family: F; font-weight: 400; }
        @layer overrides { text { font-weight: 700; } }
      </style>
      <text>Hi</text>
    </svg>`;
    expect(extractFontFaces(layerSvg)).toEqual([{ family: 'F', weight: 700, style: 'normal' }]);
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

  it('preserves markup between <font-face> and a later <font> block', () => {
    const svg = `<svg><font-face font-family="X"/><text>keep</text><font id="f"><glyph/></font></svg>`;
    expect(stripDeprecatedSvgFonts(svg)).toBe(`<svg><font-face font-family="X"/><text>keep</text></svg>`);
  });
});

describe('scanCssTopLevel', () => {
  it('handles quotes, backslash escapes, parentheses, and brace depths', () => {
    const res = scanCssTopLevel(`"a\\"b,c", 'd,e', f`, { splitChar: ',' });
    expect(res.chunks).toEqual([`"a\\"b,c"`, ` 'd,e'`, ` f`]);

    const decls = scanCssTopLevel(`src:url(data:font/woff2;base64,AAA=);font-weight:700`, {
      splitChar: ';',
      trackParens: true,
    });
    expect(decls.chunks).toEqual([`src:url(data:font/woff2;base64,AAA=)`, `font-weight:700`]);

    const block = scanCssTopLevel(`.nested{color:red}}.after{}`, {
      stopChars: '}',
      trackBraces: true,
      initialBraceDepth: 1,
    });
    expect(block.slice).toBe(`.nested{color:red}`);
    expect(block.stopChar).toBe('}');

    const unquotedEscape = scanCssTopLevel(`Foo\\,Bar, Baz`, { splitChar: ',' });
    expect(unquotedEscape.chunks).toEqual([`Foo\\,Bar`, ` Baz`]);

    const withComments = scanCssTopLevel(`@import /*;*/ url("a;b"); .x{}`, {
      stopChars: ';',
      trackParens: true,
      skipComments: true,
    });
    expect(withComments.slice).toBe(`@import /*;*/ url("a;b")`);
    expect(withComments.stopChar).toBe(';');
  });
});

describe('extractSvgDimensions', () => {
  it('parses viewBox and px width/height without DOMParser, ignoring percentages', () => {
    expect(extractSvgDimensions(`<svg viewBox="0 0 400 220"></svg>`)).toEqual({
      width: 400,
      height: 220,
    });
    expect(
      extractSvgDimensions(
        `<?xml version="1.0"?><!-- lead --><!DOCTYPE svg><svg viewBox="-10, -20, 320, 180"/>`,
      ),
    ).toEqual({ width: 320, height: 180 });
    expect(extractSvgDimensions(`<svg width="200px" height="80px"></svg>`)).toEqual({
      width: 200,
      height: 80,
    });
    expect(extractSvgDimensions(`<svg width="100%" height="100%"></svg>`)).toEqual({
      width: null,
      height: null,
    });
    expect(extractSvgDimensions(`<svg width="100" height="50%"></svg>`)).toEqual({
      width: null,
      height: null,
    });
    expect(extractSvgDimensions(`<html><svg viewBox="0 0 50 50"></svg></html>`)).toEqual({
      width: null,
      height: null,
    });
  });

  it('extracts dimensions when given a parsed Document', () => {
    const doc = parseXmlDocSafe(`<svg xmlns="http://www.w3.org/2000/svg" width="150" height="90"/>`);
    expect(extractSvgDimensions('', doc)).toEqual({ width: 150, height: 90 });
  });

  it('converts absolute CSS length units and rejects malformed lengths or viewBox numbers', () => {
    expect(extractSvgDimensions(`<svg width="2in" height="96px"></svg>`)).toEqual({
      width: 192,
      height: 96,
    });
    expect(extractSvgDimensions(`<svg width="10px extra" height="96px"></svg>`)).toEqual({
      width: null,
      height: null,
    });
    expect(extractSvgDimensions(`<svg viewBox="bad 0 100 50"></svg>`)).toEqual({
      width: null,
      height: null,
    });
    const doc = parseXmlDocSafe(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="bad 0 100 50" width="2in" height="96px"/>`,
    );
    expect(extractSvgDimensions('', doc)).toEqual({ width: 192, height: 96 });
  });
});

describe('extractUsedCodepointsFromDoc', () => {
  it('returns null for invalid or non-SVG documents and includes case variants when requested', () => {
    expect(extractUsedCodepointsFromDoc(null)).toBeNull();
    expect(extractUsedCodepointsFromDoc(parseXmlDocSafe('<svg><broken'))).toBeNull();
    expect(extractUsedCodepointsFromDoc(parseXmlDocSafe('<html><text>é</text></html>'))).toBeNull();

    const doc = parseXmlDocSafe(`<svg xmlns="http://www.w3.org/2000/svg"><text>é</text></svg>`);
    const base = extractUsedCodepointsFromDoc(doc, false);
    expect(base.has('é'.codePointAt(0))).toBe(true);
    expect(base.has('É'.codePointAt(0))).toBe(false);

    const withVariants = extractUsedCodepointsFromDoc(doc, true);
    expect(withVariants.has('é'.codePointAt(0))).toBe(true);
    expect(withVariants.has('É'.codePointAt(0))).toBe(true);
  });

  it('computes locale-aware whole-run case variants for Turkish and Greek and skips <font>', () => {
    const trDoc = parseXmlDocSafe(
      `<svg xmlns="http://www.w3.org/2000/svg" xml:lang="tr"><text>i</text><font><text>İ</text></font></svg>`,
    );
    const trCps = extractUsedCodepointsFromDoc(trDoc, true);
    expect(trCps.has(0x0130)).toBe(true); // Turkish dotted capital İ

    const elDoc = parseXmlDocSafe(`<svg xmlns="http://www.w3.org/2000/svg"><text>ΟΣ</text></svg>`);
    const elCps = extractUsedCodepointsFromDoc(elDoc, true);
    expect(elCps.has(0x03c2)).toBe(true); // Greek final sigma ς

    const badLangDoc = parseXmlDocSafe(`<svg xmlns="http://www.w3.org/2000/svg" xml:lang="bad!!"><text>é</text></svg>`);
    expect(extractUsedCodepointsFromDoc(badLangDoc, true).has('É'.codePointAt(0))).toBe(true);
  });
});

describe('analyzeSvg', () => {
  it('computes validation, dimensions, families, faceSpecs, embeddedFaces, deprecated fonts, and codepoints', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 120">
      <style>
        @font-face { font-family: 'Inter'; font-weight: 400; src: url(data:font/woff2;base64,AAA=); }
        .h { font-family: 'Inter', Arial, sans-serif; font-weight: 700; text-transform: uppercase; }
      </style>
      <font id="old"><glyph/></font>
      <text class="h">Café</text>
    </svg>`;

    const info = analyzeSvg(svg);
    expect(info.valid).toBe(true);
    expect(info.dimensions).toEqual({ width: 300, height: 120 });
    expect(info.families).toEqual(['Inter', 'Arial']);
    expect(info.embeddedFaces).toEqual(new Set(['Inter|400|normal']));
    expect(info.faceSpecs).toEqual([
      { family: 'Inter', weight: 700, style: 'normal', weightExplicit: true },
    ]);
    expect(info.faceSpecs).toEqual(extractFontFaceSpecs(svg));
    expect(info.hasDeprecatedFonts).toBe(true);
    expect(info.codepoints).not.toBeNull();
    expect(info.codepoints.has('é'.codePointAt(0))).toBe(true);
    expect(info.codepoints.has('É'.codePointAt(0))).toBe(true);
  });

  it('handles self-closing <svg/> and flags malformed or non-SVG inputs', () => {
    const minimal = analyzeSvg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>`);
    expect(minimal.valid).toBe(true);
    expect(minimal.dimensions).toEqual({ width: 24, height: 24 });

    const broken = analyzeSvg(`<svg viewBox="0 0 10 10"><text>unclosed`);
    expect(broken.valid).toBe(false);
    expect(broken.codepoints).toBeNull();

    const html = analyzeSvg(`<html><body><text>Hi</text></body></html>`);
    expect(html.valid).toBe(false);
    expect(html.codepoints).toBeNull();
  });
});
