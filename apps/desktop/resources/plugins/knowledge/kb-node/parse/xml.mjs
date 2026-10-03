// kb-node/parse/xml.mjs — tiny XML helpers (no DOM library, node:* only).
//
// The OOXML/EPUB extracts in this lane only need: entity decoding, "find every
// element with this local name in document order", and plain tag stripping.
// A full parser is unnecessary and would be a dependency.

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', hellip: '\u2026',
  mdash: '\u2014', ndash: '\u2013', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201c', rdquo: '\u201d', middot: '\u00b7', times: '\u00d7',
  deg: '\u00b0', laquo: '\u00ab', raquo: '\u00bb', euro: '\u20ac', pound: '\u00a3',
}

/** Decode XML/HTML entities: &amp; &#123; &#x1F; &nbsp; (basic named set). */
export function decodeEntities(str) {
  if (!str || str.indexOf('&') < 0) return str || ''
  return str.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (m, body) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = parseInt(hex ? body.slice(2) : body.slice(1), hex ? 16 : 10)
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m
      try { return String.fromCodePoint(code) } catch { return m }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : m
  })
}

/**
 * Find every element whose qualified name ends with `localName`, in document
 * order, returning its inner XML (`text`) and raw attribute string. Self-closing
 * elements yield `text: ''`. No nesting is tracked: this lane only uses it for
 * leaf-ish containers (`w:p`, `w:t`, `a:t`, `si`, `c`, `v`, `item`, `itemref`)
 * that the formats do not nest under the same name.
 *
 * @param {string} xml
 * @param {string} localName e.g. 'p' matches `<w:p>` / `<a:p>` but not `<w:pPr>`
 * @returns {Array<{qn:string, attrs:string, text:string, selfClosing:boolean}>}
 */
export function findElements(xml, localName) {
  const out = []
  if (!xml) return out
  const re = new RegExp(`<(([\\w.-]+:)?${localName})(\\s[^>]*?)?(/?)>`, 'g')
  let m
  while ((m = re.exec(xml))) {
    const qn = m[1]
    const attrs = (m[3] || '').trim()
    if (m[4] === '/') {
      out.push({ qn, attrs, text: '', selfClosing: true })
      continue
    }
    const closeTag = `</${qn}>`
    const close = xml.indexOf(closeTag, re.lastIndex)
    if (close < 0) break
    out.push({ qn, attrs, text: xml.slice(re.lastIndex, close), selfClosing: false })
    re.lastIndex = close + closeTag.length
  }
  return out
}

/** Attribute lookup from a raw attribute string (single/double quotes). */
export function getAttr(attrs, name) {
  if (!attrs) return null
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`)
  const m = re.exec(attrs)
  if (!m) return null
  return decodeEntities(m[2] !== undefined ? m[2] : m[3])
}

/** Strip all tags (script/style bodies removed) and decode entities. */
export function stripTags(html) {
  let s = String(html || '')
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
  s = s.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, ' ')
  s = s.replace(/<\s*(br|hr)\s*\/?>/gi, '\n')
  s = s.replace(/<\s*\/\s*(p|div|li|tr|h[1-6]|section|article|blockquote)\s*>/gi, '\n')
  s = s.replace(/<[^>]+>/g, '')
  return decodeEntities(s)
}

/** Collapse a stripped-text blob into trimmed non-empty lines. */
export function normalizeLines(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
}
