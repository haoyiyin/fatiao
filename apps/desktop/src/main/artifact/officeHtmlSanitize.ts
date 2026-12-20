// ponytail: heavy deps (exceljs/jszip/linkedom) are lazy-loaded per function so
// artifact/tools dynamic import (non-office path) does not pull the ~2MB adapters chunk.
// Upgrade when bundling changes or when static import is needed for tree-shaking.

/**
 * Editable sheet MODEL + export ceiling. parseSheet.ts and xlsxOoxml.ts import these.
 * ponytail: 256 cols × 10000 rows, upgrade when a real spreadsheet exceeds either bound
 * (Excel ceiling is 16384×1048576; 256×10000 already bounds a dense sheet to ~2.5M cells
 * so the sparse JSON model and preview export stay reasonable).
 */
export const SHEET_MAX_COLS = 256
export const SHEET_MAX_ROWS = 10000

/** HTML artifact ceiling (artifact/schema.ts `html`). */
export const HTML_MAX_CHARS = 1_048_576

// ponytail: file-card THUMBNAIL ceiling stays 64×2000. The preview is best-effort and the
// real .xlsx bytes survive on disk (format:'file' card keeps sourcePath); the editable model
// uses SHEET_MAX_* above. Upgrade only if a richer card thumbnail is wanted.
const PREVIEW_SHEET_MAX_COLS = 64
const PREVIEW_SHEET_MAX_ROWS = 2000

// CSV `spreadsheet` content is zod-capped in schema.ts (columns .max(64), rows .max(2000)).
// parseCsvSheet fail-opens to a generic file card above this, so a CSV is never silently
// truncated and never exceeds the schema. Keep in sync with schema.ts.
// The row cap counts TOTAL rows including the header (#158): 1999 data rows (2000 lines)
// still fits a spreadsheet card; 2000 data rows (2001 lines) degrades to a `file` card.
export const CSV_SPREADSHEET_MAX_COLS = 64
export const CSV_SPREADSHEET_MAX_ROWS = 2000

const DROP_TAGS = new Set(['script', 'noscript', 'iframe', 'object', 'embed', 'applet'])

function needsHtmlWrapper(html: string): boolean {
  const t = html.trimStart()
  if (!t) return false
  if (/^<!doctype/i.test(t)) return false
  if (/^<html[\s>]/i.test(t)) return false
  return true
}

function toParseableHtml(html: string): string {
  // linkedom fragment parse (e.g. "<style>…</style><section>…</section>") puts only the
  // first top-level element into documentElement; siblings become Document children and
  // are invisible to documentElement.outerHTML. Wrapping in <html><body> before parse
  // makes body.innerHTML contain all top-level elements in order. Chose parse-time fix
  // over serialize-time stitching because documentElement may itself be a fragment element
  // (e.g. <style>), so serialize cannot reliably "move siblings into body" without
  // building a new document — wrapping is a single deterministic transform.
  if (!needsHtmlWrapper(html)) return html
  return `<html><head></head><body>${html}</body></html>`
}

function serializeDocument(document: Document): string {
  // Defensive fallback: if parse still produced sibling Document children (e.g. caller
  // bypassed toParseableHtml), stitch element siblings after documentElement into body
  // before serializing. For normal wrapped input this branch is dead.
  const de = document.documentElement as Element | null
  if (de && de.tagName.toLowerCase() !== 'html') {
    const kids = Array.from((document as unknown as { childNodes: NodeListOf<ChildNode> }).childNodes)
    const idx = kids.indexOf(de as unknown as ChildNode)
    const after = idx >= 0 ? kids.slice(idx + 1).filter((n) => n.nodeType === 1) : []
    if (after.length) {
      // Synthesize a real <html><head></head><body>…</body></html> containing all children
      // in order, rather than appending into the fragment element (e.g. <style>) itself.
      const allEls = kids.filter((n) => n.nodeType === 1) as Element[]
      const inner = allEls.map((e) => e.outerHTML).join('')
      return `<!DOCTYPE html>\n<html><head></head><body>${inner}</body></html>`
    }
  } else if (de) {
    const kids = Array.from((document as unknown as { childNodes: NodeListOf<ChildNode> }).childNodes)
    const idx = kids.indexOf(de as unknown as ChildNode)
    const after = idx >= 0 ? kids.slice(idx + 1).filter((n) => n.nodeType === 1) : []
    if (after.length && document.body) {
      for (const sib of after) document.body.appendChild(sib as unknown as Node)
    }
  }
  const html = document.documentElement?.outerHTML ?? ''
  if (!html) {
    const all = Array.from((document as unknown as { childNodes: NodeListOf<ChildNode> }).childNodes)
      .filter((n) => n.nodeType === 1)
      .map((n) => (n as Element).outerHTML)
      .join('')
    if (!all) return ''
    return `<!DOCTYPE html>\n<html><head></head><body>${all}</body></html>`
  }
  if (/^<!DOCTYPE/i.test(html)) return html
  return `<!DOCTYPE html>\n${html}`
}

