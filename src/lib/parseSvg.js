import { stripCssImportant, normalizeStyle, normalizeWeight, faceKey } from './fontUtils.js';

const GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-monospace', 'ui-sans-serif', 'ui-serif', 'ui-rounded', 'emoji', 'math', 'fangsong',
]);

const LENGTH_UNITS = { '': 1, px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 2.54 / 10, pt: 96 / 72, pc: 16 };
const FACE_TAGS = new Set(['text', 'tspan', 'textPath']);
const DESC_TAGS = new Set(['title', 'desc']);
const ENTITY_MAP = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };
const INITIAL_FACE = { family: null, weight: 400, weightExplicit: false, style: 'normal' };

const TAG_ATTR = String.raw`(?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*`;
const PAIRED_STYLE_RE = new RegExp(String.raw`<style\b(${TAG_ATTR})>([\s\S]*?)<\/style>`, 'gi');
const OPENING_TAG_RE = new RegExp(String.raw`<([a-zA-Z][\w:-]*)(\s+${TAG_ATTR})?\s*\/?>`, 'g');
const SVG_ROOT_RE = new RegExp(String.raw`^<svg(?:\s+(${TAG_ATTR}))?\s*\/?>`, 'i');
const DEPRECATED_FONT_MATCHER = new RegExp(
  String.raw`<!--[\s\S]*?-->|<font(?:\s+${TAG_ATTR})?\s*\/\s*>|<font(?:\s+${TAG_ATTR})?>[\s\S]*?<\/font>`,
  'gi',
);

const isGenericFamily = (name) => GENERIC_FAMILIES.has(name.toLowerCase());
const stripXmlComments = (text) => text.replace(/<!--[\s\S]*?-->/g, '');
const isValidSvgDoc = (doc) =>
  Boolean(doc && !doc.querySelector('parsererror') && doc.documentElement?.localName === 'svg');

function stripCssComments(css) {
  if (!css.includes('/*')) return css;
  let out = '';
  let last = 0;
  let quote = null;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '\\') { i++; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      out += css.slice(last, i) + ' ';
      if (end === -1) return out;
      last = end + 2;
      i = end + 1;
    }
  }
  return last === 0 ? css : out + css.slice(last);
}

