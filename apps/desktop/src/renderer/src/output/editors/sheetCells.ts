import { parseA1, indexToCol, createEvalContext } from './formulaEval'
import type { CellValueLike } from './formulaEval'
import type { SheetModel, SheetTab, SheetCell, CellValue } from '../artifactContent'

export function buildCellIndex(tab: SheetTab): Map<string, { row: number; col: number; cell: SheetCell }> {
  const m = new Map<string, { row: number; col: number; cell: SheetCell }>()
  for (const cell of tab.cells) {
    let row: number | undefined
    let col: number | undefined
    if (cell.ref) {
      const p = parseA1(cell.ref)
      if (p) {
        row = p.row
        col = p.col
      }
    }
    if (row === undefined || col === undefined) {
      row = cell.row
      col = cell.col
    }
    if (!Number.isFinite(row) || !Number.isFinite(col) || row < 0 || col < 0) continue
    const key = `${row}-${col}`
    // ponytail: duplicate keys last wins; upgrade to error on duplicate when strict validation needed
    m.set(key, { row, col, cell })
  }
  return m
}

function evalToDisplay(v: CellValueLike): string {
  if (v.t === 'e') return v.code
  if (v.t === 'n') return String(v.v)
  if (v.t === 'b') return String(v.v)
  return v.v
}

export function computeDisplayMap(
  model: SheetModel,
  tabName: string,
  functions: Record<string, (...args: unknown[]) => unknown>,
): Map<string, string> {
  const active = model.sheets.find((s) => s.name === tabName) ?? model.sheets[0]
  if (!active) return new Map<string, string>()
  const indexes = new Map<string, Map<string, { row: number; col: number; cell: SheetCell }>>()
  for (const sh of model.sheets) indexes.set(sh.name, buildCellIndex(sh))
  const host = {
    sheetNames: () => model.sheets.map((s) => s.name),
    getCell: (sheet: string, row: number, col: number): CellValueLike | undefined => {
      const idx = indexes.get(sheet)
      if (!idx) return undefined
      const entry = idx.get(`${row}-${col}`)
      if (!entry) return undefined
      const c = entry.cell
      if (c.formula !== undefined) {
        // ponytail: synthesize '='+formula so createEvalContext recognizes it as formula; upgrade when engine supports separate formula field
        return { t: 's', v: `=${c.formula.replace(/^=/, '')}` } as CellValueLike
      }
      const v = c.value
      if (!v) return undefined
      if (v.t === 'e') return { t: 'e', code: '#VALUE!' } as unknown as CellValueLike
      return v as unknown as CellValueLike
    },
  }
  const ctx = createEvalContext(host, { functions })
  const out = new Map<string, string>()
  const activeIdx = indexes.get(active.name) ?? buildCellIndex(active)
  for (const [key, entry] of activeIdx.entries()) {
    const cell = entry.cell
    let display = ''
    if (cell.formula !== undefined) {
      try {
        const res = ctx.evaluateCell(active.name, entry.row, entry.col)
        display = evalToDisplay(res)
      } catch {
        display = '#VALUE!'
      }
    } else {
      const v = cell.value as CellValue
      if (!v || v.t === 'e') display = ''
      else if (v.t === 'n') display = String(v.v)
      else if (v.t === 'b') display = String(v.v)
      else display = v.v
    }
    out.set(key, display)
  }
  return out
}

function recomputeDims(cells: SheetCell[]): { maxRow: number; maxCol: number } {
  if (cells.length === 0) return { maxRow: 0, maxCol: 0 }
  let mr = 0
  let mc = 0
  let first = true
  for (const c of cells) {
    let r: number | undefined
    let cc: number | undefined
    if (c.ref) {
      const p = parseA1(c.ref)
      if (p) { r = p.row; cc = p.col }
    }
    if (r === undefined || cc === undefined) { r = c.row; cc = c.col }
    if (!Number.isFinite(r) || !Number.isFinite(cc) || r < 0 || cc < 0) continue
    if (first) { mr = r; mc = cc; first = false } else { if (r > mr) mr = r; if (cc > mc) mc = cc }
  }
  if (first) return { maxRow: 0, maxCol: 0 }
  return { maxRow: mr, maxCol: mc }
}

const COL_WIDTH_MAX = 255
const ROW_HEIGHT_MAX = 409