function scrubAttrs(el: Element): void {
  const attrs = Array.from(el.attributes)
  for (const a of attrs) {
    const name = a.name.toLowerCase()
    const val = (a.value ?? '').trim()
    if (name.startsWith('on')) {
      el.removeAttribute(a.name)
      continue
    }
    if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action' || name === 'formaction') {
      const low = val.toLowerCase()
      if (low.startsWith('javascript:') || low.startsWith('data:text/html')) {
        el.removeAttribute(a.name)
      }
    }
  }
}

function walkDrop(root: ParentNode): void {
  const kids = Array.from(root.childNodes)
  for (const child of kids) {
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.tagName.toLowerCase()
    if (DROP_TAGS.has(tag)) {
      el.remove()
      continue
    }
    if (tag === 'meta') {
      const http = (el.getAttribute('http-equiv') ?? '').toLowerCase()
      if (http === 'refresh') {
        el.remove()
        continue
      }
    }
    if (tag === 'link') {
      const rel = (el.getAttribute('rel') ?? '').toLowerCase()
      if (rel.includes('stylesheet') || rel.includes('preload') || rel.includes('modulepreload')) {
        el.remove()
        continue
      }
    }
    scrubAttrs(el)
    walkDrop(el)
  }
}

/** Strip scripts / handlers / nested frames. Keep `<style>` and tables. */
export async function sanitizeOfficeHtml(html: string): Promise<string> {
  const { parseHTML } = await import('linkedom')
  const { document } = parseHTML(toParseableHtml(html))
  walkDrop(document)
  return serializeDocument(document)
}

/**
 * PresentationEditor keys off `section.slide`.
 * If the parsed HTML already has them, leave structure.
 * Else wrap body as one slide so the deck editor still mounts.
 */
export async function ensurePptxDeck(html: string): Promise<string> {
  const { parseHTML } = await import('linkedom')
  const { document } = parseHTML(toParseableHtml(html))
  if (document.querySelector('section.slide')) {
    return serializeDocument(document)
  }
  const body = document.body
  if (!body) {
    const root = document.documentElement
    if (!root) return html
    root.innerHTML = `<body><section class="slide">${root.innerHTML}</section></body>`
    return serializeDocument(document)
  }
  const inner = body.innerHTML
  body.innerHTML = `<section class="slide">${inner}</section>`
  return serializeDocument(document)
}

function cellStr(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

export function colLetter(index: number): string {
  let n = index
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

export function capSheet(
  sheet: { columns: string[]; rows: string[][] },
  maxCols: number = SHEET_MAX_COLS,
  maxRows: number = SHEET_MAX_ROWS,
): {
  columns: string[]
  rows: string[][]
} {
  const columns = (sheet.columns.length ? sheet.columns : ['A']).slice(0, maxCols)
  const width = columns.length
  const rows = sheet.rows.slice(0, maxRows).map((r) => {
    const next = r.slice(0, width)
    while (next.length < width) next.push('')
    return next
  })
  return {
    columns,
    rows: rows.length > 0 ? rows : [columns.map(() => '')],
  }
}

function excelCellText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (typeof value === 'object') {
    const v = value as {
      text?: unknown
      result?: unknown
      formula?: unknown
      richText?: { text?: string }[]
      hyperlink?: unknown
      error?: unknown
    }
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text ?? '').join('')
    if (v.result != null) return excelCellText(v.result)
    if (typeof v.text === 'string') return v.text
    if (typeof v.formula === 'string') return `=${v.formula.replace(/^=/, '')}`
    if (typeof v.error === 'string') return v.error
  }
  return String(value)
}

