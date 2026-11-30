import { stripCssImportant, normalizeStyle, normalizeWeight, faceKey } from './fontUtils.js';

const GENERIC_FAMILIES = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-monospace',
  'ui-sans-serif',
  'ui-serif',
  'ui-rounded',
  'emoji',
  'math',
  'fangsong',
]);

const PAIRED_STYLE_RE =
  /<style\b((?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/style>/gi;

const DEPRECATED_FONT_MATCHER =
  /<!--[\s\S]*?-->|<font(?:\s+(?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*)?\s*\/\s*>|<font(?:\s+(?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*)?>[\s\S]*?<\/font>/gi;

const ENTITY_MAP = {
  quot: '"',
  apos: "'",
  amp: '&',
  lt: '<',
  gt: '>',
};

function isGenericFamily(name) {
  return GENERIC_FAMILIES.has(name.toLowerCase());
}

function stripXmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function decodeXmlEntities(str) {
  return str.replace(/&(quot|apos|amp|lt|gt|#\d+|#x[0-9a-f]+);/gi, (m, code) => {
    const lower = code.toLowerCase();
    if (ENTITY_MAP[lower]) return ENTITY_MAP[lower];
    if (lower.startsWith('#x')) {
      const cp = parseInt(lower.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (lower.startsWith('#')) {
      const cp = parseInt(lower.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return m;
  });
}

/**
 * Quote-, escape-, parenthesis-, and brace-aware CSS scanner.
 * Scans from `start` until a top-level `stopChars` match or end of string,
 * optionally splitting top-level occurrences of `splitChar` into `chunks`.
 *
 * @param {string} text
 * @param {{
 *   start?: number,
 *   splitChar?: string | null,
 *   stopChars?: string,
 *   trackParens?: boolean,
 *   trackBraces?: boolean,
 *   initialBraceDepth?: number,
 * }} [opts]
 * @returns {{chunks: string[] | null, slice: string, stopIndex: number, nextIndex: number, stopChar: string | null}}
 */
export function scanCssTopLevel(text, opts = {}) {
  const {
    start = 0,
    splitChar = null,
    stopChars = '',
    trackParens = false,
    trackBraces = false,
    initialBraceDepth = 0,
  } = opts;

  const chunks = splitChar != null ? [] : null;
  let chunkStart = start;
  let quote = null;
  let parenDepth = 0;
  let braceDepth = initialBraceDepth;
  let stopChar = null;
  let stopIndex = text.length;
  let nextIndex = text.length;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (trackParens) {
      if (ch === '(') {
        parenDepth++;
        continue;
      }
      if (ch === ')' && parenDepth > 0) {
        parenDepth--;
        continue;
      }
    }

    if (parenDepth === 0 && braceDepth === 0) {
      if (stopChars && stopChars.includes(ch)) {
        stopChar = ch;
        stopIndex = i;
        nextIndex = i + 1;
        break;
      }
      if (splitChar != null && ch === splitChar) {
        chunks.push(text.slice(chunkStart, i));
        chunkStart = i + 1;
        continue;
      }
    }

    if (trackBraces) {
      if (ch === '{') {
        braceDepth++;
      } else if (ch === '}' && braceDepth > 0) {
        braceDepth--;
        if (braceDepth === 0 && parenDepth === 0 && stopChars && stopChars.includes('}')) {
          stopChar = '}';
          stopIndex = i;
          nextIndex = i + 1;
          break;
        }
      }
    }
  }

  if (chunks) {
    chunks.push(text.slice(chunkStart, stopIndex));
  }

  return {
    chunks,
    slice: text.slice(start, stopIndex),
    stopIndex,
    nextIndex,
    stopChar,
  };
}

/**
 * Truncate a raw CSS font-family value at any unquoted rule/attribute boundary
 * (`{`, `}`, `;`, `<`, `>`), preserving the RULES.md `{}` guard.
 */
function truncateAtBoundary(raw) {
  return scanCssTopLevel(raw, { stopChars: '{};<>' }).slice;
}

/**
 * Parse a comma-separated CSS `font-family` list into clean, non-generic family names.
 * Handles outer/inner quotes, XML entities, `!important`, and `{}` boundaries.
 *
 * @param {string} raw
 * @returns {string[]}
 */
function parseFamilyList(raw) {
  if (!raw) return [];
  const decoded = decodeXmlEntities(String(raw));
  const bounded = stripCssImportant(truncateAtBoundary(decoded));
  if (!bounded) return [];

  const { chunks } = scanCssTopLevel(bounded, { splitChar: ',' });
  const out = [];
  for (const part of chunks) {
    let clean = part.trim();
    if (
      (clean.startsWith('"') && clean.endsWith('"') && clean.length >= 2) ||
      (clean.startsWith("'") && clean.endsWith("'") && clean.length >= 2)
    ) {
      clean = clean.slice(1, -1).trim();
    }
    clean = clean.replace(/\\(['"\\])/g, '$1').trim();
    if (clean && !isGenericFamily(clean)) out.push(clean);
  }
  return out;
}

/**
 * Parse CSS `property: value` declarations inside a rule block or inline `style`.
 * Respects quotes and parentheses so `data:...;base64,...` is not split on `;`.
 */
function parseCssDeclarations(blockText) {
  const decls = {};
  const { chunks } = scanCssTopLevel(blockText, { splitChar: ';', trackParens: true });

  for (const chunk of chunks) {
    const colon = chunk.indexOf(':');
    if (colon === -1) continue;
    const prop = chunk.slice(0, colon).trim().toLowerCase();
    const val = decodeXmlEntities(chunk.slice(colon + 1).trim());
    if (prop && val) decls[prop] = val;
  }
  return decls;
}

/**
 * Parse a CSS `font` shorthand declaration if `font-family` isn't explicitly given.
 */
function parseFontShorthand(raw) {
  const cleaned = stripCssImportant(raw);
  const sizeMatch = cleaned.match(
    /^(.*?)\b\d+(?:\.\d+)?(?:px|pt|pc|em|rem|ex|ch|vw|vh|vmin|vmax|%)(?:\s*\/\s*[^\s]+)?\s+(.+)$/i,
  );
  if (!sizeMatch) return null;

  const prefix = sizeMatch[1].trim().toLowerCase();
  const familyRaw = sizeMatch[2].trim();
  const families = parseFamilyList(familyRaw);
  if (!families.length) return null;

  let style = null;
  let weight = null;
  for (const tok of prefix.split(/\s+/).filter(Boolean)) {
    if (tok === 'italic' || tok === 'oblique') style = tok;
    else if (tok !== 'normal' && tok !== 'small-caps') weight = tok;
  }
  return { families, weight, style };
}

function getFamiliesFromDecls(decls) {
  if (decls['font-family']) return parseFamilyList(decls['font-family']);
  if (decls.font) return parseFontShorthand(decls.font)?.families ?? [];
  return [];
}

function getFontSpecFromDecls(decls) {
  let families = null;
  let weightRaw = decls['font-weight'];
  let styleRaw = decls['font-style'];

  if (decls['font-family']) {
    families = parseFamilyList(decls['font-family']);
  } else if (decls.font) {
    const sh = parseFontShorthand(decls.font);
    if (sh) {
      families = sh.families;
      if (weightRaw == null && sh.weight != null) weightRaw = sh.weight;
      if (styleRaw == null && sh.style != null) styleRaw = sh.style;
    }
  }

  return {
    families: families ?? [],
    weightExplicit: weightRaw != null,
    weight: weightRaw != null ? normalizeWeight(weightRaw) : null,
    style: styleRaw != null ? normalizeStyle(styleRaw) : null,
  };
}

/**
 * Parse CSS rules from a `<style>` text block, separating `@font-face` rules
 * from normal selector rules and unwrapping `@media`/`@supports` blocks.
 */
function parseStyleRules(cssText, initialOrder = 0) {
  const clean = stripCssComments(cssText);
  const styleRules = [];
  const fontFaceBlocks = [];

  function scan(src, orderOffset) {
    let i = 0;
    let order = orderOffset;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (i >= src.length) break;

      const header = scanCssTopLevel(src, { start: i, stopChars: '{;' });
      if (!header.stopChar) break;
      if (header.stopChar === ';') {
        i = header.nextIndex;
        continue; // top-level @charset / @import
      }

      const selector = header.slice.trim();
      const block = scanCssTopLevel(src, {
        start: header.nextIndex,
        stopChars: '}',
        trackBraces: true,
        initialBraceDepth: 1,
      });
      i = block.nextIndex;

      if (/^@font-face\b/i.test(selector)) {
        fontFaceBlocks.push(block.slice);
      } else if (/^@(?:media|supports|layer|document)\b/i.test(selector)) {
        order = scan(block.slice, order);
      } else if (!selector.startsWith('@')) {
        styleRules.push({ selector, decls: parseCssDeclarations(block.slice), order: order++ });
      }
    }
    return order;
  }

  const nextOrder = scan(clean, initialOrder);
  return { styleRules, fontFaceBlocks, nextOrder };
}

function extractAllStyleContent(svgNoComments) {
  const blocks = [];
  for (const m of svgNoComments.matchAll(PAIRED_STYLE_RE)) {
    const raw = m[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    blocks.push(raw);
  }
  return blocks;
}

function parseAllStyleBlocks(svgNoComments) {
  const styleRules = [];
  const fontFaceBlocks = [];
  let order = 0;
  for (const styleBody of extractAllStyleContent(svgNoComments)) {
    const parsed = parseStyleRules(styleBody, order);
    styleRules.push(...parsed.styleRules);
    fontFaceBlocks.push(...parsed.fontFaceBlocks);
    order = parsed.nextOrder;
  }
  return { styleRules, fontFaceBlocks };
}

function parseTagAttributes(attrStr) {
  const attrs = {};
  for (const m of attrStr.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const name = m[1].toLowerCase();
    const val = decodeXmlEntities(m[2] ?? m[3] ?? '');
    attrs[name] = val;
  }
  return attrs;
}

function parseOpeningTagSpecs(svgNoComments) {
  const results = [];
  // Skip content inside <style> and <font> blocks when scanning element attributes
  const stripped = stripDeprecatedSvgFonts(svgNoComments.replace(PAIRED_STYLE_RE, ''));

  for (const m of stripped.matchAll(
    /<([a-zA-Z][\w:-]*)(\s+(?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*)?\s*\/?>/g,
  )) {
    const tagName = m[1].toLowerCase();
    if (tagName === 'font-face' || tagName === 'font' || tagName === 'style') continue;
    const attrStr = m[2] ?? '';
    if (!attrStr) continue;
    const attrs = parseTagAttributes(attrStr);
    const styleDecls = attrs.style ? parseCssDeclarations(attrs.style) : {};
    const styleSpec = getFontSpecFromDecls(styleDecls);

    const attrFamilies = attrs['font-family'] ? parseFamilyList(attrs['font-family']) : [];
    const families = styleSpec.families.length ? styleSpec.families : attrFamilies;
    if (!families.length) continue;

    const weightExplicit = styleSpec.weightExplicit || attrs['font-weight'] != null;
    const weight =
      styleSpec.weight ??
      (attrs['font-weight'] != null ? normalizeWeight(attrs['font-weight']) : 400);
    const style =
      styleSpec.style ??
      (attrs['font-style'] != null ? normalizeStyle(attrs['font-style']) : 'normal');

    results.push({ families, weight, style, weightExplicit });
  }
  return results;
}

function selectorSpecificity(sel) {
  const s = sel.trim();
  const ids = (s.match(/#[a-zA-Z_-][\w-]*/g) ?? []).length;
  const classesAttrs = (
    s.match(/(?:\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|:[a-zA-Z_-][\w-]*(?:\([^)]*\))?)/g) ?? []
  ).length;
  const withoutIdsAndClasses = s
    .replace(/#[a-zA-Z_-][\w-]*/g, '')
    .replace(/(?:\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|:[a-zA-Z_-][\w-]*(?:\([^)]*\))?)/g, '')
    .replace(/::[a-zA-Z_-][\w-]*/g, '');
  const tags = (withoutIdsAndClasses.match(/\b[a-zA-Z][\w-]*\b/g) ?? []).length;
  return ids * 10000 + classesAttrs * 100 + tags;
}

export function parseXmlDocSafe(svgText) {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (!doc.querySelector('parsererror')) return doc;
  if (/<!\[CDATA\[/.test(svgText)) {
    const normalized = svgText.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, inner) =>
      inner.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    );
    return new DOMParser().parseFromString(normalized, 'image/svg+xml');
  }
  return doc;
}

function isContainerOnlyText(el) {
  for (const n of el.childNodes) {
    if ((n.nodeType === 3 || n.nodeType === 4) && /\S/.test(n.nodeValue)) {
      return false;
    }
  }
  return el.querySelector('tspan, textPath') !== null;
}

/**
 * Resolve inherited CSS/attribute font faces across actual SVG text nodes in `doc`
 * (catches rules like `text { font-family } .title { font-weight: 700 }`).
 */
function extractDomTextFacesFromDoc(doc, styleRules) {
  if (!doc || doc.querySelector('parsererror') || doc.documentElement?.localName !== 'svg') {
    return null;
  }

  const textEls = doc.querySelectorAll('text, tspan, textPath');
  if (!textEls.length) return { faces: [], hasTextElements: false };

  // Precompute rule font specs and flatten comma-separated selectors once.
  const selectorEntries = [];
  for (const rule of styleRules) {
    const fontSpec = getFontSpecFromDecls(rule.decls);
    if (!fontSpec.families.length && !fontSpec.weightExplicit && fontSpec.style == null) {
      continue;
    }
    for (const part of scanCssTopLevel(rule.selector, { splitChar: ',', trackParens: true }).chunks) {
      const sel = part.trim();
      if (!sel || sel.includes(':hover') || sel.includes(':focus')) continue;
      selectorEntries.push({
        sel,
        specificity: selectorSpecificity(sel),
        order: rule.order,
        fontSpec,
      });
    }
  }

  // Memoize inherited font properties per element instead of re-matching ancestors per node.
  // Intentional heuristic trade-off: !important weighting and ::pseudo-element specificity
  // differences are not modeled here.
  const memo = new Map();

  function resolveInherited(el) {
    if (!el || el.nodeType !== 1) {
      return { family: null, weight: 400, weightExplicit: false, style: 'normal', inFont: false };
    }
    const cached = memo.get(el);
    if (cached) return cached;

    const parent = resolveInherited(el.parentElement);
    const inFont = parent.inFont || el.localName === 'font';
    if (inFont) {
      const res = { ...parent, inFont: true };
      memo.set(el, res);
      return res;
    }

    let { family, weight, weightExplicit, style } = parent;

    // 1. Presentation attributes (lowest author priority)
    const aFam = el.getAttribute('font-family');
    if (aFam) {
      const list = parseFamilyList(aFam);
      if (list.length) family = list[0];
    }
    const aWeight = el.getAttribute('font-weight');
    if (aWeight != null) {
      weight = normalizeWeight(aWeight);
      weightExplicit = true;
    }
    const aStyle = el.getAttribute('font-style');
    if (aStyle != null) style = normalizeStyle(aStyle);

    // 2. Matching <style> rules sorted by specificity + source order
    const matched = [];
    for (const entry of selectorEntries) {
      try {
        if (el.matches(entry.sel)) matched.push(entry);
      } catch {
        // Ignore invalid/unsupported CSS selector fragments
      }
    }
    matched.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
    for (const m of matched) {
      const { fontSpec } = m;
      if (fontSpec.families.length) family = fontSpec.families[0];
      if (fontSpec.weightExplicit) {
        weight = fontSpec.weight;
        weightExplicit = true;
      }
      if (fontSpec.style != null) style = fontSpec.style;
    }

    // 3. Inline style attribute (highest author priority)
    const inlineStyle = el.getAttribute('style');
    if (inlineStyle) {
      const spec = getFontSpecFromDecls(parseCssDeclarations(inlineStyle));
      if (spec.families.length) family = spec.families[0];
      if (spec.weightExplicit) {
        weight = spec.weight;
        weightExplicit = true;
      }
      if (spec.style != null) style = spec.style;
    }

    const res = { family, weight, weightExplicit, style, inFont: false };
    memo.set(el, res);
    return res;
  }

  const faces = [];
  for (const el of textEls) {
    if (isContainerOnlyText(el)) continue;
    const resolved = resolveInherited(el);
    if (!resolved.inFont && resolved.family) {
      faces.push({
        family: resolved.family,
        weight: resolved.weight,
        style: resolved.style,
        weightExplicit: resolved.weightExplicit,
      });
    }
  }
  return { faces, hasTextElements: true };
}

function parseViewBoxDims(vbStr) {
  if (!vbStr) return null;
  const parts = vbStr.trim().split(/[\s,]+/);
  if (parts.length !== 4) return null;
  const w = Number(parts[2]);
  const h = Number(parts[3]);
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 && w < 1e5 && h < 1e5) {
    return { width: w, height: h };
  }
  return null;
}

function parseAttrDims(wStr, hStr) {
  const wRaw = wStr?.trim() ?? '';
  const hRaw = hStr?.trim() ?? '';
  if (wRaw && hRaw && !wRaw.endsWith('%') && !hRaw.endsWith('%')) {
    const wa = parseFloat(wRaw);
    const ha = parseFloat(hRaw);
    if (Number.isFinite(wa) && Number.isFinite(ha) && wa > 0 && ha > 0 && wa < 1e5 && ha < 1e5) {
      return { width: wa, height: ha };
    }
  }
  return null;
}

/**
 * Extract intrinsic SVG width and height from `viewBox` or non-percentage
 * `width`/`height` attributes. Uses `doc` when provided; otherwise inspects
 * the first `<svg ...>` start tag without invoking `DOMParser`.
 *
 * @param {string} svgText
 * @param {Document | null} [doc=null]
 * @returns {{width: number|null, height: number|null}}
 */
export function extractSvgDimensions(svgText, doc = null) {
  if (doc) {
    const svgEl = doc.documentElement;
    if (!svgEl || svgEl.localName !== 'svg') return { width: null, height: null };
    const vb = svgEl.viewBox?.baseVal;
    if (vb?.width > 0 && vb?.height > 0 && vb.width < 1e5 && vb.height < 1e5) {
      return { width: vb.width, height: vb.height };
    }
    return (
      parseViewBoxDims(svgEl.getAttribute('viewBox')) ??
      parseAttrDims(svgEl.getAttribute('width'), svgEl.getAttribute('height')) ??
      { width: null, height: null }
    );
  }

  const stripped = String(svgText ?? '').replace(
    /^(?:\s+|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\b[^>[\]]*(?:\[[\s\S]*?\][^>]*)?>)+/i,
    '',
  );
  const m = stripped.match(/^<svg(?:\s+((?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*))?\s*\/?>/i);
  if (!m || !m[1]) return { width: null, height: null };

  const attrs = parseTagAttributes(m[1]);
  return (
    parseViewBoxDims(attrs.viewbox) ??
    parseAttrDims(attrs.width, attrs.height) ??
    { width: null, height: null }
  );
}

/**
 * Extract Unicode codepoints from text-bearing SVG elements in a parsed `Document`,
 * plus the Basic Latin baseline (U+0020–U+007E).
 * Returns `null` if `doc` is invalid or not an `<svg>` root.
 *
 * @param {Document | null} doc
 * @param {boolean} [includeCaseVariants=false]
 * @returns {Set<number> | null}
 */
export function extractUsedCodepointsFromDoc(doc, includeCaseVariants = false) {
  if (!doc || doc.querySelector('parsererror') || doc.documentElement?.localName !== 'svg') {
    return null;
  }

  const chars = new Set();
  for (const el of doc.querySelectorAll('text, tspan, textPath, title, desc')) {
    for (const ch of el.textContent) {
      const cp = ch.codePointAt(0);
      chars.add(cp);
      if (includeCaseVariants && cp > 0x7e) {
        for (const v of ch.toUpperCase()) chars.add(v.codePointAt(0));
        for (const v of ch.toLowerCase()) chars.add(v.codePointAt(0));
      }
    }
  }

  // Always keep Basic Latin so the font is usable even if the SVG text
  // content is dynamically replaced or partially mis-parsed.
  for (let cp = 0x20; cp <= 0x7e; cp++) chars.add(cp);

  return chars;
}

function collectFamilies(styleRules, openingTagSpecs) {
  const families = new Set();
  for (const rule of styleRules) {
    for (const fam of getFamiliesFromDecls(rule.decls)) {
      families.add(fam);
    }
  }
  for (const tagSpec of openingTagSpecs) {
    for (const fam of tagSpec.families) {
      families.add(fam);
    }
  }
  return [...families];
}

function collectEmbeddedFaces(fontFaceBlocks) {
  const embedded = new Set();
  for (const block of fontFaceBlocks) {
    const decls = parseCssDeclarations(block);
    if (!decls.src || !/\bdata:/i.test(decls.src)) continue;
    const families = parseFamilyList(decls['font-family'] ?? '');
    if (!families.length) continue;
    const weight = normalizeWeight(decls['font-weight']);
    const style = normalizeStyle(decls['font-style']);
    embedded.add(faceKey({ family: families[0], weight, style }));
  }
  return embedded;
}

function collectFaceSpecs({ styleRules, openingTagSpecs, doc }) {
  const faces = new Map();
  const domResult = doc ? extractDomTextFacesFromDoc(doc, styleRules) : null;
  const domFamilies = domResult?.hasTextElements
    ? new Set(domResult.faces.map((f) => f.family.toLowerCase()))
    : null;

  function add(family, weight, style, weightExplicit) {
    if (!family || isGenericFamily(family)) return;
    const key = faceKey({ family, weight, style });
    const prev = faces.get(key);
    if (!prev) {
      faces.set(key, { family, weight, style, weightExplicit });
    } else if (weightExplicit && !prev.weightExplicit) {
      prev.weightExplicit = true;
    }
  }

  if (domResult) {
    for (const domFace of domResult.faces) {
      add(domFace.family, domFace.weight, domFace.style, domFace.weightExplicit);
    }
  }

  // When a valid DOM has text elements, treat DOM-resolved faces as authoritative
  // for any family observed in rendered text nodes to avoid phantom 400 weights.
  for (const rule of styleRules) {
    const spec = getFontSpecFromDecls(rule.decls);
    if (!spec.families.length) continue;
    const fam = spec.families[0];
    if (domFamilies?.has(fam.toLowerCase())) continue;
    add(fam, spec.weight ?? 400, spec.style ?? 'normal', spec.weightExplicit);
  }

  for (const tagSpec of openingTagSpecs) {
    const fam = tagSpec.families[0];
    if (domFamilies?.has(fam.toLowerCase())) continue;
    add(fam, tagSpec.weight, tagSpec.style, tagSpec.weightExplicit);
  }

  return [...faces.values()];
}

/**
 * Find every distinct non-generic font-family referenced in an SVG.
 * Excludes XML/CSS comments and already-embedded `@font-face` descriptors.
 *
 * @param {string} svgText
 * @returns {string[]}
 */
export function extractFontFamilies(svgText) {
  const noComments = stripXmlComments(svgText);
  const { styleRules } = parseAllStyleBlocks(noComments);
  const openingTagSpecs = parseOpeningTagSpecs(noComments);
  return collectFamilies(styleRules, openingTagSpecs);
}

/**
 * Extract already-embedded data-URI `@font-face` keys so reprocessing an
 * embedded SVG is idempotent and does not re-fetch/duplicate existing faces.
 *
 * @param {string} svgText
 * @returns {Set<string>}
 */
export function extractEmbeddedFontFaces(svgText) {
  const noComments = stripXmlComments(svgText);
  const { fontFaceBlocks } = parseAllStyleBlocks(noComments);
  return collectEmbeddedFaces(fontFaceBlocks);
}

/**
 * Extract every distinct font face with explicit-weight metadata.
 * Primary family only per declaration stack; inherits CSS rules across text nodes.
 *
 * @param {string} svgText
 * @returns {Array<{family: string, weight: number, style: string, weightExplicit: boolean}>}
 */
export function extractFontFaceSpecs(svgText) {
  const noComments = stripXmlComments(svgText);
  const { styleRules } = parseAllStyleBlocks(noComments);
  const openingTagSpecs = parseOpeningTagSpecs(noComments);
  const doc = typeof DOMParser !== 'undefined' ? parseXmlDocSafe(svgText) : null;
  return collectFaceSpecs({ styleRules, openingTagSpecs, doc });
}

/**
 * Extract every distinct font face (`{ family, weight, style }`) referenced in the SVG.
 *
 * @param {string} svgText
 * @returns {Array<{family: string, weight: number, style: string}>}
 */
export function extractFontFaces(svgText) {
  return extractFontFaceSpecs(svgText).map(({ family, weight, style }) => ({
    family,
    weight,
    style,
  }));
}

/**
 * Detect deprecated SVG `<font>` glyph blocks outside XML comments.
 *
 * @param {string} svgText
 * @returns {boolean}
 */
export function hasDeprecatedSvgFonts(svgText) {
  const noComments = stripXmlComments(svgText);
  return /<font(?=[\s/>])/i.test(noComments);
}

/**
 * Strip deprecated SVG `<font>` elements (paired and self-closing) while preserving
 * XML comments and any intervening SVG markup.
 *
 * @param {string} svgText
 * @returns {string}
 */
export function stripDeprecatedSvgFonts(svgText) {
  return svgText.replace(DEPRECATED_FONT_MATCHER, (match) =>
    match.startsWith('<!--') ? match : '',
  );
}

/**
 * Single-pass SVG analysis combining validation, intrinsic dimensions, font families,
 * resolved face specs, embedded `@font-face` inventory, deprecated `<font>` detection,
 * and used Unicode codepoints.
 *
 * @param {string} svgText
 * @returns {{
 *   valid: boolean,
 *   dimensions: {width: number|null, height: number|null},
 *   families: string[],
 *   faceSpecs: Array<{family: string, weight: number, style: string, weightExplicit: boolean}>,
 *   embeddedFaces: Set<string>,
 *   hasDeprecatedFonts: boolean,
 *   codepoints: Set<number> | null,
 * }}
 */
export function analyzeSvg(svgText) {
  const noComments = stripXmlComments(svgText);
  const hasDeprecatedFonts = /<font(?=[\s/>])/i.test(noComments);
  const { styleRules, fontFaceBlocks } = parseAllStyleBlocks(noComments);
  const openingTagSpecs = parseOpeningTagSpecs(noComments);
  const doc = typeof DOMParser !== 'undefined' ? parseXmlDocSafe(svgText) : null;
  const valid =
    /<svg(?=[\s/>])/i.test(noComments) &&
    (!doc || (!doc.querySelector('parsererror') && doc.documentElement?.localName === 'svg'));
  const dimensions = extractSvgDimensions(svgText, doc);
  const families = collectFamilies(styleRules, openingTagSpecs);
  const embeddedFaces = collectEmbeddedFaces(fontFaceBlocks);
  const faceSpecs = collectFaceSpecs({ styleRules, openingTagSpecs, doc });
  const hasTextTransform = /text-transform|small-caps/i.test(noComments);
  const codepoints = valid && doc ? extractUsedCodepointsFromDoc(doc, hasTextTransform) : null;

  return {
    valid,
    dimensions,
    families,
    faceSpecs,
    embeddedFaces,
    hasDeprecatedFonts,
    codepoints,
  };
}
