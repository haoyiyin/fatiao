function escTitle(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// ponytail: system fonts only; no webfont loading — the print window cannot run JS, so nothing may depend on document.fonts.ready. Upgrade to webfont @font-face + document.fonts.ready when JS is enabled in the PDF window.
// ponytail: complete-document injection is regex/string based, not a full HTML parser. It skips
// matches inside <!-- comments -->, <script>…</script> and <style>…</style> via range exclusion,
// so a literal "</head>" inside a script string won't be mistaken for the real closing tag.
// Pathological markup we do NOT handle safely: unclosed comments/scripts/styles, nested
// script/style confusion, or a ">" inside an attribute value that looks like tag end.
// Upgrade path: parse with a real HTML parser (e.g. linkedom/parse5) when available in this bundle.

// Color emoji: Chromium falls back to the system emoji font by itself (measured: emoji in a
// printToPDF page come out as colour Type3 glyphs), but naming the emoji faces makes the intent
// explicit and keeps the guarantee if a future print path stops doing system fallback. This was
// the difference between our PDFs and a hand-written ReportLab one from an agent session, where
// emoji landed in a CJK font without those glyphs and printed as tofu boxes.
const FRAGMENT_STYLE =
  'body{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC","SimSun","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif;margin:0;padding:0}img{max-width:100%}'

// Injected for complete documents: low-priority fallback, does NOT override author's
// body/div font-family (html is inherited, body/div directly set wins). We append the
// same CJK chain on `html` plus `:lang(zh|ja|ko)` so unstyled content and CJK-tagged
// elements get CJK glyphs; author Latin-only body rule still wins for Latin but system
// fallback covers missing CJK glyphs where possible. Separate slice will add per-run
// inline fallbacks for renderer-produced spans. No @import, no <link>, no <script>.
const COMPLETE_CSS =
  'html{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC","SimSun","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif}' +
  ':lang(zh),:lang(ja),:lang(ko){font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC","SimSun","Segoe UI Emoji","Apple Color Emoji","Noto Color Emoji",sans-serif}' +
  'img{max-width:100%}'

export type PdfPrintFormat = 'doc' | 'sheet' | 'deck'

// Page-break rules shared by every print profile: repeat table headers across
// pages, keep rows / images / merged cells intact, keep headings attached to
// their following content, and avoid splitting a table where possible.
const PAGE_BREAK_RULES =
  'thead{display:table-header-group}' +
  'tr,img{break-inside:avoid}' +
  'h1,h2,h3,h4,h5,h6{break-after:avoid}' +
  'table{break-inside:avoid}' +
  'td[colspan],td[rowspan],th[colspan],th[rowspan]{break-inside:avoid}'

// Per-format print profiles. Each carries a DISTINCTIVE @page size/orientation
// rule (the selfcheck asserts the three are mutually exclusive) plus the shared
// page-break rules; the deck profile additionally pins one slide per page.
// ponytail: the deck profile assumes the default 16:9 (1280x720) slide canvas. A deck that pins
// its own @page (renderDeck data-deck-print / imported decks, e.g. 960x720) keeps it - the
// profile tag is injected after the author styles, so without the guard its size silently won the
// sheet and the vector fallback printed on the wrong paper (E3 review). Placeholder size only
// remains for decks that declare no @page at all.
const DECK_SLIDE_RULES =
  '.slide{break-after:page;break-inside:avoid;overflow:visible}.slide:last-child{break-after:auto}'
const PROFILE_CSS: Record<PdfPrintFormat, string> = {
  doc: '@page{size:A4 portrait;margin:2cm 1.5cm}' + PAGE_BREAK_RULES,
  // ponytail: NOT YET REACHABLE — there is no spreadsheet→PDF export path today. The only producers
  // of `format` are ensurePdfGenerated (markdown → 'doc') and ensureHtmlPdfGenerated (html / 'deck'
  // content), and resolveExportFormat (artifact/export.ts) never returns pdf for
  // content.format === 'sheet'. Kept so a future sheet→PDF export stays a one-line caller change;
  // do NOT read this entry as evidence that spreadsheet→PDF exists. It becomes live only when a
  // caller passes { format: 'sheet' } — e.g. resolveExportFormat gaining a pdf branch for
  // ArtifactContent 'sheet', or an artifact:export PDF path for xlsx cards.
  sheet: '@page{size:A4 landscape;margin:0.6cm}' + PAGE_BREAK_RULES,
  deck: '@page{size:1920px 1080px;margin:0}' + PAGE_BREAK_RULES + DECK_SLIDE_RULES,
}

/** Deck profile for a document that declares its own @page: keep the page breaks, drop the size. */
const DECK_PROFILE_CSS_WITH_AUTHOR_PAGE = PAGE_BREAK_RULES + DECK_SLIDE_RULES

const MARKER_ATTR = 'data-fatiao-wrap'
const MARKER_STYLE_VAL = 'cjk'
const MARKER_META_VAL = 'charset'
const MARKER_PROFILE_VAL = 'profile'
const FORMAT_ATTR = 'data-fatiao-format'

function hasCharset(html: string): boolean {
  // respect ignored ranges so a commented-out <meta charset> doesn't count
  const ranges = collectIgnoredRanges(html)
  const re = /<meta[^>]*charset\s*=/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    if (!isIgnored(m.index, ranges)) return true
  }
  return false
}

