import type { CellValue, SheetModel, SheetTab } from './officeModel'
import { colLetter as colLetterImported } from './officeHtmlSanitize'

// local fallback if import fails (should not), but keep pure
function colLetterLocal(index: number): string {
  let n = index
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}
const colLetterFn: (i: number) => string =
  typeof colLetterImported === 'function' ? colLetterImported : colLetterLocal

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function cellValueToString(v: CellValue): string {
  if (v.t === 's') return v.v
  if (v.t === 'n') return String(v.v)
  if (v.t === 'b') return v.v ? 'TRUE' : 'FALSE'
  return '' // t:'e'
}

export function renderSheetTab(tab: SheetTab): string {
  try {
    if (!tab || typeof tab.maxRow !== 'number' || typeof tab.maxCol !== 'number') return ''
    const cells = Array.isArray(tab.cells) ? tab.cells : []

    // effective dimensions: support both count and index semantics
    let inferredMaxRow = -1
    let inferredMaxCol = -1
    for (const c of cells) {
      if (typeof c.row === 'number' && c.row > inferredMaxRow) inferredMaxRow = c.row
      if (typeof c.col === 'number' && c.col > inferredMaxCol) inferredMaxCol = c.col
    }
    const inferredRows = inferredMaxRow >= 0 ? inferredMaxRow + 1 : 0
    const inferredCols = inferredMaxCol >= 0 ? inferredMaxCol + 1 : 0

    // stored values may be count or index; pick larger interpretation
    let effRows = Math.max(0, tab.maxRow | 0)
    let effCols = Math.max(0, tab.maxCol | 0)
    // if inferred larger, use it (handles index vs count mismatch)
    if (inferredRows > effRows) effRows = inferredRows
    if (inferredCols > effCols) effCols = inferredCols
    // also if stored looks like index (eff == inferredRows-1), inferred already larger
    // edge: no cells and 0 dims -> empty table
    if (effRows === 0 || effCols === 0) {
      // if no dims, return empty table (safe) unless both 0 with no cells -> still empty table
      // For consistency with spec extreme 0, return minimal table
      if (effRows === 0 || effCols === 0) {
        // if truly 0, return empty table fragment
        if (cells.length === 0) return '<table class="bp-sheet"></table>'
      }
    }
    // clamp to reasonable to avoid huge string on bad input
    if (effRows > 2000) effRows = 2000
    if (effCols > 64) effCols = 64
    if (effRows === 0 || effCols === 0) return '<table class="bp-sheet"></table>'

    const map = new Map<string, CellValue>()
    for (const c of cells) {
      if (c.row < 0 || c.col < 0 || c.row >= effRows || c.col >= effCols) continue
      map.set(`${c.row},${c.col}`, c.value)
    }

    // header detection: first row all string cells
    let headerFromFirstRow = false
    if (effRows >= 1) {
      let allString = true
      for (let col = 0; col < effCols; col++) {
        const v = map.get(`0,${col}`)
        if (!v || v.t !== 's') { allString = false; break }
      }
      headerFromFirstRow = allString
    }

    let html = '<table class="bp-sheet">'

    // thead
    html += '<thead><tr>'
    if (headerFromFirstRow) {
      for (let col = 0; col < effCols; col++) {
        const v = map.get(`0,${col}`)
        const text = v ? esc(cellValueToString(v)) : ''
        html += `<th>${text}</th>`
      }
    } else {
      for (let col = 0; col < effCols; col++) {
        html += `<th>${esc(colLetterFn(col))}</th>`
      }
    }
    html += '</tr></thead>'

    // tbody
    html += '<tbody>'
    const startRow = headerFromFirstRow ? 1 : 0
    for (let r = startRow; r < effRows; r++) {
      html += '<tr>'
      for (let c = 0; c < effCols; c++) {
        const v = map.get(`${r},${c}`)
        const text = v ? esc(cellValueToString(v)) : ''
        html += `<td data-bp-row="${r}" data-bp-col="${c}">${text}</td>`
      }
      html += '</tr>'
    }
    html += '</tbody></table>'
    return html
  } catch {
    return '<table class="bp-sheet"></table>'
  }
}

export function renderSheet(model: SheetModel): string {
  try {
    if (!model || !Array.isArray(model.sheets) || model.sheets.length === 0) return ''
    const tab = model.sheets[0]
    if (!tab) return ''
    return renderSheetTab(tab)
  } catch {
    return ''
  }
}
