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

const FRAGMENT_STYLE =
  'body{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif;margin:0;padding:0}img{max-width:100%}'

// Injected for complete documents: low-priority fallback, does NOT override author's
// body/div font-family (html is inherited, body/div directly set wins). We append the
// same CJK chain on `html` plus `:lang(zh|ja|ko)` so unstyled content and CJK-tagged
// elements get CJK glyphs; author Latin-only body rule still wins for Latin but system
// fallback covers missing CJK glyphs where possible. Separate slice will add per-run
// inline fallbacks for renderer-produced spans. No @import, no <link>, no <script>.
const COMPLETE_CSS =
  'html{font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif}' +
  ':lang(zh),:lang(ja),:lang(ko){font-family:-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif}' +
  'img{max-width:100%}'

const MARKER_ATTR = 'data-fatiao-wrap'
const MARKER_STYLE_VAL = 'cjk'
const MARKER_META_VAL = 'charset'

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

export function wrapHtmlDocument(html: string, opts?: { title?: string }): string {
  const hasHtml = hasTagOutsideIgnored(html, 'html')
  const hasHead = hasTagOutsideIgnored(html, 'head')
  // fragment: no <html> and no <head> outside ignored regions → wrap
  if (!hasHtml && !hasHead) {
    const title = opts && opts.title ? `<title>${escTitle(opts.title)}</title>` : ''
    return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">${title}<style>${FRAGMENT_STYLE}</style></head><body>${html}</body></html>`
  }

  // complete document path — inject into existing <head> (or synthesize one)
  const ranges = collectIgnoredRanges(html)
  const needCharset = !hasCharset(html)
  const needStyle = !hasStyleMarker(html) && !html.includes(FRAGMENT_STYLE)

  if (!needCharset && !needStyle) return html

  const headOpen = findTagOpen(html, 'head', ranges)
  if (headOpen) {
    const headClose = findTagClose(html, 'head', ranges)
    let out = html
    // insert style before </head> (low-priority, after author styles)
    if (needStyle) {
      const styleTag = `<style ${MARKER_ATTR}="${MARKER_STYLE_VAL}">${COMPLETE_CSS}</style>`
      if (headClose) {
        // recompute headClose on original html; offset not shifted yet for meta
        // do meta first at headOpen.end, then adjust headClose index
        if (needCharset) {
          const metaTag = `<meta charset="utf-8" ${MARKER_ATTR}="${MARKER_META_VAL}">`
          out = out.slice(0, headOpen.end) + metaTag + out.slice(headOpen.end)
          // headClose shifts by metaTag length
          const shiftedClose = headClose.index + metaTag.length
          out = out.slice(0, shiftedClose) + styleTag + out.slice(shiftedClose)
        } else {
          out = out.slice(0, headClose.index) + styleTag + out.slice(headClose.index)
        }
      } else {
        // malformed: <head> without </head> — inject after head open
        if (needCharset) {
          const metaTag = `<meta charset="utf-8" ${MARKER_ATTR}="${MARKER_META_VAL}">`
          out = out.slice(0, headOpen.end) + metaTag + styleTag + out.slice(headOpen.end)
        } else {
          out = out.slice(0, headOpen.end) + styleTag + out.slice(headOpen.end)
        }
      }
    } else if (needCharset) {
      const metaTag = `<meta charset="utf-8" ${MARKER_ATTR}="${MARKER_META_VAL}">`
      out = out.slice(0, headOpen.end) + metaTag + out.slice(headOpen.end)
    }
    return out
  }

  // has <html> but no <head> → synthesize <head> right after <html …>
  const htmlOpen = findTagOpen(html, 'html', ranges)
  if (htmlOpen) {
    const parts: string[] = []
    if (needCharset) parts.push(`<meta charset="utf-8" ${MARKER_ATTR}="${MARKER_META_VAL}">`)
    if (needStyle) parts.push(`<style ${MARKER_ATTR}="${MARKER_STYLE_VAL}">${COMPLETE_CSS}</style>`)
    const headBlock = `<head>${parts.join('')}</head>`
    return html.slice(0, htmlOpen.end) + headBlock + html.slice(htmlOpen.end)
  }

  // fallback: has <head> was false but hasHead true shouldn't reach here; treat as fragment-like
  return html
}
