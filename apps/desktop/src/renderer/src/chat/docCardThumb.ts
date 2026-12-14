/**
 * docCardThumb — pure builders for the MD / table chat-card thumbnails.
 *
 * The chat card renders through one `sandbox=""` iframe (`ArtifactChatCard`). Its
 * srcDoc never inherits the parent App.css, so this module emits a fully
 * self-contained document on a fixed 640x360 design surface (the deck card uses
 * its own 1920x1080 builder; both live behind the same iframe).
 *
 * Four payload families are supported:
 *   document / word / pdf → markdown, top-level blocks truncated BEFORE rendering
 *   spreadsheet      → columns header + rows body
 *   sheet            → workbook's first tab through `tabToGrid`
 *   doc              → DocModel through the shared renderer
 *   file / office    → inline `previewHtml` when present, else text/code `previewText`
 *
 * Faces owned elsewhere (html/deck/image, pdf/image data) and content-free records
 * (app, bare office/file) return '' so the card can paint its static fallback face.
 * The card fallback must never blow up, so the public
 * entry points never throw on odd input.
 */
// Explicit .ts extensions: this module is exercised by a plain-node selfcheck
// (node --experimental-strip-types on 22.x needs full specifiers), and
// tsconfig.web.json enables `allowImportingTsExtensions`.
import { toEditorContent } from '../output/artifactContent.ts'
import { markdownToHtml } from '../output/editors/mdModel.ts'
import { tabToGrid } from '../output/editors/sheetModelView.ts'
import { renderDoc, renderDeck } from '@fatiao/shared'

/** Fixed design surface for the document/table card thumbnail. */
export const DOC_THUMB_W = 640
export const DOC_THUMB_H = 360
/** Top-level markdown blocks rendered (truncate the SOURCE, never the HTML). */
export const DOC_THUMB_MAX_BLOCKS = 14
/** Table rows incl. the header row. */
export const DOC_THUMB_MAX_ROWS = 12
/** Table columns. */
export const DOC_THUMB_MAX_COLS = 8

/** Body padding of the 640x360 surface (must equal the `padding:` literal in DOC_THUMB_CSS). */
export const DOC_THUMB_PAD_TOP = 44
export const DOC_THUMB_PAD_X = 20
export const DOC_THUMB_PAD_BOTTOM = 18

/**
 * Body type scale of the 640x360 surface. Single source: the `body{font:...}` literal in
 * DOC_THUMB_CSS and the first-screen line budget of every face below both read these, so
 * the rendered line-height can never drift from the budget again.
 */
export const DOC_THUMB_FONT_PX = 20
export const DOC_THUMB_LINE_RATIO = 1.5

/**
 * Text/code face: the doc body's type scale in a monospace stack, first screen only.
 * The name list uses SINGLE quotes on purpose — this stack is interpolated into a
 * double-quoted `style="..."` attribute, and an ASCII `"` would close the attribute
 * early (the whole font declaration then silently drops, the `<pre>` inherits 20px
 * instead of the declared size, and the last rendered line gets clipped).
 */
export const TEXT_THUMB_FONT_PX = DOC_THUMB_FONT_PX
export const TEXT_THUMB_LINE_RATIO = DOC_THUMB_LINE_RATIO
export const TEXT_THUMB_CHAR_W_RATIO = 0.6
export const TEXT_THUMB_FONT_STACK = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace"
export const TEXT_THUMB_LINE_PX = TEXT_THUMB_FONT_PX * TEXT_THUMB_LINE_RATIO
export const TEXT_THUMB_MAX_LINES = Math.max(
  1,
  Math.floor((DOC_THUMB_H - DOC_THUMB_PAD_TOP - DOC_THUMB_PAD_BOTTOM) / TEXT_THUMB_LINE_PX),
)
export const TEXT_THUMB_MAX_COLS = Math.max(
  1,
  Math.floor((DOC_THUMB_W - 2 * DOC_THUMB_PAD_X) / (TEXT_THUMB_FONT_PX * TEXT_THUMB_CHAR_W_RATIO)),
)

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Header row + body rows → a capped `<table>`. Cell text is always escaped. */
function tableHtml(header: unknown[], body: unknown[][]): string {
  const head = Array.isArray(header) ? header.slice(0, DOC_THUMB_MAX_COLS) : []
  const rows = Array.isArray(body) ? body.slice(0, Math.max(0, DOC_THUMB_MAX_ROWS - 1)) : []
  let out = '<table><thead><tr>'
  for (const c of head) out += `<th>${esc(c)}</th>`
  out += '</tr></thead><tbody>'
  for (const row of rows) {
    out += '<tr>'
    const cells = Array.isArray(row) ? row.slice(0, DOC_THUMB_MAX_COLS) : []
    for (const c of cells) out += `<td>${esc(c)}</td>`
    out += '</tr>'
  }
  out += '</tbody></table>'
  return out
}

