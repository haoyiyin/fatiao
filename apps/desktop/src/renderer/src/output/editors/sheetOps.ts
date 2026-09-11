import type { SheetTab } from '../artifactContent'
import { shiftFormula as a1ShiftFormula } from './a1Ref'
import type { A1ShiftOp } from './a1Ref'

function colLetter(idx: number): string {
  let n = idx
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function shiftRef(row: number, col: number): string {
  return `${colLetter(col)}${row + 1}`
}

function shiftMap(m: Record<number, number> | undefined, at: number, delta: number): Record<number, number> | undefined {
  if (!m) return m
  const out: Record<number, number> = {}
  for (const [k, v] of Object.entries(m)) {
    const i = Number(k)
    if (Number.isNaN(i)) continue
    if (delta > 0) out[i >= at ? i + delta : i] = v
    else if (i === at) continue
    else out[i > at ? i + delta : i] = v
  }
  return out
}

function lastRowOf(tab: SheetTab): number {
  let m = tab.maxRow ?? 0
  for (const c of tab.cells) m = Math.max(m, c.row + 1)
  return m
}

function lastColOf(tab: SheetTab): number {
  let m = tab.maxCol ?? 0
  for (const c of tab.cells) m = Math.max(m, c.col + 1)
  return m
}

function rewriteFormulas(cells: SheetTab['cells'], op: A1ShiftOp): SheetTab['cells'] {
  return cells.map((c) => (c.formula !== undefined ? { ...c, formula: a1ShiftFormula(c.formula, op) } : c))
}

// Row/column insert-delete are deliberate structural edits: each one gets its own undo step
// (kind 'structural'). Formulas are rewritten via shiftFormula so a reference keeps pointing
// at the same logical cell after rows/columns move; deleted bands become #REF!.

export function insertRowAt(tab: SheetTab, at: number): SheetTab {
  const op: A1ShiftOp = { kind: 'insertRow', at, count: 1 }
  const cells = rewriteFormulas(
    tab.cells.map((c) => (c.row >= at ? { ...c, row: c.row + 1, ref: shiftRef(c.row + 1, c.col) } : c)),
    op,
  )
  return { ...tab, cells, maxRow: lastRowOf(tab) + 1, rowHeights: shiftMap(tab.rowHeights, at, +1) }
}

export function deleteRowAt(tab: SheetTab, at: number): SheetTab | null {
  if (lastRowOf(tab) <= 1) return null
  const op: A1ShiftOp = { kind: 'deleteRow', at, count: 1 }
  const cells = rewriteFormulas(
    tab.cells
      .filter((c) => c.row !== at)
      .map((c) => (c.row > at ? { ...c, row: c.row - 1, ref: shiftRef(c.row - 1, c.col) } : c)),
    op,
  )
  return { ...tab, cells, maxRow: Math.max(1, lastRowOf(tab) - 1), rowHeights: shiftMap(tab.rowHeights, at, -1) }
}

export function insertColAt(tab: SheetTab, at: number): SheetTab {
  const op: A1ShiftOp = { kind: 'insertCol', at, count: 1 }
  const cells = rewriteFormulas(
    tab.cells.map((c) => (c.col >= at ? { ...c, col: c.col + 1, ref: shiftRef(c.row, c.col + 1) } : c)),
    op,
  )
  return { ...tab, cells, maxCol: lastColOf(tab) + 1, colWidths: shiftMap(tab.colWidths, at, +1) }
}

export function deleteColAt(tab: SheetTab, at: number): SheetTab | null {
  if (lastColOf(tab) <= 1) return null
  const op: A1ShiftOp = { kind: 'deleteCol', at, count: 1 }
  const cells = rewriteFormulas(
    tab.cells
      .filter((c) => c.col !== at)
      .map((c) => (c.col > at ? { ...c, col: c.col - 1, ref: shiftRef(c.row, c.col - 1) } : c)),
    op,
  )
  return { ...tab, cells, maxCol: Math.max(1, lastColOf(tab) - 1), colWidths: shiftMap(tab.colWidths, at, -1) }
}

// ponytail: adjacency expansion unresolved (needs a real-Excel check); upgrade when confirmed.
// Inserting a row immediately adjacent below a range (e.g. SUM(A1:A3) with insert at row 3 0-based,
// which is the blank row just after A3) currently does NOT extend the range, while Excel may.
// Behaviour is pinned in sheetOps.selfcheck.mjs and left unchanged in this slice.
