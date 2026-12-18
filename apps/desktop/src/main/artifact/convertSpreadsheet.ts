import { readFileSync } from 'fs'
import { formatCellForDisplay } from '@fatiao/shared'
import type { CellValue, SheetCellStyle, SheetModel, SheetTab } from './officeModel'
import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from './officeHtmlSanitize'
import { createZipReadBudget, readZipEntryString } from './pptxMedia'

export type ConvertSpreadsheetResult = {
  ok: boolean
  content: string // csv
  warnings: string[]
  droppedCount: number
  droppedSheets: string[]
  imagesInlined: number
  imagesSkipped: number
  reason?: string
}

function csvEscape(cell: string): string {
  if (cell.includes('"') || cell.includes(',') || cell.includes('\n') || cell.includes('\r')) return '"' + cell.replace(/"/g, '""') + '"'
  return cell
}

function cellString(v: CellValue, style?: SheetCellStyle): string {
  return formatCellForDisplay(v, style)
}

// ── One worksheet → CSV ─────────────────────────────────────────────────────
// Dense grid built from the sparse cells; trailing fully-empty rows/cols are trimmed
// for compactness (the same shape convertXlsxToCsv has always produced for sheet 1).
// Cell text goes through the shared display formatter (F5): a date/percent/currency
// cell exports what the user sees. `General`/absent styles stay plain decimals
// (`String(v.v)`, no separators) so downstream CSV parsing is unaffected.
// maxRow/maxCol are widened to the actual cell extent, so a model whose stored
// bounds lag its cells loses nothing (mirrors renderSheetTab's effective-dims rule).
export function sheetTabToCsv(tab: SheetTab): string {
  const cells = Array.isArray(tab?.cells) ? tab.cells : []
  if (cells.length === 0) return ''
  let maxRow = Math.max(0, tab.maxRow | 0)
  let maxCol = Math.max(0, tab.maxCol | 0)
  for (const c of cells) {
    if (c.row > maxRow) maxRow = c.row
    if (c.col > maxCol) maxCol = c.col
  }
  const rows: string[][] = Array.from({ length: maxRow + 1 }, () => Array.from({ length: maxCol + 1 }, () => ''))
  for (const c of cells) {
    if (c.row < 0 || c.col < 0) continue
    rows[c.row][c.col] = cellString(c.value, c.style)
  }
  let lastRow = rows.length - 1
  while (lastRow >= 0 && rows[lastRow].every(v => v === '')) lastRow--
  if (lastRow < 0) return ''
  const trimmed = rows.slice(0, lastRow + 1)
  let lastCol = 0
  for (const r of trimmed) for (let i = r.length - 1; i >= 0; i--) if (r[i] !== '') { if (i > lastCol) lastCol = i; break }
  return trimmed.map(r => r.slice(0, lastCol + 1).map(csvEscape).join(',')).join('\n')
}

/** Sheet names of a workbook, in workbook order. */
export function sheetModelNames(model: SheetModel | null | undefined): string[] {
  if (model == null || !Array.isArray(model.sheets)) return []
  return model.sheets.map(s => s.name)
}

/**
 * Import warning for a multi-tab workbook. The artifact keeps every worksheet, but the
 * card preview and the editor grid render one at a time, so say which one — never落 silently.
 */
export function sheetImportWarning(sheetNames: string[]): string[] {
  if (sheetNames.length <= 1) return []
  return [`共 ${sheetNames.length} 张工作表（${sheetNames.join('、')}）：已全部保留；预览显示第一张`]
}

// ── .xlsx → CSV (first worksheet only; kept for callers that only take CSV) ──

export async function convertXlsxToCsv(abs: string): Promise<ConvertSpreadsheetResult> {
  try {
    const { parseSheet } = await import('./parseSheet')
    const model = await parseSheet(abs)
    if (model == null) return { ok: false, content: '', warnings: ['无法解析表格'], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: '无法解析表格' }
    if (!model.sheets.length) return { ok: true, content: '', warnings: ['空工作簿'], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0 }
    const first = model.sheets[0]
    const droppedSheets = model.sheets.slice(1).map(s => s.name)
    const warnings = droppedSheets.length ? [`跳过 ${droppedSheets.length} 张工作表: ${droppedSheets.join(', ')}`] : []
    return { ok: true, content: sheetTabToCsv(first), warnings, droppedCount: droppedSheets.length, droppedSheets, imagesInlined: 0, imagesSkipped: 0 }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, content: '', warnings: [msg], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: msg }
  }
}

