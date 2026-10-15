/**
 * sheetModelView.ts — pure (React-free) view helpers for the full-workbook
 * artifact content `{ type: 'sheet'; sheet: SheetModel }`.
 *
 * Why this module exists: importing .xlsx/.xls keeps EVERY worksheet, and
 * `artifactContent.ts` maps the disk shape `format:'sheet'` to this `type:'sheet'`
 * content. `ArtifactEditorShell` routes that to `CsvEditor`, whose editing model
 * is a plain `string[][]` (CsvGrid). These functions translate one worksheet tab
 * ⇄ that grid, plus the small workbook-level bookkeeping (names / pick / replace),
 * so CsvEditor stays about rendering and the translation can be unit-tested by
 * `sheetModelView.selfcheck.mjs`.
 *
 * Contract: every function is pure, never mutates its input, and never throws on
 * malformed/empty input (a half-written workbook must not crash the editor).
 * Cell display text comes from the shared `formatCellForDisplay` formatter
 * (runtime import, same as `chat/docCardThumb.ts`), so the editor grid shows
 * dates/percents/currency the way Excel does — and the same way the CSV export
 * and the PDF/preview road do.
 */
import { formatCellForDisplay } from '@fatiao/shared'
import type { CellValue, SheetCell, SheetCellStyle, SheetModel, SheetTab } from '@fatiao/shared'
import type { CsvGrid } from './csvModel'

/** The single, empty 1×1 grid an editor shows for an empty/unknown tab. */
const EMPTY_GRID: CsvGrid = [['']]

/**
 * A1-style column label (0 → A, 25 → Z, 26 → AA). Shared by the grid header and
 * by `gridToTab`, so a cell stays at the ref the source workbook gave it.
 */
export function colLetter(i: number): string {
  let n = Math.trunc(i)
  if (!Number.isFinite(n) || n < 0) return 'A'
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

/**
 * Cell → display text, via the shared Excel formatter (F5). Deliberately
 * mirrors `convertSpreadsheet.ts` `cellString` (sheetTabToCsv) so what the
 * editor shows equals what the per-sheet CSV export writes: booleans as
 * TRUE/FALSE, errors as their text (or #ERR), styled numbers as
 * dates/percents/currency; `General`/absent stays a plain decimal string.
 */
export function cellText(v: CellValue | null | undefined, style?: SheetCellStyle | null): string {
  return formatCellForDisplay(v, style)
}

/** Effective 0-based-inclusive bounds of a tab, widened to the actual cells (mirrors renderSheetTab/sheetTabToCsv). */
function tabDims(tab: SheetTab | null | undefined): { rows: number; cols: number } {
  const cells = Array.isArray(tab?.cells) ? (tab as SheetTab).cells : []
  const safeIndex = (v: unknown): number => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  }
  let maxRow = safeIndex(tab?.maxRow)
  let maxCol = safeIndex(tab?.maxCol)
  for (const c of cells) {
    if (!c) continue
    if (typeof c.row === 'number' && c.row > maxRow) maxRow = c.row
    if (typeof c.col === 'number' && c.col > maxCol) maxCol = c.col
  }
  return { rows: maxRow + 1, cols: maxCol + 1 }
}

/**
 * One worksheet tab → dense editable grid. Out-of-range/malformed cells are
 * skipped rather than throwing. An empty tab yields `[['']]` (one editable cell),
 * matching `gridFromDraft`'s empty behaviour so the grid editor always has a
 * focusable cell.
 */
export function tabToGrid(tab: SheetTab | null | undefined): CsvGrid {
  if (tab == null) return EMPTY_GRID.map((r) => [...r])
  const cells = Array.isArray(tab.cells) ? tab.cells : []
  const { rows, cols } = tabDims(tab)
  if (cells.length === 0 && rows <= 1 && cols <= 1) return [['']]
  const grid: CsvGrid = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ''))
  for (const c of cells) {
    if (!c) continue
    const { row, col } = c
    if (!Number.isInteger(row) || !Number.isInteger(col)) continue
    if (row < 0 || col < 0 || row >= rows || col >= cols) continue
    grid[row][col] = cellText(c.value, c.style)
  }
  return grid
}

/**
 * Editable grid → worksheet tab. The grid is authoritative for cell text and
 * dimensions; every other field the grid editor does NOT author
 * (colWidths/rowHeights/merges/frozenCols/frozenRows) is carried over verbatim —
 * never dropped. `name` is preserved so the tab addressing (and therefore the
 * per-sheet CSV export) keeps working.
 *
 * Cells whose text still equals the original cell's text keep the original
 * `SheetCell` (number/boolean/formula/style survive an untouched edit); only
 * genuinely changed cells become fresh string cells.
 */
