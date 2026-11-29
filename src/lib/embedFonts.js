/**
 * Inject @font-face rules into the SVG's <style> block, or create one if missing.
 * Font objects may come from Fontsource or local/uploaded files.
 */

function cssEscape(s) {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/[\r\n]+/g, ' ')
    .replace(/\]\]>/g, ']]\\3e ');
}

function xmlEscapeStyleText(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function isUnconditionalMedia(attrs) {
  const m = attrs.match(/\bmedia\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (!m) return true;
  const val = (m[1] ?? m[2] ?? '').trim().toLowerCase();
  return !val || val === 'all' || val === 'screen';
}

function findCommentSpans(svgText) {
  return [...svgText.matchAll(/<!--[\s\S]*?-->/g)].map((cm) => [
    cm.index,
    cm.index + cm[0].length,
  ]);
}

function isInSpans(pos, spans) {
  return spans.some(([start, end]) => pos >= start && pos < end);
}

/**
 * Find the byte index inside a CSS string immediately after any leading
 * `@charset ...;` / `@import ...;` at-rules and whitespace/comments so injected
 * `@font-face` rules never precede `@import` or `@charset`.
 */
function findPostAtRuleOffset(cssText) {
  let i = 0;
  while (i < cssText.length) {
    while (i < cssText.length && /\s/.test(cssText[i])) i++;
    if (cssText.startsWith('/*', i)) {
      const end = cssText.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    const lowerHead = cssText.slice(i, i + 8).toLowerCase();
    if (lowerHead === '@charset' || lowerHead.startsWith('@import')) {
      let quote = null;
      let paren = 0;
      let j = i;
      while (j < cssText.length) {
        const ch = cssText[j];
        if (quote) {
          if (ch === '\\') {
            j += 2;
            continue;
          }
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '(') {
          paren++;
        } else if (ch === ')' && paren > 0) {
          paren--;
        } else if (ch === ';' && paren === 0) {
          j++;
          break;
        }
        j++;
      }
      i = j;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Embed @font-face rules for `fonts` into `svgText`.
 *
 * @param {string} svgText
 * @param {Array<{family: string, weight: number, style?: string, italic?: boolean, mimeType?: string, cssFormat?: string, base64: string}>} fonts
 * @returns {string}
 */
export function embedFontFaces(svgText, fonts) {
  if (!fonts.length) return svgText;

  const rules = fonts
    .map((f) => {
      const fontStyle = f.style ?? (f.italic ? 'italic' : 'normal');
      const mime = f.mimeType ?? 'font/woff2';
      const fmt = f.cssFormat ?? 'woff2';
      return `@font-face{font-family:'${cssEscape(f.family)}';font-style:${fontStyle};font-weight:${f.weight};src:url(data:${mime};base64,${f.base64}) format('${fmt}');}`;
    })
    .join('');

  const commentSpans = findCommentSpans(svgText);

  // 1. Existing paired <style>...</style> with unconditional media
  const pairedRe = /<style\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/style>/gi;
  let styleMatch = null;
  for (const m of svgText.matchAll(pairedRe)) {
    if (!isInSpans(m.index, commentSpans) && isUnconditionalMedia(m[1])) {
      styleMatch = m;
      break;
    }
  }

  if (styleMatch) {
    const openEnd = styleMatch.index + styleMatch[0].indexOf('>') + 1;
    const body = styleMatch[2];
    const cdataLead = body.match(/^(\s*<!\[CDATA\[)/);
    if (cdataLead) {
      const afterCdata = body.slice(cdataLead[1].length);
      const insertRel = cdataLead[1].length + findPostAtRuleOffset(afterCdata);
      const pos = openEnd + insertRel;
      return svgText.slice(0, pos) + rules + svgText.slice(pos);
    }
    const insertRel = findPostAtRuleOffset(body);
    const pos = openEnd + insertRel;
    return svgText.slice(0, pos) + xmlEscapeStyleText(rules) + svgText.slice(pos);
  }

  // 2. Existing self-closing <style .../> with unconditional media
  const selfCloseStyleRe =
    /<style\b((?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*)\/\s*>/gi;
  for (const m of svgText.matchAll(selfCloseStyleRe)) {
    if (!isInSpans(m.index, commentSpans) && isUnconditionalMedia(m[1])) {
      const attrs = m[1].trimEnd();
      const replacement = `<style${attrs}>${xmlEscapeStyleText(rules)}</style>`;
      return svgText.slice(0, m.index) + replacement + svgText.slice(m.index + m[0].length);
    }
  }

  // 3. No usable <style> — insert one inside <svg ...> (expanding <svg .../> if self-closing)
  const svgOpenRe =
    /<svg\b((?:[^>"'/]|\/(?!\s*>)|"[^"]*"|'[^']*')*)(\s*\/)?\s*>/gi;
  let svgOpenMatch = null;
  for (const m of svgText.matchAll(svgOpenRe)) {
    if (!isInSpans(m.index, commentSpans)) {
      svgOpenMatch = m;
      break;
    }
  }
  if (!svgOpenMatch) return svgText;

  const insertTag = `<style>${xmlEscapeStyleText(rules)}</style>`;
  if (svgOpenMatch[2]) {
    const expanded = `<svg${svgOpenMatch[1]}>${insertTag}</svg>`;
    return (
      svgText.slice(0, svgOpenMatch.index) +
      expanded +
      svgText.slice(svgOpenMatch.index + svgOpenMatch[0].length)
    );
  }

  const pos = svgOpenMatch.index + svgOpenMatch[0].length;
  return svgText.slice(0, pos) + insertTag + svgText.slice(pos);
}