// ── Silent-truncation detection (F-SHEET-CAP) ────────────────────────────────
// parseSheet drops every cell/row beyond SHEET_MAX_ROWS/SHEET_MAX_COLS without a word,
// so a 50000-row sheet imports as 10000 rows and `warnings: []`. Re-read the raw
// worksheet XML and report what was dropped. Under-report rather than over-report:
// only the real row/cell refs in the part count (a stale <dimension> is ignored).

/** 1-based column count of an Excel column reference ('A' → 1, 'AA' → 27). */
function colRefToCount(col: string): number {
  let n = 0
  for (let i = 0; i < col.length; i++) n = n * 26 + (col.charCodeAt(i) - 64)
  return n
}

/** Rows/cols present in a worksheet part, as counts (1-based). 0 = nothing countable. */
export function detectWorksheetOverflow(xml: string): { rows: number; cols: number } {
  let maxRow = 0
  let rowCount = 0
  let sawRowAttr = false
  const rowRe = /<row\b[^>]*>/g
  let m: RegExpExecArray | null
  while ((m = rowRe.exec(xml))) {
    rowCount++
    const r = /\br="(\d+)"/.exec(m[0])?.[1]
    if (r != null) {
      sawRowAttr = true
      const n = parseInt(r, 10)
      if (Number.isFinite(n) && n > maxRow) maxRow = n
    }
  }
  // No r attr at all: the sequential row count is the extent parseSheet would walk.
  if (!sawRowAttr && rowCount > maxRow) maxRow = rowCount
  let maxCol = 0
  const cellRe = /<c\b[^>]*\br="([A-Z]+)\d+"/g
  while ((m = cellRe.exec(xml))) {
    const n = colRefToCount(m[1])
    if (n > maxCol) maxCol = n
  }
  return { rows: maxRow, cols: maxCol }
}

function normalizeWorksheetTarget(t: string): string {
  let s = t.trim()
  if (s.startsWith('/')) s = s.slice(1)
  if (s.startsWith('xl/')) return s
  return 'xl/' + s
}

/**
 * Warnings for worksheets whose raw XML carries more rows/cols than the import cap keeps.
 * Best-effort: any zip/shape surprise yields no warning (never a false alarm).
 */
async function collectTruncationWarnings(abs: string, signal?: AbortSignal): Promise<string[]> {
  try {
    signal?.throwIfAborted?.()
    const buf = readFileSync(abs)
    const { default: JSZipCtor } = await import('jszip')
    const zip = await (JSZipCtor as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
    const budget = createZipReadBudget()

    const wbFile = zip.file('xl/workbook.xml')
    if (!wbFile) return []
    const wbXml = await readZipEntryString(wbFile, budget)
    // <sheet name="..." r:id="..."/> in workbook order (same order as model.sheets).
    const sheets: { name: string; rid: string }[] = []
    const sheetTagRe = /<sheet\b[^>]*>/g
    let m: RegExpExecArray | null
    while ((m = sheetTagRe.exec(wbXml))) {
      const name = /name="([^"]*)"/.exec(m[0])?.[1]
      const rid = /(?:r:id|id)="([^"]*)"/.exec(m[0])?.[1]
      if (name != null && rid) sheets.push({ name, rid })
    }
    if (sheets.length === 0) return []

    const relMap = new Map<string, string>()
    const relsFile = zip.file('xl/_rels/workbook.xml.rels')
    if (relsFile) {
      const relsXml = await readZipEntryString(relsFile, budget)
      const relRe = /<Relationship\b[^>]*>/g
      while ((m = relRe.exec(relsXml))) {
        const id = /Id="([^"]*)"/.exec(m[0])?.[1]
        const target = /Target="([^"]*)"/.exec(m[0])?.[1]
        if (id && target) relMap.set(id, target)
      }
    }

    const out: string[] = []
    for (let i = 0; i < sheets.length; i++) {
      signal?.throwIfAborted?.()
      const rel = relMap.get(sheets[i].rid)
      const path = rel ? normalizeWorksheetTarget(rel) : `xl/worksheets/sheet${i + 1}.xml`
      const f = zip.file(path) ?? zip.file(path.startsWith('xl/') ? path.slice(3) : 'xl/' + path)
      if (!f) continue
      const xml = await readZipEntryString(f, budget)
      const { rows, cols } = detectWorksheetOverflow(xml)
      if (rows > SHEET_MAX_ROWS) {
        out.push(`“${sheets[i].name}” 实际 ${rows} 行，超过上限 ${SHEET_MAX_ROWS} 行，已截断保留前 ${SHEET_MAX_ROWS} 行`)
      }
      if (cols > SHEET_MAX_COLS) {
        out.push(`“${sheets[i].name}” 实际 ${cols} 列，超过上限 ${SHEET_MAX_COLS} 列，已截断保留前 ${SHEET_MAX_COLS} 列`)
      }
    }
    return out
  } catch {
    return []
  }
}

