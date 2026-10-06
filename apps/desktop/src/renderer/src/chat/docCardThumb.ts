/**
 * docCardThumb — pure builders for the MD / table chat-card thumbnails.
 *
 * The chat card renders through one `sandbox=""` iframe (`ArtifactChatCard`). Its
 * srcDoc never inherits the parent App.css, so this module emits a fully
 * self-contained document on a fixed 640x360 design surface (the deck card uses
 * its own 1920x1080 builder; both live behind the same iframe).
 *
 * Two payload families are supported:
 *   document / word  → markdown, top-level blocks truncated BEFORE rendering
 *   spreadsheet      → columns header + rows body
 *   sheet            → workbook's first tab through `tabToGrid`
 *
 * Everything else (html/image/pdf/app/file/office/doc/deck) returns '' so the
 * card keeps its skeleton. The card fallback must never blow up, so the public
 * entry points never throw on odd input.
 */
// Explicit .ts extensions: this module is exercised by a plain-node selfcheck
// (node --experimental-strip-types on 22.x needs full specifiers), and
// tsconfig.web.json enables `allowImportingTsExtensions`.
import { toEditorContent } from '../output/artifactContent.ts'
import { markdownToHtml } from '../output/editors/mdModel.ts'
import { tabToGrid } from '../output/editors/sheetModelView.ts'

/** Fixed design surface for the document/table card thumbnail. */
export const DOC_THUMB_W = 640
export const DOC_THUMB_H = 360
/** Top-level markdown blocks rendered (truncate the SOURCE, never the HTML). */
export const DOC_THUMB_MAX_BLOCKS = 14
/** Table rows incl. the header row. */
export const DOC_THUMB_MAX_ROWS = 12
/** Table columns. */
export const DOC_THUMB_MAX_COLS = 8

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

/** Pure: card payload → "document/table HTML", or '' when unsupported. */
export function docCardThumbHtml(content: unknown): string {
  try {
    const c = toEditorContent(content)
    switch (c.type) {
      case 'document':
      case 'word':
        return markdownThumb(c.markdown)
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

const DOC_THUMB_CSS = [
  '*{box-sizing:border-box}',
  'html,body{margin:0;padding:0;width:640px;height:360px;overflow:hidden}',
  // Top clearance keeps the floating filename pill (absolute, top:8px) off the first
  // line: without it the pill covers the document's h1 / the table's first header cell.
  'body{padding:44px 20px 18px;background:#fff;color:#1f2328;',
  // Type scale is chosen so the FIRST SCREEN stays legible once the 640x360 surface
  // is scaled down to a chat card (440px => x0.6875): 20px body reads as ~13.8px and
  // 17px table cells as ~11.7px on screen. A 14px body would land at ~9.6px — too small.
  'font:20px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei",sans-serif}',
  'img{max-width:100%}',
  'h1,h2,h3,h4{line-height:1.25;margin:0 0 6px}',
  'p{margin:0 0 8px}',
  'ul,ol{margin:0 0 8px;padding-left:22px}',
  'table{border-collapse:collapse;font-size:17px;max-width:100%}',
  'th,td{border:1px solid #d0d7de;padding:2px 6px;text-align:left;max-width:220px;',
  'white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  'th{background:#f6f8fa;font-weight:600}',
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