function decodeXmlEntities(str) {
  return str.replace(/&(quot|apos|amp|lt|gt|#\d+|#x[0-9a-f]+);/gi, (m, code) => {
    const lower = code.toLowerCase();
    if (ENTITY_MAP[lower]) return ENTITY_MAP[lower];
    const cp = lower.startsWith('#x')
      ? parseInt(lower.slice(2), 16)
      : lower.startsWith('#') ? parseInt(lower.slice(1), 10) : NaN;
    return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

/**
 * Quote-, escape-, parenthesis-, brace-, and optional-comment-aware CSS scanner.
 *
 * @param {string} text
 * @param {{start?: number, splitChar?: string|null, stopChars?: string, trackParens?: boolean, trackBraces?: boolean, initialBraceDepth?: number, skipComments?: boolean}} [opts]
 * @returns {{chunks: string[]|null, slice: string, stopIndex: number, nextIndex: number, stopChar: string|null}}
 */
export function scanCssTopLevel(text, opts = {}) {
  const {
    start = 0, splitChar = null, stopChars = '',
    trackParens = false, trackBraces = false, initialBraceDepth = 0, skipComments = false,
  } = opts;

  const chunks = splitChar != null ? [] : null;
  let chunkStart = start;
  let quote = null;
  let parenDepth = 0;
  let braceDepth = initialBraceDepth;
  let stopChar = null;
  let i = start;

  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') { i++; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (skipComments && ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) { i = text.length; break; }
      i = close + 1;
      continue;
    }
    if (trackParens && (ch === '(' || (ch === ')' && parenDepth > 0))) {
      parenDepth += ch === '(' ? 1 : -1;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0) {
      if (stopChars && stopChars.includes(ch)) { stopChar = ch; break; }
      if (splitChar != null && ch === splitChar) {
        chunks.push(text.slice(chunkStart, i));
        chunkStart = i + 1;
        continue;
      }
    }
    if (trackBraces) {
      if (ch === '{') braceDepth++;
      else if (ch === '}' && braceDepth > 0 && --braceDepth === 0 && parenDepth === 0 && stopChars.includes('}')) {
        stopChar = '}';
        break;
      }
    }
  }

  const stopIndex = Math.min(i, text.length);
  const nextIndex = stopChar ? stopIndex + 1 : text.length;
  if (chunks) chunks.push(text.slice(chunkStart, stopIndex));
  return { chunks, slice: text.slice(start, stopIndex), stopIndex, nextIndex, stopChar };
}

// Truncate at unquoted, unescaped rule/attribute boundaries ({};<>) — RULES.md guard.
function parseFamilyList(raw) {
  if (!raw) return [];
  const bounded = stripCssImportant(
    scanCssTopLevel(decodeXmlEntities(String(raw)), { stopChars: '{};<>' }).slice,
  );
  if (!bounded) return [];

  const out = [];
  for (const part of scanCssTopLevel(bounded, { splitChar: ',' }).chunks) {
    let clean = part.trim();
    if (clean.length >= 2 && ((clean[0] === '"' && clean.at(-1) === '"') || (clean[0] === "'" && clean.at(-1) === "'"))) {
      clean = clean.slice(1, -1).trim();
    }
    clean = clean.replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_, hex, ch) => {
      if (!hex) return ch;
      const cp = parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd';
    }).trim();
    if (clean && !isGenericFamily(clean)) out.push(clean);
  }
  return out;
}

function eachCssDecl(blockText, fn) {
  for (const chunk of scanCssTopLevel(stripCssComments(blockText), { splitChar: ';', trackParens: true }).chunks) {
    const colon = chunk.indexOf(':');
    if (colon === -1) continue;
    const prop = chunk.slice(0, colon).trim().toLowerCase();
    const val = decodeXmlEntities(chunk.slice(colon + 1).trim());
    if (prop && val) fn(prop, val);
  }
}

function parseFontShorthand(value) {
  const m = value.match(
    /^(.*?)(?:^|\s)(?:\d+(?:\.\d+)?|\.\d+)(?:px|pt|pc|em|rem|ex|ch|vw|vh|vmin|vmax|%)(?:\s*\/\s*\S+)?\s+(.+)$/i,
  );
  if (!m) return null;
  const families = parseFamilyList(m[2].trim());
  if (!families.length) return null;

  let style = null;
  let weight = null;
  for (const tok of m[1].trim().toLowerCase().split(/\s+/)) {
    if (!tok || tok === 'normal' || tok === 'small-caps') continue;
    if (tok === 'italic' || tok === 'oblique') style = tok;
    else weight = tok;
  }
  return { families, weight, style };
}

function parseFontSpec(blockText) {
  const spec = {
    families: [], familyImportant: false,
    weight: null, weightExplicit: false, weightImportant: false,
    style: null, styleImportant: false,
  };
  eachCssDecl(blockText, (prop, raw) => {
    if (!/^font(?:-family|-weight|-style)?$/.test(prop)) return;
    const impMatch = raw.match(/^(.*?)\s*!\s*important\s*$/i);
    const value = (impMatch ? impMatch[1] : raw).trim();
    const important = Boolean(impMatch);
    if (!value) return;

    const sh = prop === 'font' ? parseFontShorthand(value) : null;
    if (prop === 'font' && !sh) return;

    if ((prop === 'font-family' || sh) && (important || !spec.familyImportant)) {
      const list = sh ? sh.families : parseFamilyList(value);
      if (list.length) { spec.families = list; spec.familyImportant = important; }
    }
    if ((prop === 'font-weight' || sh) && (important || !spec.weightImportant)) {
      spec.weight = sh ? (sh.weight != null ? normalizeWeight(sh.weight) : 400) : normalizeWeight(value);
      spec.weightExplicit = sh ? sh.weight != null : true;
      spec.weightImportant = important;
    }
    if ((prop === 'font-style' || sh) && (important || !spec.styleImportant)) {
      spec.style = sh ? (sh.style != null ? normalizeStyle(sh.style) : 'normal') : normalizeStyle(value);
      spec.styleImportant = important;
    }
  });
  return spec;
}