// ── .xlsx → full SheetModel (every worksheet kept) ──────────────────────────

export type ConvertSheetsResult = {
  ok: boolean
  /** The whole workbook: every tab with its own name/cells/maxRow/maxCol (+ styles when present). */
  model: SheetModel | null
  sheetNames: string[]
  warnings: string[]
  reason?: string
}

/**
 * Convert an .xlsx/.xls into the full SheetModel — the "keep every worksheet" import path.
 * Nothing is dropped: each tab keeps its own cells and dimensions; workbook-wide styles ride along.
 * Degradations (never silent): a multi-tab workbook gets a warning naming every sheet, and empty
 * tabs are called out by name.
 */
export async function convertXlsxToSheets(abs: string, signal?: AbortSignal): Promise<ConvertSheetsResult> {
  try {
    const { parseSheet } = await import('./parseSheet')
    const model = await parseSheet(abs, signal)
    if (model == null) return { ok: false, model: null, sheetNames: [], warnings: ['无法解析表格'], reason: '无法解析表格' }
    const sheetNames = sheetModelNames(model)
    if (sheetNames.length === 0) return { ok: true, model, sheetNames, warnings: ['空工作簿'] }
    const warnings: string[] = sheetImportWarning(sheetNames)
    const empty = model.sheets.filter(s => !Array.isArray(s.cells) || s.cells.length === 0).map(s => s.name)
    if (empty.length) warnings.push(`有 ${empty.length} 张空工作表: ${empty.join('、')}`)
    warnings.push(...(await collectTruncationWarnings(abs, signal)))
    return { ok: true, model, sheetNames, warnings }
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || (e as Error)?.name === 'AbortError') throw e
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, model: null, sheetNames: [], warnings: [msg], reason: msg }
  }
}

// ── Per-sheet CSV export (one file per worksheet) ────────────────────────────

export type SheetCsvExport = { sheetName: string; fileName: string; csv: string }

export type SheetCsvExportsResult = {
  items: SheetCsvExport[]
  sheetNames: string[]
  warnings: string[]
  reason?: string
}

// Windows/macOS-illegal filename characters, plus control chars.
const ILLEGAL_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g

/** Make a sheet name usable as a filename fragment. Never returns '' (falls back to `fallback`). */
export function safeSheetFileNamePart(name: string, fallback = 'Sheet'): string {
  const cleaned = String(name ?? '')
    .replace(ILLEGAL_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
  return cleaned.slice(0, 80) || fallback
}

/** `<artifactName>-<sheetName>.csv`, both parts sanitized; a trailing .xlsx/.xls/.csv is dropped. */
export function csvFileNameForSheet(artifactName: string | undefined, sheetName: string): string {
  const base = safeSheetFileNamePart(String(artifactName ?? '').replace(/\.(xlsx|xls|csv)$/i, ''), 'table')
  return `${base}-${safeSheetFileNamePart(sheetName)}.csv`
}

/**
 * Per-sheet CSV exports for a full SheetModel — `<工件名>-<表名>.csv` naming, sheet name
 * sanitized for the filesystem. Pass `opts.sheetName` to export exactly one worksheet
 * (the API-level sheet selector); an unknown name yields `items: []` plus a warning
 * instead of silently falling back to the first sheet.
 */
export function sheetModelCsvExports(
  model: SheetModel | null | undefined,
  opts?: { artifactName?: string; sheetName?: string },
): SheetCsvExportsResult {
  const sheets = model != null && Array.isArray(model.sheets) ? model.sheets : []
  if (sheets.length === 0) return { items: [], sheetNames: [], warnings: ['空工作簿'] }
  const sheetNames = sheets.map(s => s.name)
  if (opts?.sheetName != null) {
    const hit = sheets.filter(s => s.name === opts.sheetName)
    if (hit.length === 0) {
      const msg = `未找到工作表: ${opts.sheetName}（可用: ${sheetNames.join('、')}）`
      return { items: [], sheetNames, warnings: [msg], reason: msg }
    }
    return { items: hit.map(s => ({ sheetName: s.name, fileName: csvFileNameForSheet(opts.artifactName, s.name), csv: sheetTabToCsv(s) })), sheetNames, warnings: [] }
  }
  const warnings: string[] = []
  if (sheetNames.length > 1) warnings.push(`逐表导出 ${sheetNames.length} 个 CSV（一表一文件）`)
  return {
    items: sheets.map(s => ({ sheetName: s.name, fileName: csvFileNameForSheet(opts?.artifactName, s.name), csv: sheetTabToCsv(s) })),
    sheetNames,
    warnings,
  }
}