function hasStyleMarker(html: string): boolean {
  // unambiguous idempotence marker for our injected style
  return html.includes(MARKER_ATTR) && html.includes(MARKER_STYLE_VAL)
  // tighter check: /<style[^>]*data-fatiao-wrap\s*=\s*["']cjk["']/i would also work
}

function profileStyleTag(format: PdfPrintFormat, authorPageSize = false): string {
  const css = format === 'deck' && authorPageSize ? DECK_PROFILE_CSS_WITH_AUTHOR_PAGE : PROFILE_CSS[format]
  return `<style ${MARKER_ATTR}="${MARKER_PROFILE_VAL}" ${FORMAT_ATTR}="${format}">${css}</style>`
}

/** End index (exclusive) of a quoted CSS string starting at `start` (the opening quote). */
function cssStringEnd(css: string, start: number): number {
  const quote = css[start]
  for (let i = start + 1; i < css.length; i++) {
    if (css[i] === '\\') { i++; continue }
    if (css[i] === quote) return i + 1
  }
  return css.length
}

/** Index of the `}` matching the `{` at `open`, or -1 when unbalanced. */
function cssBlockEnd(css: string, open: number): number {
  let depth = 0
  for (let i = open; i < css.length; i++) {
    const ch = css[i]
    if (ch === '"' || ch === "'") { i = cssStringEnd(css, i) - 1; continue }
    if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return i
  }
  return -1
}

/** CSS comments are inert. An unterminated one swallows the rest of the sheet (CSS rule). */
function stripCssComments(css: string): string {
  let out = ''
  let i = 0
  for (;;) {
    const start = css.indexOf('/*', i)
    if (start === -1) return out + css.slice(i)
    out += css.slice(i, start) + ' '
    const end = css.indexOf('*/', start + 2)
    if (end === -1) return out
    i = end + 2
  }
}

/** Would this one media query apply while Chromium renders for print? */
function mediaAppliesToPrint(query: string): boolean {
  const m = /^\s*(not\s+|only\s+)?([a-z-]+)?/i.exec(query)
  const type = (m && m[2] ? m[2] : '').toLowerCase()
  if (!type) return true // feature-only query — assume print can match
  const negated = /^not/i.test(m && m[1] ? m[1] : '')
  return negated
    ? type !== 'print' && type !== 'all' // `@media not screen` still applies on paper; `not print` does not
    : type === 'print' || type === 'all'
}

// at-rules whose block may hold nested rules (an @page inside them is gated by their condition)
const NESTED_AT_RULES = new Set(['media', 'supports', 'layer', 'container', 'scope', 'document'])

/**
 * True when an @page block declares the `size` property. The property NAME is compared exactly and
 * case-insensitively (CSS property names are case-insensitive): `font-size`, `background-size`,
 * `resize` etc. are NOT page-size declarations. Nested at-rules (@top-left{…}) are skipped.
 */
function pageBlockDeclaresSize(block: string): boolean {
  let i = 0
  while (i < block.length) {
    const ch = block[i]
    if (ch === ';' || /\s/.test(ch)) { i++; continue }
    if (ch === '@' || ch === '{') {
      // nested at-rule (@top-left{…}) / malformed block: skip to its matching brace
      const open = ch === '{' ? i : block.indexOf('{', i)
      if (open === -1) return false
      const close = cssBlockEnd(block, open)
      if (close === -1) return false
      i = close + 1
      continue
    }
    if (ch === '"' || ch === "'") { i = cssStringEnd(block, i); continue }
    // a declaration: name up to ':', value up to the next top-level ';' / '{' / '}'
    let j = i
    while (j < block.length && block[j] !== ':' && block[j] !== ';' && block[j] !== '{' && block[j] !== '}') j++
    if (j >= block.length) return false
    if (block[j] === ':') {
      if (block.slice(i, j).trim().toLowerCase() === 'size') return true
      let k = j + 1
      let depth = 0
      while (k < block.length) {
        const c = block[k]
        if (c === '"' || c === "'") { k = cssStringEnd(block, k); continue }
        if (c === '(') depth++
        else if (c === ')') depth = Math.max(0, depth - 1)
        else if (depth === 0 && (c === ';' || c === '{' || c === '}')) break
        k++
      }
      i = k
      continue
    }
    i = j // ';' / '{' / '}' — the loop head handles it
  }
  return false
}