export function colWidthToPx(charUnits: number): number {
  return Math.round(charUnits * 7) + 5
}
export function pxToColWidth(px: number): number {
  return (px - 5) / 7
}
function clampWidth(v: number): number | null {
  if (!Number.isFinite(v) || v <= 0) return null
  if (v > COL_WIDTH_MAX) return COL_WIDTH_MAX
  return v
}
function clampHeight(v: number): number | null {
  if (!Number.isFinite(v) || v <= 0) return null
  if (v > ROW_HEIGHT_MAX) return ROW_HEIGHT_MAX
  return v
}
export function setColWidth(tab: SheetTab, col: number, width: number | undefined): SheetTab {
  if (width === undefined) {
    if (!tab.colWidths || !(col in tab.colWidths)) return tab
    const next = { ...tab.colWidths }
    delete next[col]
    const out: SheetTab = { ...tab, colWidths: Object.keys(next).length ? next : undefined }
    // keep cells identity
    out.cells = tab.cells
    return out
  }
  const clamped = clampWidth(width)
  if (clamped == null) {
    if (!tab.colWidths || !(col in tab.colWidths)) return tab
    const next = { ...tab.colWidths }
    delete next[col]
    const out: SheetTab = { ...tab, colWidths: Object.keys(next).length ? next : undefined }
    out.cells = tab.cells
    return out
  }
  const cur = tab.colWidths?.[col]
  if (cur === clamped) return tab
  const next = { ...(tab.colWidths ?? {}) , [col]: clamped }
  const out: SheetTab = { ...tab, colWidths: next }
  out.cells = tab.cells
  return out
}
export function setRowHeight(tab: SheetTab, row: number, height: number | undefined): SheetTab {
  if (height === undefined) {
    if (!tab.rowHeights || !(row in tab.rowHeights)) return tab
    const next = { ...tab.rowHeights }
    delete next[row]
    const out: SheetTab = { ...tab, rowHeights: Object.keys(next).length ? next : undefined }
    out.cells = tab.cells
    return out
  }
  const clamped = clampHeight(height)
  if (clamped == null) {
    if (!tab.rowHeights || !(row in tab.rowHeights)) return tab
    const next = { ...tab.rowHeights }
    delete next[row]
    const out: SheetTab = { ...tab, rowHeights: Object.keys(next).length ? next : undefined }
    out.cells = tab.cells
    return out
  }
  const cur = tab.rowHeights?.[row]
  if (cur === clamped) return tab
  const next = { ...(tab.rowHeights ?? {}), [row]: clamped }
  const out: SheetTab = { ...tab, rowHeights: next }
  out.cells = tab.cells
  return out
}

export function applyRawEdit(
  tab: SheetTab,
  row: number,
  col: number,
  raw: string,
  _functions?: Record<string, (...args: unknown[]) => unknown>,
): SheetTab {
  // ponytail: _functions accepted for signature symmetry with computeDisplayMap but not needed for persistence; upgrade when persisting evaluated value
  const trimmed = raw.trim()
  const ref = indexToCol(col) + String(row + 1)
  const key = `${row}-${col}`
  const idx = buildCellIndex(tab)
  const existing = idx.get(key)

  if (raw === '' || trimmed === '') {
    if (!existing) return tab
    const nextCells = tab.cells.filter((c) => {
      let r: number | undefined
      let cc: number | undefined
      if (c.ref) {
        const p = parseA1(c.ref)
        if (p) {
          r = p.row
          cc = p.col
        }
      }
      if (r === undefined || cc === undefined) {
        r = c.row
        cc = c.col
      }
      return !(r === row && cc === col)
    })
    if (nextCells.length === tab.cells.length) return tab
    const dims = recomputeDims(nextCells)
    return { ...tab, cells: nextCells, ...dims }
  }

  if (trimmed.startsWith('=')) {
    const formula = trimmed.slice(1)
    const prevValue: CellValue = existing ? existing.cell.value : { t: 's', v: '' }
    const newCell: SheetCell = { ref, row, col, value: prevValue, formula }
    if (existing) {
      const nextCells = tab.cells.map((c) => {
        let r: number | undefined
        let cc: number | undefined
        if (c.ref) {
          const p = parseA1(c.ref)
          if (p) {
            r = p.row
            cc = p.col
          }
        }
        if (r === undefined || cc === undefined) {
          r = c.row
          cc = c.col
        }
        return r === row && cc === col ? newCell : c
      })
      const dims = recomputeDims(nextCells)
      return { ...tab, cells: nextCells, ...dims }
    }
    {
      const nextCells = [...tab.cells, newCell]
      const dims = recomputeDims(nextCells)
      return { ...tab, cells: nextCells, ...dims }
    }
  }

  let nextValue: CellValue
  if (Number.isFinite(Number(trimmed))) {
    nextValue = { t: 'n', v: Number(trimmed) }
  } else {
    nextValue = { t: 's', v: raw }
  }
  const newCell: SheetCell = { ref, row, col, value: nextValue }
  if (existing) {
    const nextCells = tab.cells.map((c) => {
      let r: number | undefined
      let cc: number | undefined
      if (c.ref) {
        const p = parseA1(c.ref)
        if (p) {
          r = p.row
          cc = p.col
        }
      }
      if (r === undefined || cc === undefined) {
        r = c.row
        cc = c.col
      }
      return r === row && cc === col ? newCell : c
    })
    const dims = recomputeDims(nextCells)
    return { ...tab, cells: nextCells, ...dims }
  }
  {
    const nextCells = [...tab.cells, newCell]
    const dims = recomputeDims(nextCells)
    return { ...tab, cells: nextCells, ...dims }
  }
}