/** Markdown → HTML for the first DOC_THUMB_MAX_BLOCKS top-level blocks. */
function markdownThumb(md: unknown): string {
  const blocks = String(md ?? '')
    .split(/\n\s*\n/)
    .filter((b) => b.trim() !== '')
  if (blocks.length === 0) return ''
  const html = markdownToHtml(blocks.slice(0, DOC_THUMB_MAX_BLOCKS).join('\n\n'))
  return html && html.trim() !== '' ? html : ''
}

function rowsFromGrid(grid: unknown): string[][] | null {
  if (!Array.isArray(grid)) return null
  const rows = grid.map((r) => (Array.isArray(r) ? r.map((c) => String(c ?? '')) : []))
  const hasContent = rows.some((r) => r.some((c) => c !== ''))
  return hasContent ? rows : null
}

/** Pure: text/code `previewText` payload → first-screen `<pre>`, or '' when absent. */
export function textCardThumbHtml(content: unknown): string {
  const raw = isRecord(content) ? content['previewText'] : undefined
  if (typeof raw !== 'string' || raw.trim() === '') return ''
  const lines = raw.split(/\r\n|\r|\n/).slice(0, TEXT_THUMB_MAX_LINES)
  const body = lines.map((l) => esc(l.slice(0, TEXT_THUMB_MAX_COLS))).join('\n')
  if (body.trim() === '') return ''
  const style =
    'margin:0;white-space:pre;overflow:hidden;' +
    `font-family:${TEXT_THUMB_FONT_STACK};font-size:${TEXT_THUMB_FONT_PX}px;line-height:${TEXT_THUMB_LINE_RATIO}`
  return `<pre style="${style}">${body}</pre>`
}

/**
 * Deck-class HTML for the 1920x1080 card surface: a DeckModel through the shared
 * renderer, HTML as-is. Kept separate from `docCardThumbHtml` because the two target
 * different design surfaces (the CSS var picks the scale divisor).
 */
export function deckCardThumbHtml(content: unknown): string {
  try {
    const c = toEditorContent(content)
    if (c.type === 'html') return c.html
    if (c.type === 'deck') return renderDeck(c.deck)
    return ''
  } catch {
    return ''
  }
}

/**
 * Pure: card payload → "document/table HTML", or '' when unsupported.
 *
 * Office shapes ride along: a hydrated `file` card may carry inline `previewHtml`
 * (docx/doc/pptx engine preview) and a raw `office` record may too — either is
 * returned as-is. `pdf` carries markdown and renders through the markdown path.
 * '' is still returned for faces owned elsewhere (html/deck/image) and for
 * content-free records (app, bare office/file): the card paints those as a static
 * fallback, never a permanent shimmer.
 */
export function docCardThumbHtml(content: unknown): string {
  try {
    const c = toEditorContent(content)
    switch (c.type) {
      case 'document':
      case 'word':
      case 'pdf':
        return markdownThumb(c.markdown)
      case 'file': {
        if (isRecord(content)) {
          const preview = content['previewHtml']
          if (typeof preview === 'string' && preview.trim() !== '') return preview
        }
        return textCardThumbHtml(content)
      }
      case 'office': {
        if (isRecord(content)) {
          const preview = content['previewHtml']
          if (typeof preview === 'string' && preview.trim() !== '') return preview
        }
        return ''
      }
      case 'doc':
        return renderDoc(c.doc)
      case 'spreadsheet': {
        const columns = Array.isArray(c.columns) ? c.columns.map((x) => String(x ?? '')) : []
        const rows = Array.isArray(c.rows)
          ? c.rows.map((r) => (Array.isArray(r) ? r.map((x) => String(x ?? '')) : []))
          : []
        if (columns.length === 0 && rows.length === 0) return ''
        return tableHtml(columns, rows)
      }
      case 'sheet': {
        const sheet = c.sheet
        const tab = sheet && Array.isArray(sheet.sheets) ? sheet.sheets[0] : undefined
        const grid = rowsFromGrid(tabToGrid(tab))
        if (!grid) return ''
        return tableHtml(grid[0] ?? [], grid.slice(1))
      }
      default:
        return ''
    }
  } catch {
    return ''
  }
}