/** True when the stylesheet has an @page size that printToPDF would actually apply. */
function cssDeclaresPrintPageSize(rawCss: string): boolean {
  return scanCssRules(stripCssComments(rawCss))
}

function scanCssRules(css: string): boolean {
  let i = 0
  while (i < css.length) {
    const ch = css[i]
    if (ch === '"' || ch === "'") { i = cssStringEnd(css, i); continue }
    if (ch === '{') {
      // a style-rule block at this level: declarations inside cannot carry @page
      const end = cssBlockEnd(css, i)
      if (end === -1) return false
      i = end + 1
      continue
    }
    if (ch !== '@') { i++; continue }
    const name = /^@([a-z-]+)/i.exec(css.slice(i, i + 32))
    if (!name) { i++; continue }
    const brace = css.indexOf('{', i)
    const semi = css.indexOf(';', i)
    if (brace === -1 || (semi !== -1 && semi < brace)) {
      // statement at-rule (@import, @charset, @layer a, b; …)
      if (semi === -1) return false
      i = semi + 1
      continue
    }
    const end = cssBlockEnd(css, brace)
    if (end === -1) return false
    const key = name[1].toLowerCase()
    if (key === 'page') {
      if (pageBlockDeclaresSize(css.slice(brace + 1, end))) return true
    } else if (NESTED_AT_RULES.has(key)) {
      const applies = key !== 'media'
        || css.slice(i + name[0].length, brace).split(',').some(mediaAppliesToPrint)
      if (applies && scanCssRules(css.slice(brace + 1, end))) return true
    }
    i = end + 1
  }
  return false
}

/**
 * True when the document declares its own @page SIZE that wins in print. The two comment syntaxes
 * are context-specific and NOT interchangeable: outside <style> only HTML comments (`<!-- … -->`,
 * including the spec-legal `--!>` close) are inert; inside <style> only CSS comments (slash-star …
 * star-slash) are — CDO/CDC (`<!--` / `-->`) are ignored tokens in CSS, so a rule between them
 * stays live (real Chromium print honours it). An @page under a media query that cannot match print
 * (`@media screen`) is inert too and must not suppress the profile — the same holds for a `<style>`
 * element whose `media` attribute gates the whole sheet (`<style media="screen">` is print-inert).
 */
function hasAuthorPageSize(html: string): boolean {
  const re = /<!--[\s\S]*?--!?>|<script[\s>][\s\S]*?<\/\s*script\s*>|<style(\s[^>]*)?>([\s\S]*?)<\/\s*style\s*>/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    if (m[2] !== undefined && styleMediaAppliesToPrint(m[1] ?? '') && cssDeclaresPrintPageSize(m[2])) return true
  }
  return false
}

/** Would a <style media="…"> attribute let this sheet apply while printing? */
function styleMediaAppliesToPrint(attrs: string): boolean {
  // The attribute NAME is anchored to a real boundary (`^` or whitespace) and NOT `\b`: `-` is a
  // non-word char, so `\bmedia` matched inside `data-media=` / `x-media=`, and a screen-only-looking
  // non-attribute silently suppressed a real author `@page` (E3's whole guard rests on this scanner).
  const m = /(?:^|\s)media\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
  if (!m) return true
  return (m[2] ?? m[3] ?? m[4] ?? '').split(',').some(mediaAppliesToPrint)
}

function hasProfileMarker(html: string, format: PdfPrintFormat): boolean {
  return html.includes(`${FORMAT_ATTR}="${format}"`)
}

type Range = [number, number]

function collectIgnoredRanges(html: string): Range[] {
  const ranges: Range[] = []
  // comments
  const commentRe = /<!--[\s\S]*?-->/g
  let m: RegExpExecArray | null
  while ((m = commentRe.exec(html))) ranges.push([m.index, m.index + m[0].length])
  // script and style blocks (case-insensitive)
  const scriptRe = /<script[\s>][\s\S]*?<\/\s*script\s*>/gi
  while ((m = scriptRe.exec(html))) ranges.push([m.index, m.index + m[0].length])
  const styleRe = /<style[\s>][\s\S]*?<\/\s*style\s*>/gi
  while ((m = styleRe.exec(html))) ranges.push([m.index, m.index + m[0].length])
  ranges.sort((a, b) => a[0] - b[0])
  return ranges
}