function parseTagAttributes(attrStr) {
  const attrs = {};
  for (const m of attrStr.matchAll(/([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1].toLowerCase()] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function parseStyleRules(cssText, order, conditional, styleRules, fontFaceBlocks) {
  function scan(src, isCond) {
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i++;
      if (i >= src.length) break;
      const header = scanCssTopLevel(src, { start: i, stopChars: '{;' });
      if (!header.stopChar) break;
      if (header.stopChar === ';') { i = header.nextIndex; continue; }

      const selector = header.slice.trim();
      const block = scanCssTopLevel(src, {
        start: header.nextIndex, stopChars: '}', trackBraces: true, initialBraceDepth: 1,
      });
      i = block.nextIndex;

      if (/^@font-face\b/i.test(selector)) fontFaceBlocks.push(block.slice);
      else if (/^@layer\b/i.test(selector)) scan(block.slice, isCond);
      else if (/^@(?:media|supports|document)\b/i.test(selector)) scan(block.slice, true);
      else if (!selector.startsWith('@')) {
        const fontSpec = parseFontSpec(block.slice);
        if (fontSpec.families.length || fontSpec.weight != null || fontSpec.style != null) {
          styleRules.push({ selector, fontSpec, order: order++, conditional: isCond });
        }
      }
    }
  }
  scan(stripCssComments(cssText), conditional);
  return order;
}

function parseAllStyleBlocks(svgNoComments) {
  const styleRules = [];
  const fontFaceBlocks = [];
  let order = 0;
  for (const m of svgNoComments.matchAll(PAIRED_STYLE_RE)) {
    const mediaVal = (m[1] ? parseTagAttributes(m[1]).media ?? '' : '').trim().toLowerCase();
    const conditional = Boolean(mediaVal && mediaVal !== 'all');
    order = parseStyleRules(m[2].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1'), order, conditional, styleRules, fontFaceBlocks);
  }
  return { styleRules, fontFaceBlocks };
}

function parseOpeningTagSpecs(svgNoComments) {
  const results = [];
  const stripped = stripDeprecatedSvgFonts(svgNoComments.replace(PAIRED_STYLE_RE, ''));
  for (const m of stripped.matchAll(OPENING_TAG_RE)) {
    const tagName = m[1].toLowerCase();
    if (tagName === 'font-face' || tagName === 'font' || tagName === 'style' || !m[2]) continue;
    const attrs = parseTagAttributes(m[2]);
    const styleSpec = attrs.style ? parseFontSpec(attrs.style) : null;
    const families = styleSpec?.families.length ? styleSpec.families : parseFamilyList(attrs['font-family']);
    if (!families.length) continue;
    results.push({
      families,
      weightExplicit: styleSpec?.weight != null ? styleSpec.weightExplicit : attrs['font-weight'] != null,
      weight: styleSpec?.weight ?? (attrs['font-weight'] != null ? normalizeWeight(attrs['font-weight']) : 400),
      style: styleSpec?.style ?? (attrs['font-style'] != null ? normalizeStyle(attrs['font-style']) : 'normal'),
    });
  }
  return results;
}

function selectorSpecificity(sel) {
  const s = sel.trim().replace(/::[a-zA-Z_-][\w-]*/g, '');
  const idRe = /#[a-zA-Z_-][\w-]*/g;
  const clsRe = /(?:\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|:[a-zA-Z_-][\w-]*(?:\([^)]*\))?)/g;
  const ids = (s.match(idRe) ?? []).length;
  const classes = (s.match(clsRe) ?? []).length;
  const tags = (s.replace(idRe, '').replace(clsRe, '').match(/\b[a-zA-Z][\w-]*\b/g) ?? []).length;
  return ids * 10000 + classes * 100 + tags;
}

/**
 * Parse SVG XML into a Document, escaping CDATA blocks if raw XML parsing fails (RULES.md).
 *
 * @param {string} svgText
 * @returns {Document}
 */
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

function walkSvgTextNodes(doc, { onFaceEl, onText, onEmptyFace }) {
  function walk(el, inFace, inCp, preserveSpace, lang) {
    const tag = el.localName;
    if (tag === 'font') return;

    const xmlSpace = el.getAttribute('xml:space');
    const nextSpace = xmlSpace === 'preserve' ? true : xmlSpace === 'default' ? false : preserveSpace;
    const rawLang = el.getAttribute('xml:lang') ?? el.getAttribute('lang');
    const nextLang = rawLang != null ? rawLang.trim() : lang;

    const isFaceTag = FACE_TAGS.has(tag);
    const isDescTag = DESC_TAGS.has(tag);
    if (isFaceTag && onFaceEl) onFaceEl(el);

    const nextFace = isDescTag || tag === 'style' || tag === 'script' ? false : isFaceTag || inFace;
    const nextCp = isFaceTag || isDescTag || inCp;
    let hasChildEl = false;
    let hasSigText = false;

    for (const child of el.childNodes) {
      if (child.nodeType === 1) {
        hasChildEl = true;
        walk(child, nextFace, nextCp, nextSpace, nextLang);
      } else if ((child.nodeType === 3 || child.nodeType === 4) && (nextFace || nextCp)) {
        const text = child.nodeValue;
        if (text && (nextSpace || /[^ \t\r\n]/.test(text))) {
          hasSigText = true;
          onText({ el, text, inFace: nextFace, inCp: nextCp, lang: nextLang });
        }
      }
    }
    if (onEmptyFace && isFaceTag && !hasSigText && !hasChildEl) onEmptyFace(el);
  }
  walk(doc.documentElement, false, false, false, '');
}

function buildSelectorEntries(styleRules) {
  const entries = [];
  for (const rule of styleRules) {
    for (const part of scanCssTopLevel(rule.selector, { splitChar: ',', trackParens: true }).chunks) {
      const sel = part.trim();
      if (!sel || sel.includes(':hover') || sel.includes(':focus')) continue;
      entries.push({
        sel, specificity: selectorSpecificity(sel), order: rule.order,
        conditional: rule.conditional, fontSpec: rule.fontSpec,
      });
    }
  }
  return entries.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
}

function applySpec(state, spec, isRule) {
  const prio = (imp) => (imp ? (isRule ? 3 : 4) : isRule ? 1 : 2);
  const fp = prio(spec.familyImportant);
  const wp = prio(spec.weightImportant);
  const sp = prio(spec.styleImportant);
  if (spec.families.length && fp >= state.famPrio) {
    state.family = spec.families[0];
    state.famPrio = fp;
  }
  if (spec.weight != null && wp >= state.weightPrio) {
    state.weight = spec.weight;
    state.weightExplicit = spec.weightExplicit;
    state.weightPrio = wp;
  }
  if (spec.style != null && sp >= state.stylePrio) {
    state.style = spec.style;
    state.stylePrio = sp;
  }
}

function extractDomTextFacesFromDoc(doc, styleRules) {
  if (!isValidSvgDoc(doc)) return null;
  const selectorEntries = buildSelectorEntries(styleRules);
  const memo = new Map();
  const toFace = ({ family, weight, weightExplicit, style }) => ({ family, weight, weightExplicit, style });

  function resolveInherited(el) {
    if (!el || el.nodeType !== 1) return { base: INITIAL_FACE, cond: null, inFont: false };
    const cached = memo.get(el);
    if (cached) return cached;

    const parent = resolveInherited(el.parentElement);
    if (parent.inFont || el.localName === 'font') {
      const res = { base: parent.base, cond: parent.cond, inFont: true };
      memo.set(el, res);
      return res;
    }

    const base = { ...parent.base, famPrio: 0, weightPrio: 0, stylePrio: 0 };
    let cond = parent.cond ? { ...parent.cond, famPrio: 0, weightPrio: 0, stylePrio: 0 } : null;

    // 1. Presentation attributes (priority 0, overrides inherited baseline)
    const aFamList = parseFamilyList(el.getAttribute('font-family'));
    const aWeight = el.getAttribute('font-weight');
    const aStyle = el.getAttribute('font-style');
    if (aFamList.length || aWeight != null || aStyle != null) {
      const applyAttr = (s) => {
        if (aFamList.length) s.family = aFamList[0];
        if (aWeight != null) { s.weight = normalizeWeight(aWeight); s.weightExplicit = true; }
        if (aStyle != null) s.style = normalizeStyle(aStyle);
      };
      applyAttr(base);
      if (cond) applyAttr(cond);
    }

    // 2. Pre-sorted <style> rules (priority 1 normal, 3 !important)
    for (const entry of selectorEntries) {
      let matched = false;
      try { matched = el.matches(entry.sel); } catch {}
      if (!matched) continue;
      if (entry.conditional) {
        if (!cond) cond = { ...base };
        applySpec(cond, entry.fontSpec, true);
      } else {
        applySpec(base, entry.fontSpec, true);
        if (cond) applySpec(cond, entry.fontSpec, true);
      }
    }

    // 3. Inline style attribute (priority 2 normal, 4 !important)
    const inlineStyle = el.getAttribute('style');
    if (inlineStyle) {
      const spec = parseFontSpec(inlineStyle);
      applySpec(base, spec, false);
      if (cond) applySpec(cond, spec, false);
    }

    const baseFace = toFace(base);
    let condFace = cond ? toFace(cond) : null;
    if (condFace && condFace.family === baseFace.family && condFace.weight === baseFace.weight &&
        condFace.style === baseFace.style && condFace.weightExplicit === baseFace.weightExplicit) {
      condFace = null;
    }

    const res = { base: baseFace, cond: condFace, inFont: false };
    memo.set(el, res);
    return res;
  }

  const faces = [];
  let hasTextElements = false;
  const recordEl = (el) => {
    const resolved = resolveInherited(el);
    if (resolved.inFont) return;
    if (resolved.base.family) faces.push(resolved.base);
    if (resolved.cond?.family) faces.push(resolved.cond);
  };

  walkSvgTextNodes(doc, {
    onFaceEl: () => { hasTextElements = true; },
    onText: ({ el, inFace }) => { if (inFace) recordEl(el); },
    onEmptyFace: recordEl,
  });
  return { faces, hasTextElements };
}

function parseViewBoxDims(vbStr) {
  if (!vbStr) return null;
  const parts = vbStr.trim().split(/[\s,]+/);
  if (parts.length !== 4 || !parts.every((p) => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(p) && Number.isFinite(Number(p)))) {
    return null;
  }
  const w = Number(parts[2]);
  const h = Number(parts[3]);
  return w > 0 && h > 0 && w < 1e5 && h < 1e5 ? { width: w, height: h } : null;
}

function parseCssLengthPx(raw) {
  const m = String(raw ?? '').trim().match(/^(\d+(?:\.\d+)?|\.\d+)(px|in|cm|mm|pt|pc)?$/i);
  if (!m) return null;
  const px = Number(m[1]) * LENGTH_UNITS[(m[2] ?? '').toLowerCase()];
  return Number.isFinite(px) && px > 0 && px < 1e5 ? px : null;
}

function parseAttrDims(wStr, hStr) {
  const width = parseCssLengthPx(wStr);
  const height = parseCssLengthPx(hStr);
  return width != null && height != null ? { width, height } : null;
}

/**
 * Extract intrinsic SVG width and height from `viewBox` or validated absolute
 * `width`/`height` attributes. Uses `doc` when provided; otherwise inspects
 * the root `<svg ...>` start tag without invoking `DOMParser`.
 *
 * @param {string} svgText
 * @param {Document | null} [doc=null]
 * @returns {{width: number|null, height: number|null}}
 */
export function extractSvgDimensions(svgText, doc = null) {
  if (doc) {
    const svgEl = doc.documentElement;
    if (!svgEl || svgEl.localName !== 'svg') return { width: null, height: null };
    const vbAttr = svgEl.getAttribute('viewBox');
    if (vbAttr != null) {
      const vbParsed = parseViewBoxDims(vbAttr);
      if (vbParsed) return vbParsed;
    } else {
      const vb = svgEl.viewBox?.baseVal;
      if (vb?.width > 0 && vb?.height > 0 && vb.width < 1e5 && vb.height < 1e5) {
        return { width: vb.width, height: vb.height };
      }
    }
    return parseAttrDims(svgEl.getAttribute('width'), svgEl.getAttribute('height')) ?? { width: null, height: null };
  }

  const stripped = String(svgText ?? '').replace(
    /^(?:\s+|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE\b[^>[\]]*(?:\[[\s\S]*?\][^>]*)?>)+/i,
    '',
  );
  const m = stripped.match(SVG_ROOT_RE);
  if (!m?.[1]) return { width: null, height: null };
  const attrs = parseTagAttributes(m[1]);
  return parseViewBoxDims(attrs.viewbox) ?? parseAttrDims(attrs.width, attrs.height) ?? { width: null, height: null };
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
  if (!isValidSvgDoc(doc)) return null;

  const chars = new Set();
  walkSvgTextNodes(doc, {
    onText: ({ text, inCp, lang }) => {
      if (!inCp) return;
      for (const ch of text) chars.add(ch.codePointAt(0));
      if (!includeCaseVariants) return;
      let upper, lower;
      try {
        upper = lang ? text.toLocaleUpperCase(lang) : text.toUpperCase();
        lower = lang ? text.toLocaleLowerCase(lang) : text.toLowerCase();
      } catch {
        upper = text.toUpperCase();
        lower = text.toLowerCase();
      }
      for (const ch of upper) chars.add(ch.codePointAt(0));
      for (const ch of lower) chars.add(ch.codePointAt(0));
    },
  });

  for (let cp = 0x20; cp <= 0x7e; cp++) chars.add(cp);
  return chars;
}

function collectFamilies(styleRules, openingTagSpecs) {
  const families = new Set();
  for (const rule of styleRules) for (const fam of rule.fontSpec.families) families.add(fam);
  for (const tagSpec of openingTagSpecs) for (const fam of tagSpec.families) families.add(fam);
  return [...families];
}

function collectEmbeddedFaces(fontFaceBlocks) {
  const embedded = new Set();
  for (const block of fontFaceBlocks) {
    let src = null, famRaw = '', weightRaw, styleRaw;
    eachCssDecl(block, (prop, val) => {
      if (prop === 'src') src = val;
      else if (prop === 'font-family') famRaw = val;
      else if (prop === 'font-weight') weightRaw = val;
      else if (prop === 'font-style') styleRaw = val;
    });
    if (!src || !/\bdata:/i.test(src)) continue;
    const families = parseFamilyList(famRaw);
    if (families.length) {
      embedded.add(faceKey({ family: families[0], weight: normalizeWeight(weightRaw), style: normalizeStyle(styleRaw) }));
    }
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
    if (!prev) faces.set(key, { family, weight, style, weightExplicit });
    else if (weightExplicit && !prev.weightExplicit) prev.weightExplicit = true;
  }

  if (domResult) for (const f of domResult.faces) add(f.family, f.weight, f.style, f.weightExplicit);

  // When a valid DOM has text elements, treat DOM-resolved faces as authoritative
  // for observed families so CSS rules / wrapper tags don't emit phantom 400s.
  for (const rule of styleRules) {
    const spec = rule.fontSpec;
    if (!spec.families.length) continue;
    const fam = spec.families[0];
    if (!domFamilies?.has(fam.toLowerCase())) add(fam, spec.weight ?? 400, spec.style ?? 'normal', spec.weightExplicit);
  }
  for (const tagSpec of openingTagSpecs) {
    const fam = tagSpec.families[0];
    if (!domFamilies?.has(fam.toLowerCase())) add(fam, tagSpec.weight, tagSpec.style, tagSpec.weightExplicit);
  }
  return [...faces.values()];
}

function parseStaticSvg(svgText) {
  const noComments = stripXmlComments(svgText);
  return { noComments, ...parseAllStyleBlocks(noComments), openingTagSpecs: parseOpeningTagSpecs(noComments) };
}

/** Find every distinct non-generic font-family referenced in an SVG (excluding comments and `@font-face`). */
export function extractFontFamilies(svgText) {
  const { styleRules, openingTagSpecs } = parseStaticSvg(svgText);
  return collectFamilies(styleRules, openingTagSpecs);
}

/** Extract already-embedded data-URI `@font-face` keys so reprocessing is idempotent. */
export function extractEmbeddedFontFaces(svgText) {
  const { fontFaceBlocks } = parseAllStyleBlocks(stripXmlComments(svgText));
  return collectEmbeddedFaces(fontFaceBlocks);
}

/** Extract every distinct font face (`{ family, weight, style, weightExplicit }`) referenced in the SVG. */
export function extractFontFaceSpecs(svgText) {
  const { styleRules, openingTagSpecs } = parseStaticSvg(svgText);
  const doc = typeof DOMParser !== 'undefined' ? parseXmlDocSafe(svgText) : null;
  return collectFaceSpecs({ styleRules, openingTagSpecs, doc });
}

/** Extract every distinct font face (`{ family, weight, style }`) referenced in the SVG. */
export function extractFontFaces(svgText) {
  return extractFontFaceSpecs(svgText).map(({ family, weight, style }) => ({ family, weight, style }));
}

/** Detect deprecated SVG `<font>` glyph blocks outside XML comments. */
export function hasDeprecatedSvgFonts(svgText) {
  return /<font(?=[\s/>])/i.test(stripXmlComments(svgText));
}

/** Strip deprecated SVG `<font>` elements while preserving XML comments and intervening markup. */
export function stripDeprecatedSvgFonts(svgText) {
  return svgText.replace(DEPRECATED_FONT_MATCHER, (match) => (match.startsWith('<!--') ? match : ''));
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
  const { noComments, styleRules, fontFaceBlocks, openingTagSpecs } = parseStaticSvg(svgText);
  const doc = typeof DOMParser !== 'undefined' ? parseXmlDocSafe(svgText) : null;
  const valid = /<svg(?=[\s/>])/i.test(noComments) && (!doc || isValidSvgDoc(doc));
  return {
    valid,
    dimensions: extractSvgDimensions(svgText, doc),
    families: collectFamilies(styleRules, openingTagSpecs),
    faceSpecs: collectFaceSpecs({ styleRules, openingTagSpecs, doc }),
    embeddedFaces: collectEmbeddedFaces(fontFaceBlocks),
    hasDeprecatedFonts: /<font(?=[\s/>])/i.test(noComments),
    codepoints: valid && doc ? extractUsedCodepointsFromDoc(doc, /text-transform|small-caps/i.test(noComments)) : null,
  };
}
