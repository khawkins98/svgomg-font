import { normalizeStyle, normalizeWeight, faceKey } from './fontUtils.js';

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

const DEPRECATED_FONT_MATCHER =
  /<!--[\s\S]*?-->|<font(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/>|<font(?:\s+(?:[^>"']|"[^"]*"|'[^']*')*)?>[\s\S]*?<\/font>/gi;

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
 * Truncate a raw CSS font-family value at any unquoted rule/attribute boundary
 * (`{`, `}`, `;`, `<`, `>`), preserving the RULES.md `{}` guard.
 */
function truncateAtBoundary(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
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
    } else if (ch === '{' || ch === '}' || ch === ';' || ch === '<' || ch === '>') {
      return raw.slice(0, i);
    }
  }
  return raw;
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
  const bounded = truncateAtBoundary(decoded).replace(/\s*!important\s*$/i, '').trim();
  if (!bounded) return [];

  const parts = [];
  let start = 0;
  let quote = null;
  for (let i = 0; i < bounded.length; i++) {
    const ch = bounded[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ',') {
      parts.push(bounded.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(bounded.slice(start));

  const out = [];
  for (const part of parts) {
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
  const chunks = [];
  let start = 0;
  let quote = null;
  let parenDepth = 0;

  for (let i = 0; i < blockText.length; i++) {
    const ch = blockText[i];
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
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth--;
    } else if (ch === ';' && parenDepth === 0) {
      chunks.push(blockText.slice(start, i));
      start = i + 1;
    }
  }
  chunks.push(blockText.slice(start));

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
  const cleaned = String(raw ?? '').replace(/\s*!important\s*$/i, '').trim();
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
function parseStyleRules(cssText) {
  const clean = stripCssComments(cssText);
  const styleRules = [];
  const fontFaceBlocks = [];

  function scan(src, orderOffset = 0) {
    let i = 0;
    let order = orderOffset;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (i >= src.length) break;

      const headerStart = i;
      let quote = null;
      while (i < src.length) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '{' || ch === ';') {
          break;
        }
        i++;
      }

      if (i >= src.length) break;
      if (src[i] === ';') {
        i++;
        continue; // top-level @charset / @import
      }

      const selector = src.slice(headerStart, i).trim();
      i++; // skip '{'
      const bodyStart = i;
      let depth = 1;
      quote = null;
      while (i < src.length && depth > 0) {
        const ch = src[i];
        if (quote) {
          if (ch === '\\') {
            i += 2;
            continue;
          }
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '{') {
          depth++;
        } else if (ch === '}') {
          depth--;
          if (depth === 0) break;
        }
        i++;
      }
      const body = src.slice(bodyStart, i);
      if (i < src.length && src[i] === '}') i++;

      if (/^@font-face\b/i.test(selector)) {
        fontFaceBlocks.push(body);
      } else if (/^@(?:media|supports|layer|document)\b/i.test(selector)) {
        order = scan(body, order);
      } else if (!selector.startsWith('@')) {
        styleRules.push({ selector, decls: parseCssDeclarations(body), order: order++ });
      }
    }
    return order;
  }

  scan(clean);
  return { styleRules, fontFaceBlocks };
}

function extractAllStyleContent(svgNoComments) {
  const blocks = [];
  for (const m of svgNoComments.matchAll(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi)) {
    const raw = m[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    blocks.push(raw);
  }
  return blocks;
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
  const stripped = svgNoComments
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<font\b[^>]*>[\s\S]*?<\/font>/gi, '');

  for (const m of stripped.matchAll(/<([a-zA-Z][\w:-]*)(\s+(?:[^>"']|"[^"]*"|'[^']*')*)?\s*\/?>/g)) {
    const tagName = m[1].toLowerCase();
    if (tagName === 'font-face' || tagName === 'font') continue;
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
  const classesAttrs = (s.match(/(?:\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|:[a-zA-Z_-][\w-]*(?:\([^)]*\))?)/g) ?? []).length;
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

/**
 * Resolve inherited CSS/attribute font faces across actual SVG text nodes when
 * DOMParser is available (catches rules like `text { font-family } .title { font-weight: 700 }`).
 */
function extractDomTextFaces(svgText, styleRules) {
  if (typeof DOMParser === 'undefined') return [];
  const doc = parseXmlDocSafe(svgText);
  if (doc.querySelector('parsererror') || doc.documentElement?.localName !== 'svg') return [];

  const textEls = doc.querySelectorAll('text, tspan, textPath');
  if (!textEls.length) return [];

  // Flatten selector list once
  const selectorEntries = [];
  for (const rule of styleRules) {
    for (const part of rule.selector.split(',')) {
      const sel = part.trim();
      if (!sel || sel.includes(':hover') || sel.includes(':focus')) continue;
      selectorEntries.push({
        sel,
        spec: selectorSpecificity(sel),
        order: rule.order,
        decls: rule.decls,
      });
    }
  }

  function resolveOwnFontProps(el) {
    let family = null;
    let weight = null;
    let weightExplicit = false;
    let style = null;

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
    matched.sort((a, b) => a.spec - b.spec || a.order - b.order);
    for (const m of matched) {
      const spec = getFontSpecFromDecls(m.decls);
      if (spec.families.length) family = spec.families[0];
      if (spec.weightExplicit) {
        weight = spec.weight;
        weightExplicit = true;
      }
      if (spec.style != null) style = spec.style;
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

    return { family, weight, weightExplicit, style };
  }

  const out = [];
  for (const el of textEls) {
    if (el.closest('font')) continue;
    // Build ancestor chain from root down to el
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      chain.unshift(cur);
      cur = cur.parentElement;
    }

    let family = null;
    let weight = 400;
    let weightExplicit = false;
    let style = 'normal';

    for (const node of chain) {
      const own = resolveOwnFontProps(node);
      if (own.family) family = own.family;
      if (own.weightExplicit) {
        weight = own.weight;
        weightExplicit = true;
      }
      if (own.style != null) style = own.style;
    }

    if (family) {
      out.push({ family, weight, style, weightExplicit });
    }
  }
  return out;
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
  const families = new Set();

  for (const styleBody of extractAllStyleContent(noComments)) {
    const { styleRules } = parseStyleRules(styleBody);
    for (const rule of styleRules) {
      for (const fam of getFamiliesFromDecls(rule.decls)) {
        families.add(fam);
      }
    }
  }

  for (const tagSpec of parseOpeningTagSpecs(noComments)) {
    for (const fam of tagSpec.families) {
      families.add(fam);
    }
  }

  return [...families];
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
  const embedded = new Set();

  for (const styleBody of extractAllStyleContent(noComments)) {
    const { fontFaceBlocks } = parseStyleRules(styleBody);
    for (const block of fontFaceBlocks) {
      const decls = parseCssDeclarations(block);
      if (!decls.src || !/\bdata:/i.test(decls.src)) continue;
      const families = parseFamilyList(decls['font-family'] ?? '');
      if (!families.length) continue;
      const weight = normalizeWeight(decls['font-weight']);
      const style = normalizeStyle(decls['font-style']);
      embedded.add(faceKey({ family: families[0], weight, style }));
    }
  }
  return embedded;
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
  const faces = new Map();
  const allStyleRules = [];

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

  for (const styleBody of extractAllStyleContent(noComments)) {
    const { styleRules } = parseStyleRules(styleBody);
    allStyleRules.push(...styleRules);
    for (const rule of styleRules) {
      const spec = getFontSpecFromDecls(rule.decls);
      if (spec.families.length) {
        add(spec.families[0], spec.weight ?? 400, spec.style ?? 'normal', spec.weightExplicit);
      }
    }
  }

  for (const tagSpec of parseOpeningTagSpecs(noComments)) {
    add(tagSpec.families[0], tagSpec.weight, tagSpec.style, tagSpec.weightExplicit);
  }

  for (const domFace of extractDomTextFaces(svgText, allStyleRules)) {
    add(domFace.family, domFace.weight, domFace.style, domFace.weightExplicit);
  }

  return [...faces.values()];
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