function isIgnored(pos: number, ranges: Range[]): boolean {
  for (const [s, e] of ranges) {
    if (pos >= s && pos < e) return true
    if (pos < s) return false
  }
  return false
}

function findTagOpen(html: string, tag: string, ranges: Range[]): { index: number; end: number } | null {
  const re = new RegExp('<' + tag + '(?:\\s[^>]*)?>', 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    if (!isIgnored(m.index, ranges)) return { index: m.index, end: m.index + m[0].length }
  }
  return null
}

function findTagClose(html: string, tag: string, ranges: Range[]): { index: number; end: number } | null {
  const re = new RegExp('</\\s*' + tag + '\\s*>', 'gi')
  let m: RegExpExecArray | null
  while ((m = re.exec(html))) {
    if (!isIgnored(m.index, ranges)) return { index: m.index, end: m.index + m[0].length }
  }
  return null
}

function hasTagOutsideIgnored(html: string, tag: string): boolean {
  const ranges = collectIgnoredRanges(html)
  return findTagOpen(html, tag, ranges) !== null
}

export function wrapHtmlDocument(html: string, opts?: { title?: string; format?: PdfPrintFormat }): string {
  const hasHtml = hasTagOutsideIgnored(html, 'html')
  const hasHead = hasTagOutsideIgnored(html, 'head')
  const format = opts && opts.format ? opts.format : undefined
  // A deck that states its own @page size keeps it; see DECK_PROFILE_CSS_WITH_AUTHOR_PAGE.
  const deckKeepsAuthorPage = format === 'deck' && hasAuthorPageSize(html)
  // fragment: no <html> and no <head> outside ignored regions → wrap
  if (!hasHtml && !hasHead) {
    const title = opts && opts.title ? `<title>${escTitle(opts.title)}</title>` : ''
    const profileTag = format ? profileStyleTag(format, deckKeepsAuthorPage) : ''
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">${title}<style>${FRAGMENT_STYLE}</style>${profileTag}</head><body>${html}</body></html>`
  }

  // complete document path — inject into existing <head> (or synthesize one)
  const ranges = collectIgnoredRanges(html)
  const metaTag = !hasCharset(html) ? `<meta charset="utf-8" ${MARKER_ATTR}="${MARKER_META_VAL}">` : ''
  // Only documents whose own stack already covers CJK/emoji may keep their typography untouched. An
  // artifact (a deck) declares its own fonts, and injecting `html{font-family:...}` after it silently WON
  // the cascade for anything inheriting from `html` - a deck then printed in Segoe UI/YaHei even with its
  // webfonts inlined, which is exactly the "fonts lost on export" the user reported. A document with a
  // Latin-only stack still gets the CJK/emoji safety net (that was the original tofu-box fix).
  const stackCoversCjk = /Noto Sans SC|Noto Serif SC|Source Han|Microsoft YaHei|PingFang|SimSun|Hiragino|Segoe UI Emoji|Apple Color Emoji|Noto Color Emoji/i.test(html)
  const styleTag = !stackCoversCjk && !hasStyleMarker(html) && !html.includes(FRAGMENT_STYLE)
    ? `<style ${MARKER_ATTR}="${MARKER_STYLE_VAL}">${COMPLETE_CSS}</style>`
    : ''
  const profileTag = format && !hasProfileMarker(html, format) ? profileStyleTag(format, deckKeepsAuthorPage) : ''

  if (!metaTag && !styleTag && !profileTag) return html

  const headOpen = findTagOpen(html, 'head', ranges)
  if (headOpen) {
    const headClose = findTagClose(html, 'head', ranges)
    let out = html
    if (headClose) {
      // meta charset must be first in <head>; styles go before </head> (low-priority, after author styles)
      if (metaTag) {
        out = out.slice(0, headOpen.end) + metaTag + out.slice(headOpen.end)
      }
      const shiftedClose = headClose.index + metaTag.length
      out = out.slice(0, shiftedClose) + styleTag + profileTag + out.slice(shiftedClose)
    } else {
      // malformed: <head> without </head> — inject after head open
      out = out.slice(0, headOpen.end) + metaTag + styleTag + profileTag + out.slice(headOpen.end)
    }
    return out
  }

  // has <html> but no <head> → synthesize <head> right after <html …>
  const htmlOpen = findTagOpen(html, 'html', ranges)
  if (htmlOpen) {
    const parts: string[] = []
    if (metaTag) parts.push(metaTag)
    if (styleTag) parts.push(styleTag)
    if (profileTag) parts.push(profileTag)
    const headBlock = `<head>${parts.join('')}</head>`
    return html.slice(0, htmlOpen.end) + headBlock + html.slice(htmlOpen.end)
  }

  // fallback: has <head> was false but hasHead true shouldn't reach here; treat as fragment-like
  return html
}