/** Doc-surface face decision, pure so a plain-node selfcheck can pin it. */
export type DocCardFace = { kind: 'thumb'; html: string } | { kind: 'fallback' }

/**
 * Decide the 640x360 doc/table face: `thumb` when the builder produced HTML,
 * `fallback` when the payload is known but has no doc-surface content (bare
 * office/file records, app payloads, faces owned by the deck/image paths).
 * The caller renders the fallback statically — never a shimmer.
 */
export function resolveDocCardFace(content: unknown): DocCardFace {
  const html = docCardThumbHtml(content)
  return html !== '' ? { kind: 'thumb', html } : { kind: 'fallback' }
}

const DOC_THUMB_CSS = [
  '*{box-sizing:border-box}',
  'html,body{margin:0;padding:0;width:640px;height:360px;overflow:hidden;color-scheme:light dark}',
  // Top clearance keeps the floating filename pill (absolute, top:8px) off the first
  // line: without it the pill covers the document's h1 / the table's first header cell.
  // Light default = paper; dark system = dark surface so short/empty docs never paint
  // a stark blank white rectangle inside a dark chat bubble (legible contrast via
  // prefers-color-scheme, since the sandboxed srcDoc cannot read --ft-* tokens).
  'body{padding:44px 20px 18px;background:#fff;color:#1f2328;',
  `font:${DOC_THUMB_FONT_PX}px/${DOC_THUMB_LINE_RATIO} -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif}`,
  'img{max-width:100%}',
  'h1,h2,h3,h4{line-height:1.25;margin:0 0 6px}',
  'p{margin:0 0 8px}',
  'ul,ol{margin:0 0 8px;padding-left:22px}',
  'table{border-collapse:collapse;font-size:17px;max-width:100%}',
  'th,td{border:1px solid #d0d7de;padding:2px 6px;text-align:left;max-width:220px;',
  'white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  'th{background:#f6f8fa;font-weight:600}',
  '@media (prefers-color-scheme: dark){',
  'body{background:#1a1a1a;color:rgba(255,255,255,0.92)}',
  'th,td{border-color:rgba(255,255,255,0.14)}',
  'th{background:rgba(255,255,255,0.06)}',
  'a{color:#60a5fa}',
  '}',
].join('')

/** Self-contained srcdoc for the 640x360 document/table surface. '' in → '' out. */
export function buildDocCardThumbSrcDoc(html: string): string {
  if (typeof html !== 'string' || html.trim() === '') return ''
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8"><base href="file:///">' +
    `<style>${DOC_THUMB_CSS}</style></head><body>${html}</body></html>`
  )
}

/** Exercise every branch; true only when all hold. */
export function _selfCheck(): boolean {
  try {
    if (DOC_THUMB_W !== 640 || DOC_THUMB_H !== 360) return false
    const md = docCardThumbHtml({ format: 'document', markdown: '# TITLE\n\nBODY' })
    if (!md || !md.includes('TITLE') || !md.includes('BODY')) return false
    const ss = docCardThumbHtml({ format: 'spreadsheet', columns: ['A'], rows: [['B']] })
    if (!ss || !ss.includes('<table>') || !ss.includes('A') || !ss.includes('B')) return false
    const sheet = docCardThumbHtml({
      format: 'sheet',
      sheet: {
        version: 1,
        sheets: [{ name: 'S', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'CELL' } }], maxRow: 0, maxCol: 0 }],
      },
    })
    if (!sheet || !sheet.includes('<table>') || !sheet.includes('CELL')) return false
    if (docCardThumbHtml({ format: 'deck', deck: {} }) !== '') return false
    if (docCardThumbHtml(null) !== '' || docCardThumbHtml(42) !== '' || docCardThumbHtml({}) !== '') return false
    const txt = docCardThumbHtml({ format: 'file', path: 'a.js', previewText: 'const x = 1' })
    if (!txt || !txt.includes("'Liberation Mono'")) return false
    const doc = buildDocCardThumbSrcDoc(md)
    if (!doc || !doc.includes('base href="file:///"') || !doc.includes('640px') || !doc.includes('360px')) {
      return false
    }
    if (buildDocCardThumbSrcDoc('') !== '') return false
    return true
  } catch {
    return false
  }
}
