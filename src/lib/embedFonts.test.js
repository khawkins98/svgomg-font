import { describe, it, expect } from 'vitest';
import { embedFontFaces } from './embedFonts.js';

const MOCK_FONT = {
  family: 'Inter',
  weight: 700,
  style: 'normal',
  mimeType: 'font/woff2',
  cssFormat: 'woff2',
  base64: 'd09GMg==',
};

describe('embedFontFaces', () => {
  it('returns svgText unchanged when fonts list is empty', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>Hi</text></svg>`;
    expect(embedFontFaces(svg, [])).toBe(svg);
  });

  it('inserts into existing <style><![CDATA[...]]></style> including leading whitespace', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style type="text/css">\n  <![CDATA[\n  .a{fill:red}\n  ]]></style><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    expect(out).toMatch(
      /<!\[CDATA\[\s*@font-face\{font-family:'Inter';font-style:normal;font-weight:700;src:url\(data:font\/woff2;base64,d09GMg==\) format\('woff2'\);\}\.a\{fill:red\}/,
    );
    // Keep original CDATA wrapper intact without double-wrapping
    expect(out.match(/<!\[CDATA\[/g)).toHaveLength(1);
  });

  it('expands self-closing <style/> inside <svg> safely', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style/><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    expect(out).toMatch(/<style>@font-face\{.*?\}<\/style><text>/);
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelector('style')?.textContent).toContain('@font-face');
  });

  it('inserts <style> inside self-closing <svg/>', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    expect(out).toMatch(/<svg[^>]*><style>@font-face\{.*?\}<\/style><\/svg>/);
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
  });

  it('skips XML comments and restrictive media="print" style blocks', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><!-- <style></style> --><style media="print">.p{}</style><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    expect(out).toContain('<!-- <style></style> -->');
    expect(out).toMatch(/<style media="print">\.p\{\}<\/style>/);
    expect(out).toMatch(/<svg[^>]*><style>@font-face/);
  });

  it('places @font-face after leading @charset and @import rules', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style>@charset "utf-8";\n@import url("https://example.com/a;b.css");\n.a{fill:#000}</style></svg>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    const idxImport = out.indexOf('@import');
    const idxFace = out.indexOf('@font-face');
    expect(idxImport).toBeGreaterThan(-1);
    expect(idxFace).toBeGreaterThan(idxImport);
  });

  it('skips a preceding self-closing <style/> and embeds into the following paired <style>', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style/><style>.a{fill:red}</style><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    expect(out).toMatch(/<style\/><style>@font-face\{.*?\}\.a\{fill:red\}<\/style>/);
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelectorAll('style')[1]?.textContent).toContain('@font-face');
  });

  it('escapes $, backslash, single quotes, and XML characters safely', () => {
    const trickyFont = {
      ...MOCK_FONT,
      family: "Foo$&$$$1'Bar\\&Baz]]>",
    };
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red}</style><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [trickyFont]);
    // Must not trigger String.prototype.replace $& expansion or XML parsererror
    expect(out).not.toContain("<style>.a{fill:red}</style><style>");
    expect(out).toContain("Foo$&amp;$$$1\\'Bar\\\\&amp;Baz]]\\3e ");
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
  });

  it('embeds inside style body when opening <style> attributes contain a quoted >', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style data-note="a>b">.a{fill:red}</style><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    expect(out).toMatch(
      /<style data-note="a>b">@font-face\{font-family:'Inter';font-style:normal;font-weight:700;[^}]*\}\.a\{fill:red\}<\/style>/,
    );
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml');
    expect(doc.querySelector('parsererror')).toBeNull();
  });

  it('skips media="screen" <style> and inserts a separate unconditional <style>', () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><style media="screen">.s{}</style><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [MOCK_FONT]);
    expect(out).toContain('<style media="screen">.s{}</style>');
    expect(out).toMatch(/<svg[^>]*><style>@font-face\{.*?\}<\/style><style media="screen">/);
  });

  it('prefers cssWeight and cssStyle descriptors when provided', () => {
    const aliasFont = {
      ...MOCK_FONT,
      family: 'Inter-Bold',
      weight: 700,
      style: 'normal',
      cssWeight: 400,
      cssStyle: 'oblique',
    };
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><text>Hi</text></svg>`;
    const out = embedFontFaces(svg, [aliasFont]);
    expect(out).toContain("font-family:'Inter-Bold';font-style:oblique;font-weight:400;");
  });
});