/** First worksheet only. Empty book → one blank cell. Null = unreadable. */
export async function parseXlsxFirstSheet(
  abs: string,
  signal?: AbortSignal,
): Promise<{ columns: string[]; rows: string[][] } | null> {
  signal?.throwIfAborted?.()
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.readFile(abs)
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || signal?.aborted) throw e
    return null
  }
  signal?.throwIfAborted?.()
  const ws = wb.worksheets[0]
  if (!ws) return { columns: ['A'], rows: [['']] }
  const maxCol = Math.min(Math.max(ws.columnCount || 0, 1), PREVIEW_SHEET_MAX_COLS)
  const maxRow = Math.min(Math.max(ws.rowCount || 0, 1), PREVIEW_SHEET_MAX_ROWS)
  const headerRow = ws.getRow(1)
  const columns: string[] = []
  for (let c = 1; c <= maxCol; c++) {
    const t = excelCellText(headerRow.getCell(c).value)
    columns.push(t || colLetter(c - 1))
  }
  const rows: string[][] = []
  for (let r = 2; r <= maxRow; r++) {
    const row = ws.getRow(r)
    const arr: string[] = []
    for (let c = 1; c <= maxCol; c++) {
      arr.push(excelCellText(row.getCell(c).value))
    }
    rows.push(arr)
  }
  return capSheet({ columns, rows }, PREVIEW_SHEET_MAX_COLS, PREVIEW_SHEET_MAX_ROWS)
}

export interface CsvSheet {
  columns: string[]
  rows: string[][]
}

/**
 * `parseCsvSheet` verdict. A bare `null` could not say WHY a CSV stayed a file card, so the
 * 2000-data-row path ended up reporting the DOCUMENT character cap (`524288 字符`) for a
 * 54 KB file (#158). `rows`/`cols` are the RAW dims (rows = total lines INCLUDING the header).
 */
export type CsvSheetParseResult =
  | { ok: true; sheet: CsvSheet; colCount: number; rowCount: number }
  | { ok: false; reason: 'rows' | 'cols' | 'unreadable'; rows: number; cols: number }

/**
 * CSV via exceljs. `{ok:false}` = unreadable OR raw dims over the `spreadsheet` schema
 * ceiling (64×2000, mirrors schema.ts) — the caller fail-opens to a file card, so CSV data
 * is never silently truncated. `reason` says which ceiling and `rows`/`cols` how far over.
 */
export async function parseCsvSheet(abs: string): Promise<CsvSheetParseResult> {
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  try {
    // Mandatory identity map: exceljs's default CSV mapper runs 4x dayjs parse attempts
    // per non-numeric cell (locking the process for minutes on large CSVs) and coerces
    // leading-zero IDs / ISO date strings. Keep raw cell text verbatim.
    await wb.csv.readFile(abs, { map: (value: string) => value })
  } catch {
    return { ok: false, reason: 'unreadable', rows: 0, cols: 0 }
  }
  const ws = wb.worksheets[0]
  if (!ws) return { ok: true, sheet: { columns: ['A'], rows: [['']] }, colCount: 1, rowCount: 1 }
  const colCount = Math.max(ws.columnCount || 0, 1)
  const rowCount = Math.max(ws.rowCount || 0, 1)
  if (colCount > CSV_SPREADSHEET_MAX_COLS) {
    return { ok: false, reason: 'cols', rows: rowCount, cols: colCount }
  }
  if (rowCount > CSV_SPREADSHEET_MAX_ROWS) {
    return { ok: false, reason: 'rows', rows: rowCount, cols: colCount }
  }
  const maxCol = Math.min(colCount, SHEET_MAX_COLS)
  const maxRow = Math.min(rowCount, SHEET_MAX_ROWS)
  const headerRow = ws.getRow(1)
  const columns: string[] = []
  for (let c = 1; c <= maxCol; c++) {
    const t = excelCellText(headerRow.getCell(c).value)
    columns.push(t || colLetter(c - 1))
  }
  const rows: string[][] = []
  for (let r = 2; r <= maxRow; r++) {
    const row = ws.getRow(r)
    const arr: string[] = []
    for (let c = 1; c <= maxCol; c++) {
      arr.push(excelCellText(row.getCell(c).value))
    }
    rows.push(arr)
  }
  const sheet = capSheet({ columns, rows })
  return { ok: true, sheet, colCount, rowCount }
}