export function gridToTab(tab: SheetTab | null | undefined, grid: CsvGrid): SheetTab {
  const base: SheetTab = tab ?? { name: 'Sheet1', cells: [], maxRow: 0, maxCol: 0 }
  const safe: CsvGrid = Array.isArray(grid) ? grid : []
  const rows = Math.max(safe.length, 1)
  let cols = 1
  for (const r of safe) if (Array.isArray(r) && r.length > cols) cols = r.length

  const byPos = new Map<string, SheetCell>()
  for (const c of Array.isArray(base.cells) ? base.cells : []) {
    if (!c || !Number.isInteger(c.row) || !Number.isInteger(c.col)) continue
    byPos.set(`${c.row}:${c.col}`, c)
  }

  const cells: SheetCell[] = []
  for (let r = 0; r < rows; r++) {
    const row = safe[r]
    if (!Array.isArray(row)) continue
    for (let c = 0; c < row.length; c++) {
      const text = row[c] ?? ''
      if (text === '') continue // sparse model: empty cells are simply absent
      const orig = byPos.get(`${r}:${c}`)
      if (orig && cellText(orig.value, orig.style) === text) {
        cells.push(orig)
        continue
      }
      cells.push({ ref: `${colLetter(c)}${r + 1}`, row: r, col: c, value: { t: 's', v: text } })
    }
  }

  const out: SheetTab = {
    name: typeof base.name === 'string' && base.name !== '' ? base.name : 'Sheet1',
    cells,
    maxRow: Math.max(0, rows - 1),
    maxCol: Math.max(0, cols - 1),
  }
  if (base.colWidths !== undefined) out.colWidths = base.colWidths
  if (base.rowHeights !== undefined) out.rowHeights = base.rowHeights
  if (base.merges !== undefined) out.merges = base.merges
  if (base.frozenCols !== undefined) out.frozenCols = base.frozenCols
  if (base.frozenRows !== undefined) out.frozenRows = base.frozenRows
  if (base.hidden !== undefined) out.hidden = base.hidden
  return out
}

/**
 * Worksheet names in workbook order. Names are returned verbatim: the per-sheet
 * CSV export matches on the exact model name, so resolving a display fallback
 * here would break export addressing.
 */
export function tabNames(model: SheetModel | null | undefined): string[] {
  if (model == null || !Array.isArray(model.sheets)) return []
  return model.sheets.map((s) => (s && typeof s.name === 'string' ? s.name : ''))
}

/** Resolve a worksheet by exact name or by 0-based index. Missing → undefined (never throws). */
export function pickTab(
  model: SheetModel | null | undefined,
  nameOrIndex: string | number | null | undefined,
): SheetTab | undefined {
  const sheets = model != null && Array.isArray(model.sheets) ? model.sheets : []
  if (sheets.length === 0) return undefined
  if (typeof nameOrIndex === 'number') {
    if (!Number.isInteger(nameOrIndex)) return undefined
    if (nameOrIndex < 0 || nameOrIndex >= sheets.length) return undefined
    return sheets[nameOrIndex]
  }
  if (typeof nameOrIndex === 'string') {
    return sheets.find((s) => s != null && s.name === nameOrIndex)
  }
  return undefined
}

/**
 * Replace one worksheet, returning a new model (styles/version preserved).
 * An out-of-range index yields an equivalent model rather than throwing — the
 * caller re-derives the index from `tabNames` each render, so a shrink can race
 * a pending edit.
 */
export function replaceTab(model: SheetModel | null | undefined, index: number, tab: SheetTab): SheetModel {
  const sheets = model != null && Array.isArray(model.sheets) ? model.sheets : []
  if (!Number.isInteger(index) || index < 0 || index >= sheets.length) {
    return model != null && Array.isArray(model.sheets)
      ? { ...model, sheets: sheets.slice() }
      : { version: 1, sheets: [] }
  }
  const next = sheets.slice()
  next[index] = tab
  return { ...(model as SheetModel), sheets: next }
}

/** Clamp a worksheet index into `[0, count-1]`; an empty workbook clamps to 0. */
export function clampTabIndex(index: number | null | undefined, count: number): number {
  if (!Number.isFinite(count) || count <= 0) return 0
  const n = Math.trunc(Number(index))
  if (!Number.isFinite(n) || n < 0) return 0
  return n >= count ? count - 1 : n
}

/* ── 只读预览视图模型 ─────────────────────────────────────────────────────
 * ArtifactView（卡片/只读打开）需要「所有工作表 + 行列上限」。这段逻辑原本写在 JSX 里，
 * 不可测；抽成纯函数后既能在自检里钉住，也避免 UI 里各写一份截断规则。 */
export const SHEET_PREVIEW_ROWS = 60
export const SHEET_PREVIEW_COLS = 30

export type SheetPreviewTab = { name: string; rows: CsvGrid; clipped: boolean }

/** 每个工作表一段预览；超过 maxRows/maxCols 的部分截断并置 clipped（调用方必须把 clipped 显示出来，不许静默截断）。 */
export function previewTabs(
  model: SheetModel | null | undefined,
  maxRows: number = SHEET_PREVIEW_ROWS,
  maxCols: number = SHEET_PREVIEW_COLS,
): SheetPreviewTab[] {
  const sheets = Array.isArray((model as { sheets?: unknown } | null | undefined)?.sheets)
    ? ((model as { sheets: SheetTab[] }).sheets)
    : []
  return sheets.map((tab) => {
    const grid = tabToGrid(tab)
    const rows = grid.slice(0, maxRows).map((r) => r.slice(0, maxCols))
    const clipped = grid.length > maxRows || (grid[0]?.length ?? 0) > maxCols
    return { name: tab?.name ?? '', rows, clipped }
  })
}
