import { readFileSync } from 'fs'
import type { CellValue, SheetCell, SheetModel, SheetTab } from './officeModel'
import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from './officeHtmlSanitize'

// ponytail: minimal OOXML sheet parser — jszip + regex, no exceljs. Ignores drawings/charts/styles.
// Upgrade when needing merged cells, formulas, styles, or >64 cols.

async function loadZip(abs: string, signal?: AbortSignal): Promise<import('jszip')> {
  signal?.throwIfAborted?.()
  const buf = readFileSync(abs)
  signal?.throwIfAborted?.()
  const { default: JSZipCtor } = await import('jszip')
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const p = (JSZipCtor as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
  if (!signal) return p as unknown as Promise<import('jszip')>
  return new Promise<import('jszip')>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

function xmlDecode(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function colToIndex(col: string): number {
  let n = 0
  for (let i = 0; i < col.length; i++) n = n * 26 + (col.charCodeAt(i) - 64)
  return n - 1
}

function parseRef(ref: string): { row: number; col: number } | null {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)
  if (!m) return null
  return { col: colToIndex(m[1]), row: parseInt(m[2], 10) - 1 }
}

function colLetter(index: number): string {
  let n = index
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function normalizeTarget(t: string): string {
  // workbook rel targets are relative to xl/, e.g. "worksheets/sheet1.xml" or "/xl/worksheets/sheet1.xml"
  let s = t.trim()
  if (s.startsWith('/')) s = s.slice(1)
  if (s.startsWith('xl/')) return s
  return 'xl/' + s
}

function parseWorkbookSheets(xml: string): { name: string; rid: string }[] {
  const out: { name: string; rid: string }[] = []
  const re = /<sheet\b[^>]*\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const tag = m[0]
    const name = /name="([^"]*)"/.exec(tag)?.[1]
    const rid = /(?:r:id|id)="([^"]*)"/.exec(tag)?.[1]
    if (name != null && rid) out.push({ name: xmlDecode(name), rid })
  }
  // fallback for non-self-closing <sheet>...</sheet>
  if (out.length === 0) {
    const re2 = /<sheet\b[^>]*>/g
    while ((m = re2.exec(xml))) {
      const tag = m[0]
      const name = /name="([^"]*)"/.exec(tag)?.[1]
      const rid = /(?:r:id|id)="([^"]*)"/.exec(tag)?.[1]
      if (name != null && rid) out.push({ name: xmlDecode(name), rid })
    }
  }
  return out
}

function parseRels(xml: string): Map<string, string> {
  const map = new Map<string, string>()
  const re = /<Relationship\b[^>]*\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const tag = m[0]
    const id = /Id="([^"]*)"/.exec(tag)?.[1]
    const target = /Target="([^"]*)"/.exec(tag)?.[1]
    if (id && target) map.set(id, target)
  }
  return map
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = []
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const inner = m[1]
    // collect all <t> inside this <si>
    const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g
    let tm: RegExpExecArray | null
    let s = ''
    while ((tm = tRe.exec(inner))) s += xmlDecode(tm[1])
    out.push(s)
  }
  return out
}

