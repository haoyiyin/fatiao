import { formatCellForDisplay } from '@fatiao/shared'
import type { CellValue, SheetCellStyle, SheetModel, SheetTab } from './officeModel'
import { colLetter as colLetterImported } from './officeHtmlSanitize'
// ponytail: merges display-only (no authoring/unmerge). Outer border around merged area not specially rendered — Excel draws a border around the whole merged rect; we only collapse via colspan/rowspan and skip covered cells.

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

function cellValueToString(v: CellValue, style?: SheetCellStyle): string {
  return formatCellForDisplay(v, style)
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

    const map = new Map<string, { value: CellValue; style?: SheetCellStyle }>()
    for (const c of cells) {
      if (c.row < 0 || c.col < 0 || c.row >= effRows || c.col >= effCols) continue
      map.set(`${c.row},${c.col}`, c)
    }

    // merges: normalize, clamp to eff bounds, skip malformed/overlapping/out-of-range
    const rawMerges: { r1: number; c1: number; r2: number; c2: number }[] = Array.isArray((tab as unknown as { merges?: unknown }).merges) ? ((tab as unknown as { merges: { r1: number; c1: number; r2: number; c2: number }[] }).merges) : []
    const merges: { r1: number; c1: number; r2: number; c2: number }[] = []
    const covered = new Set<string>()
    const anchor = new Map<string, { cs: number; rs: number }>()
    for (const m of rawMerges) {
      if (!m || typeof m.r1 !== 'number' || typeof m.c1 !== 'number' || typeof m.r2 !== 'number' || typeof m.c2 !== 'number') continue
      let r1 = m.r1 | 0, c1 = m.c1 | 0, r2 = m.r2 | 0, c2 = m.c2 | 0
      if (r1 < 0 || c1 < 0 || r2 < 0 || c2 < 0) continue
      if (r1 > r2) [r1, r2] = [r2, r1]
      if (c1 > c2) [c1, c2] = [c2, c1]
      if (r1 === r2 && c1 === c2) continue
      if (r1 >= effRows || c1 >= effCols) continue
      if (r2 >= effRows) r2 = effRows - 1
      if (c2 >= effCols) c2 = effCols - 1
      if (r1 === r2 && c1 === c2) continue
      const aKey = `${r1},${c1}`
      // check overlap with already-accepted merges (anchor or covered)
      let overlap = false
      for (let rr = r1; rr <= r2 && !overlap; rr++) for (let cc = c1; cc <= c2 && !overlap; cc++) {
        const k = `${rr},${cc}`
        if (covered.has(k) || anchor.has(k)) overlap = true
      }
      if (overlap) continue
      const cs = c2 - c1 + 1
      const rs = r2 - r1 + 1
      anchor.set(aKey, { cs, rs })
      for (let rr = r1; rr <= r2; rr++) for (let cc = c1; cc <= c2; cc++) {
        if (rr === r1 && cc === c1) continue
        covered.add(`${rr},${cc}`)
      }
      merges.push({ r1, c1, r2, c2 })
    }

    // header detection: first row all string cells
    let headerFromFirstRow = false
    if (effRows >= 1) {
      let allString = true
      for (let col = 0; col < effCols; col++) {
        const cell = map.get(`0,${col}`)
        if (!cell || cell.value.t !== 's') { allString = false; break }
      }
      headerFromFirstRow = allString
    }

    let html = '<table class="bp-sheet">'

    // thead
    html += '<thead><tr>'
    if (headerFromFirstRow) {
      let col = 0
      while (col < effCols) {
        if (covered.has(`0,${col}`)) { col++; continue }
        const a = anchor.get(`0,${col}`)
        const v = map.get(`0,${col}`)
        const text = v ? esc(cellValueToString(v.value, v.style)) : ''
        const csAttr = a && a.cs > 1 ? ` colspan="${a.cs}"` : ''
        html += `<th${csAttr}>${text}</th>`
        col += a ? a.cs : 1
      }
    } else {
      for (let col = 0; col < effCols; col++) {
        if (covered.has(`0,${col}`)) continue
        const a = anchor.get(`0,${col}`)
        const attrs = a && a.cs > 1 ? ` colspan="${a.cs}"` : ''
        html += `<th${attrs}>${esc(colLetterFn(col))}</th>`
      }
    }
    html += '</tr></thead>'

    // tbody
    html += '<tbody>'
    const startRow = headerFromFirstRow ? 1 : 0
    for (let r = startRow; r < effRows; r++) {
      html += '<tr>'
      for (let c = 0; c < effCols; c++) {
        if (covered.has(`${r},${c}`)) continue
        const a = anchor.get(`${r},${c}`)
        const v = map.get(`${r},${c}`)
        const text = v ? esc(cellValueToString(v.value, v.style)) : ''
        let attrs = ` data-bp-row="${r}" data-bp-col="${c}"`
        if (a) {
          if (a.cs > 1) attrs += ` colspan="${a.cs}"`
          if (a.rs > 1) attrs += ` rowspan="${a.rs}"`
        }
        html += `<td${attrs}>${text}</td>`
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
