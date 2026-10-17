import { formatCellForDisplay } from '@fatiao/shared'
import type { CellValue, SheetCellStyle, SheetModel, SheetTab } from './officeModel'
import { SHEET_MAX_COLS, colLetter as colLetterImported } from './officeHtmlSanitize'
import { recordDegradation } from './exportFormats'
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

// ── wide-sheet print profile ─────────────────────────────────────────────────
// `table-layout:auto` + wrapping + a per-column-count font size is what keeps a 80-column sheet
// readable INSIDE the A4-landscape page the sheet print profile pins: a fixed layout with the
// browser default font simply runs off the right edge, which is the silent half of "truncated".
// The style block travels with the fragment (the sheet print path passes it straight to
// wrapHtml), so it also applies to the card preview.
const SHEET_CSS =
  '<style>' +
  '.bp-sheet{table-layout:auto;border-collapse:collapse;width:auto;min-width:100%;font-variant-numeric:tabular-nums}' +
  '.bp-sheet th,.bp-sheet td{padding:1px 4px;vertical-align:top;text-align:left;border:1px solid #c8c8c8;overflow-wrap:anywhere}' +
  '.bp-sheet th{font-weight:600}' +
  '.bp-sheet-name{font-size:15px;font-weight:600;margin:0 0 6px}' +
  '</style>'

/** Shrink the type as columns grow. Absent = leave the page default. */
function fontPxForCols(cols: number): number | null {
  if (cols >= 64) return 8
  if (cols >= 40) return 9
  if (cols >= 24) return 10
  if (cols >= 12) return 11
  return null
}

function hiddenIndexSet(list: unknown): Set<number> {
  const out = new Set<number>()
  if (!Array.isArray(list)) return out
  for (const v of list) if (typeof v === 'number' && Number.isInteger(v) && v >= 0) out.add(v)
  return out
}

export function renderSheetTab(tab: SheetTab): string {
  try {
    if (!tab || typeof tab.maxRow !== 'number' || typeof tab.maxCol !== 'number') return ''
    const cells = Array.isArray(tab.cells) ? tab.cells : []
    // Hide Rows/Columns are not printed (same as Excel's print output) — their cells never reach the
    // grid, and the row/column itself is skipped below.
    const hiddenRows = hiddenIndexSet((tab as { hiddenRows?: unknown }).hiddenRows)
    const hiddenCols = hiddenIndexSet((tab as { hiddenCols?: unknown }).hiddenCols)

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
    // edge: no cells and 0 dims -> empty table
    if (effRows === 0 || effCols === 0) {
      // if no dims, return empty table (safe) unless both 0 with no cells -> still empty table
      if (cells.length === 0) return '<table class="bp-sheet"></table>'
    }
    // clamp to the model ceiling (SHEET_MAX_*), never to a preview-only cap: silently dropping the
    // 65th column produced a table that LOOKED complete and exported as a truncated PDF.
    if (effRows > 2000) effRows = 2000
    if (effCols > SHEET_MAX_COLS) effCols = SHEET_MAX_COLS
    if (effRows === 0 || effCols === 0) return '<table class="bp-sheet"></table>'

    const isHiddenCell = (r: number, c: number): boolean => hiddenRows.has(r) || hiddenCols.has(c)

    const map = new Map<string, { value: CellValue; style?: SheetCellStyle }>()
    for (const c of cells) {
      if (c.row < 0 || c.col < 0 || c.row >= effRows || c.col >= effCols) continue
      if (isHiddenCell(c.row, c.col)) continue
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

    // header detection: first row all (visible) cells are strings
    let headerFromFirstRow = false
    if (effRows >= 1) {
      let allString = true
      let visibleCols = 0
      for (let col = 0; col < effCols; col++) {
        if (hiddenCols.has(col)) continue
        visibleCols++
        const cell = map.get(`0,${col}`)
        if (!cell || cell.value.t !== 's') { allString = false; break }
      }
      headerFromFirstRow = visibleCols > 0 && allString
    }

    const fs = fontPxForCols(effCols)
    const tableTag = fs != null ? `<table class="bp-sheet" style="font-size:${fs}px">` : '<table class="bp-sheet">'
    let html = tableTag

    // thead
    html += '<thead><tr>'
    if (headerFromFirstRow) {
      let col = 0
      while (col < effCols) {
        if (hiddenCols.has(col) || covered.has(`0,${col}`)) { col++; continue }
        const a = anchor.get(`0,${col}`)
        const v = map.get(`0,${col}`)
        const text = v ? esc(cellValueToString(v.value, v.style)) : ''
        const csAttr = a && a.cs > 1 ? ` colspan="${a.cs}"` : ''
        html += `<th${csAttr}>${text}</th>`
        col += a ? a.cs : 1
      }
    } else {
      for (let col = 0; col < effCols; col++) {
        if (hiddenCols.has(col)) continue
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
      if (hiddenRows.has(r)) continue
      html += '<tr>'
      for (let c = 0; c < effCols; c++) {
        if (hiddenCols.has(c)) continue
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

/**
 * Every VISIBLE worksheet, in workbook order, each on its own page (break-before:page on the name
 * heading) — a 4-sheet workbook used to print as sheet 1 only, which is the silent loss the export
 * claims to avoid. Hidden sheets (tab.hidden) are skipped like Excel's print output and counted as
 * a render degradation, so the user is told something was left out.
 * A single-sheet model keeps its old byte-for-byte output (no heading, no page rules).
 */
export function renderSheet(model: SheetModel): string {
  try {
    if (!model || !Array.isArray(model.sheets) || model.sheets.length === 0) return ''
    const tabs = model.sheets.filter((t): t is SheetTab => !!t && typeof t === 'object')
    const visible = tabs.filter((t) => (t as { hidden?: boolean }).hidden !== true)
    if (visible.length === 0) return ''
    const multi = tabs.length > 1
    let html = SHEET_CSS
    for (let i = 0; i < visible.length; i++) {
      const tab = visible[i]
      if (multi) {
        const brk = i > 0 ? ' style="break-before:page"' : ''
        html += `<h2 class="bp-sheet-name"${brk}>${esc(tab.name ?? '')}</h2>`
      }
      html += renderSheetTab(tab)
    }
    const hiddenCount = tabs.length - visible.length
    if (hiddenCount > 0) recordDegradation('engine', hiddenCount)
    return html
  } catch {
    return ''
  }
}