function parseSheetCells(sheetXml: string, sharedStrings: string[]): { cells: SheetCell[]; maxRow: number; maxCol: number } {
  const cells: SheetCell[] = []
  let maxRow = 0
  let maxCol = 0
  let hasAny = false

  // find rows
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g
  // also handle self-closing row? (empty rows) — skip those
  let rowMatch: RegExpExecArray | null
  // track row number for fallback when c has no r
  let rowIdx = 0
  // Need row's r attribute for fallback row number
  const rowTagRe = /<row\b([^>]*)>/g
  // We iterate rows by matching row tags + their content; simpler: regex for whole row including attrs
  const fullRowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g
  // also self-closing rows: <row .../>
  // We'll collect rows in order by scanning with alternation
  // Easiest: split by row pattern that handles both
  const rowScanRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g
  let scan: RegExpExecArray | null
  while ((scan = rowScanRe.exec(sheetXml))) {
    const rowAttrs = scan[1] ?? ''
    const rowInner = scan[2] ?? ''
    const rAttr = /r="(\d+)"/.exec(rowAttrs)?.[1]
    const rowNumber = rAttr ? parseInt(rAttr, 10) - 1 : rowIdx
    rowIdx = rowNumber + 1

    // parse cells inside row
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let colSeq = 0
    let cMatch: RegExpExecArray | null
    while ((cMatch = cellRe.exec(rowInner))) {
      const cAttrs = cMatch[1] ?? ''
      const cInner = cMatch[2] ?? ''
      const refAttr = /r="([^"]*)"/.exec(cAttrs)?.[1]
      const tAttr = /t="([^"]*)"/.exec(cAttrs)?.[1]

      let row: number
      let col: number
      if (refAttr) {
        const parsed = parseRef(refAttr)
        if (!parsed) continue
        row = parsed.row
        col = parsed.col
      } else {
        row = rowNumber
        col = colSeq
      }
      colSeq = col + 1

      // truncation
      if (row >= SHEET_MAX_ROWS || col >= SHEET_MAX_COLS) continue

      // extract value
      const vText = /<v[^>]*>([\s\S]*?)<\/v>/.exec(cInner)?.[1]
      const isText = /<is\b[^>]*>([\s\S]*?)<\/is>/.exec(cInner)?.[1]

      let value: CellValue | null = null
      if (tAttr === 's') {
        if (vText == null) continue
        const idx = parseInt(vText.trim(), 10)
        const s = sharedStrings[idx] ?? ''
        value = { t: 's', v: s }
      } else if (tAttr === 'inlineStr') {
        // <is><t>text</t></is> — may have multiple <t>
        if (isText != null) {
          let s = ''
          const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g
          let tm: RegExpExecArray | null
          while ((tm = tRe.exec(isText))) s += xmlDecode(tm[1])
          value = { t: 's', v: s }
        } else {
          // fallback: any <t> inside cInner
          const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g
          let tm: RegExpExecArray | null
          let s = ''
          while ((tm = tRe.exec(cInner))) s += xmlDecode(tm[1])
          if (s || cInner.includes('<t')) value = { t: 's', v: s }
          else continue
        }
      } else if (tAttr === 'str') {
        // formula cached string — take <v>
        const raw = vText != null ? xmlDecode(vText) : ''
        if (raw === '' && vText == null) continue
        // if it looks numeric treat as s? spec says str is string
        value = { t: 's', v: raw }
      } else if (tAttr === 'b') {
        const raw = (vText ?? '').trim()
        value = { t: 'b', v: raw === '1' }
      } else if (tAttr === 'e') {
        value = { t: 'e' }
      } else {
        // t absent or t="n" — numeric
        if (vText == null) continue
        const raw = vText.trim()
        if (raw === '') continue
        const num = Number(raw)
        if (Number.isNaN(num)) {
          // treat as string fallback
          value = { t: 's', v: xmlDecode(raw) }
        } else {
          value = { t: 'n', v: num }
        }
      }

      if (!value) continue
      // skip empty string cells? keep them if explicitly present but empty? sparse: skip empty s
      // But tasks says sparse: only cells with values — empty string is still a value? keep it; don't over-filter
      const ref = refAttr ?? `${colLetter(col)}${row + 1}`
      cells.push({ ref, row, col, value })
      if (!hasAny) {
        hasAny = true
        maxRow = row
        maxCol = col
      } else {
        if (row > maxRow) maxRow = row
        if (col > maxCol) maxCol = col
      }
    }

    // handle self-closing <c .../> inside row with no inner — no value, skip
  }

  if (!hasAny) return { cells: [], maxRow: 0, maxCol: 0 }
  return { cells, maxRow, maxCol }
}

export async function parseSheet(abs: string, signal?: AbortSignal): Promise<SheetModel | null> {
  try {
    signal?.throwIfAborted?.()
    const zip = await loadZip(abs, signal)
    signal?.throwIfAborted?.()

    // workbook
    const wbFile = zip.file('xl/workbook.xml')
    if (!wbFile) return null
    const wbXml = await wbFile.async('string')
    signal?.throwIfAborted?.()

    const sheets = parseWorkbookSheets(wbXml)
    if (sheets.length === 0) return null

    // rels
    let relMap = new Map<string, string>()
    const relsFile = zip.file('xl/_rels/workbook.xml.rels')
    if (relsFile) {
      const relsXml = await relsFile.async('string')
      relMap = parseRels(relsXml)
    }

    // sharedStrings
    let sharedStrings: string[] = []
    const ssFile = zip.file('xl/sharedStrings.xml')
    if (ssFile) {
      const ssXml = await ssFile.async('string')
      signal?.throwIfAborted?.()
      sharedStrings = parseSharedStrings(ssXml)
    }

    const tabs: SheetTab[] = []
    for (let i = 0; i < sheets.length; i++) {
      signal?.throwIfAborted?.()
      const info = sheets[i]
      const target = relMap.get(info.rid)
      let sheetPath: string | null = null
      if (target) sheetPath = normalizeTarget(target)
      else sheetPath = `xl/worksheets/sheet${i + 1}.xml`

      let sheetXml: string | null = null
      const f = zip.file(sheetPath)
      if (f) sheetXml = await f.async('string')
      else {
        // try without xl/ prefix variant
        const alt = sheetPath.startsWith('xl/') ? sheetPath.slice(3) : 'xl/' + sheetPath
        const f2 = zip.file(alt)
        if (f2) sheetXml = await f2.async('string')
      }
      if (sheetXml == null) {
        // empty sheet placeholder
        tabs.push({ name: info.name, cells: [], maxRow: 0, maxCol: 0 })
        continue
      }
      const { cells, maxRow, maxCol } = parseSheetCells(sheetXml, sharedStrings)
      // cap already applied per-cell; maxRow/Col already within caps except need clamp
      tabs.push({ name: info.name, cells, maxRow: Math.min(maxRow, SHEET_MAX_ROWS - 1), maxCol: Math.min(maxCol, SHEET_MAX_COLS - 1) })
    }

    if (tabs.length === 0) return null
    return { version: 1, sheets: tabs }
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') throw e
    // also handle signal aborted
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  }
}
