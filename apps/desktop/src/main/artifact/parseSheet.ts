import { readFileSync } from 'fs'
import type { CellValue, SheetCell, SheetModel, SheetStyles, SheetTab, SheetMerge } from './officeModel'
import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from './officeHtmlSanitize'
import { parseStylesXml, resolveCellStyle } from './sheetStyles'
import { decodeXmlCharRefs } from './xmlCharRefs'

// ponytail: minimal OOXML sheet parser — jszip + regex for the sheet part, real XML DOM (linkedom) for xl/styles.xml, no exceljs.
// Drawings/charts/defaultColWidth ignored; hidden sheets are carried as SheetTab.hidden (workbook.xml <sheet state>) and hidden rows/cols as SheetTab.hiddenRows/hiddenCols (<row|<col hidden>); classic cell comments (xl/comments*.xml) are read into SheetCell.comment. Merged cells are parsed (display-only, no authoring/unmerge; outer border beyond the merged area not specially rendered) via XML DOM on the sheet part; widths/heights via regex; styling via sheetStyles.ts.
// Upgrade when needing defaultColWidth handling or threaded comments.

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

// XML 1.0 forbids most C0 controls outright; producers still smuggle them in as numeric char refs
// (`<t>ctrl&#1;chars</t>`), and a control char that reaches the model either kills the next
// XML write or comes back shorter. Tab/LF/CR stay (they are legal and meaningful in a cell).
const XML_INVALID_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g
function stripXmlInvalid(s: string): string {
  return s.replace(XML_INVALID_CHARS, '')
}

// ponytail: shared decoder — decodeXmlCharRefs (xmlCharRefs.ts) fixes non-BMP numeric char refs
// (String.fromCharCode truncated &#128421; -> U+F5A5). Keep xmlDecode as a thin alias so the
// many call sites below stay stable. Every decoded string is also stripped of XML-illegal C0
// controls, so the fix covers shared strings, inline strings, formulas, error text and sheet names
// in one place (B7).
function xmlDecode(s: string): string {
  return stripXmlInvalid(decodeXmlCharRefs(s))
}

// Spreadsheet injection (CSV/DDE formula injection): a formula that makes Excel/Sheets launch a
// program, phone home, or render an attacker URL. The cell is still imported (the formula text is
// the user's data), but it is marked `dangerous` and the xlsx writer emits it as inert text.
const DANGEROUS_FORMULA: RegExp[] = [
  // classic DDE: =cmd|'/c calc'!A0 / =dde|… / =ddeauto|… / =exec|…
  /(?:^|[^A-Za-z0-9_])(?:cmd|dde|ddeauto|exec)\s*\|/i,
  // a pipe followed by a quoted argument — the DDE argument shape, even behind a spoofed name
  /\|[\s\S]*["']/,
  /^HYPERLINK\s*\(/i,
  /^WEBSERVICE\s*\(/i,
  /^IMPORT(?:DATA|XML|HTML|RANGE|FEED)\s*\(/i,
  /^RTD\s*\(/i,
]
function isDangerousFormula(bare: string): boolean {
  const f = bare.replace(/^=+/, '')
  return DANGEROUS_FORMULA.some((re) => re.test(f))
}
function isHiddenAttr(attrs: string): boolean {
  return /\shidden\s*=\s*"(?:1|true)"/.test(attrs)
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

function parseWorkbookSheets(xml: string): { name: string; rid: string; hidden: boolean; hiddenState?: 'hidden' | 'veryHidden' }[] {
  const out: { name: string; rid: string; hidden: boolean; hiddenState?: 'hidden' | 'veryHidden' }[] = []
  const readTag = (tag: string): { name: string; rid: string; hidden: boolean; hiddenState?: 'hidden' | 'veryHidden' } | null => {
    const name = /name="([^"]*)"/.exec(tag)?.[1]
    const rid = /(?:r:id|id)="([^"]*)"/.exec(tag)?.[1]
    if (name == null || !rid) return null
    // state="veryHidden" is Excel's stronger level (not reachable from the UI); both render as a
    // hidden tab. hidden:true is kept for backward compatibility; hiddenState carries the exact level.
    const state = /state="([^"]*)"/.exec(tag)?.[1]
    const hiddenState = state === 'veryHidden' ? 'veryHidden' : state === 'hidden' ? 'hidden' : undefined
    return { name: xmlDecode(name), rid, hidden: hiddenState != null, ...(hiddenState ? { hiddenState } : {}) }
  }
  const re = /<sheet\b[^>]*\/>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const rec = readTag(m[0])
    if (rec) out.push(rec)
  }
  // fallback for non-self-closing <sheet>...</sheet>
  if (out.length === 0) {
    const re2 = /<sheet\b[^>]*>/g
    while ((m = re2.exec(xml))) {
      const rec = readTag(m[0])
      if (rec) out.push(rec)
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

const COL_WIDTH_MAX = 255
const ROW_HEIGHT_MAX = 409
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
// ponytail: merges are display-only — parsed for renderSheet colspan/rowspan, no authoring API (unmerge/edit) emitted. Outer border beyond the merged rect not rendered.
async function parseMergeCells(sheetXml: string): Promise<import('@fatiao/shared').SheetMerge[] | undefined> {
  try {
    const { DOMParser } = await import('linkedom')
    const doc = new DOMParser().parseFromString(sheetXml, 'text/xml') as unknown as Document
    const nodes = doc.getElementsByTagName('mergeCell')
    const out: import('@fatiao/shared').SheetMerge[] = []
    const seen = new Set<string>()
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i] as unknown as Element
      const ref = el.getAttribute?.('ref') ?? (el as unknown as { getAttribute?(n: string): string | null }).getAttribute?.('ref') ?? null
      if (!ref) continue
      // ref is "A1:D1" or single "A1" (degenerate, skip)
      const parts = ref.split(':')
      if (parts.length !== 2) continue
      const a = parseRef(parts[0].trim().toUpperCase())
      const b = parseRef(parts[1].trim().toUpperCase())
      if (!a || !b) continue
      let r1 = Math.min(a.row, b.row), r2 = Math.max(a.row, b.row)
      let c1 = Math.min(a.col, b.col), c2 = Math.max(a.col, b.col)
      if (r1 === r2 && c1 === c2) continue
      // clamp to sheet caps
      if (r1 >= SHEET_MAX_ROWS || c1 >= SHEET_MAX_COLS) continue
      if (r2 >= SHEET_MAX_ROWS) r2 = SHEET_MAX_ROWS - 1
      if (c2 >= SHEET_MAX_COLS) c2 = SHEET_MAX_COLS - 1
      // skip overlapping with already-accepted rects
      let overlap = false
      for (const m of out) {
        if (!(r2 < m.r1 || r1 > m.r2 || c2 < m.c1 || c1 > m.c2)) { overlap = true; break }
      }
      if (overlap) continue
      const key = `${r1},${c1},${r2},${c2}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ r1, c1, r2, c2 })
    }
    return out.length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

function parseSplitCount(raw: string | null): number | undefined {
  if (raw == null) return undefined
  const t = raw.trim()
  if (!/^\d+$/.test(t)) return undefined
  const n = parseInt(t, 10)
  return Number.isFinite(n) ? n : undefined
}

// ponytail: frozen panes are read as 0-based counts (frozenCols/frozenRows); only state="frozen"/"frozenSplit" (same meaning: the top-left pane is frozen, not a movable split) counts. state="split" panes, topLeftCell and other selection panes are not represented; a MALFORMED split attr leaves the fields absent. A MISSING xSplit/ySplit means 0 for that axis: Excel/openpyxl omit xSplit for rows-only freezes (and ySplit for cols-only), so the pane must still count. Upgrade when non-frozen split panes must round-trip.
async function parseFrozenPanes(sheetXml: string): Promise<{ frozenCols: number; frozenRows: number } | undefined> {
  try {
    const { DOMParser } = await import('linkedom')
    const doc = new DOMParser().parseFromString(sheetXml, 'text/xml') as unknown as Document
    const sheetViews = doc.getElementsByTagName('sheetView')
    for (let i = 0; i < sheetViews.length; i++) {
      const sv = sheetViews[i] as unknown as Element
      const panes = sv.getElementsByTagName('pane')
      if (!panes || panes.length === 0) continue
      const pane = panes[0] as unknown as Element
      const state = pane.getAttribute?.('state') ?? null
      if (state !== 'frozen' && state !== 'frozenSplit') continue
      const rawXSplit = pane.getAttribute?.('xSplit') ?? null
      const rawYSplit = pane.getAttribute?.('ySplit') ?? null
      const frozenCols = rawXSplit == null ? 0 : parseSplitCount(rawXSplit)
      const frozenRows = rawYSplit == null ? 0 : parseSplitCount(rawYSplit)
      if (frozenCols === undefined || frozenRows === undefined) return undefined
      if (frozenCols === 0 && frozenRows === 0) return undefined
      return { frozenCols, frozenRows }
    }
    return undefined
  } catch {
    return undefined
  }
}

// <col> carries BOTH width and visibility (`hidden="1"`), and a hidden column may have no width
// attribute at all — so width is optional here (unlike the old width-only pass).
function parseCols(sheetXml: string): { colWidths?: Record<number, number>; hiddenCols?: number[] } {
  const out: Record<number, number> = {}
  const hidden: number[] = []
  const re = /<col\b[^>]*\/>/g
  let m: RegExpExecArray | null
  // also handle non-self-closing <col ...>
  const altRe = /<col\b[^>]*>/g
  const tags = new Set<string>()
  while ((m = re.exec(sheetXml))) tags.add(m[0])
  // include non-self-closing that were not already captured (avoid double)
  while ((m = altRe.exec(sheetXml))) {
    const t = m[0]
    if (!t.endsWith('/>')) tags.add(t)
    else if (!tags.has(t)) tags.add(t)
  }
  for (const tag of tags) {
    const minS = /min="([^"]*)"/.exec(tag)?.[1]
    const maxS = /max="([^"]*)"/.exec(tag)?.[1]
    const wS = /width="([^"]*)"/.exec(tag)?.[1]
    if (minS == null || maxS == null) continue
    const min = parseInt(minS, 10)
    const max = parseInt(maxS, 10)
    if (!Number.isFinite(min) || !Number.isFinite(max)) continue
    const w = wS != null ? clampWidth(parseFloat(wS)) : null
    const isHidden = isHiddenAttr(tag)
    if (w == null && !isHidden) continue
    // ponytail: BestFit/customWidth are ignored beyond width preservation.
    for (let c = min; c <= max; c++) {
      const idx = c - 1 // 1-based inclusive -> 0-based
      if (idx < 0 || idx >= SHEET_MAX_COLS) continue // cap: SHEET_MAX_COLS
      if (w != null) out[idx] = w
      if (isHidden) hidden.push(idx)
    }
  }
  return {
    ...(Object.keys(out).length > 0 ? { colWidths: out } : {}),
    ...(hidden.length > 0 ? { hiddenCols: hidden.sort((a, b) => a - b) } : {}),
  }
}

// ── classic cell comments (xl/comments*.xml) ─────────────────────────────────────────────────
// Shape: <comments><authors><author>…</author></authors><commentList><comment ref="A5"
// authorId="0"><text><t>…</t></text></comment></commentList></comments>. Rich-text comments carry
// several <t> — concatenated. Threaded comments (xl/threadedComments) are NOT read.
// `<t>` and `<text>` both start with "<t" — the tag name must be exact (`<t>` / `<t xml:space=…>`).
const COMMENT_T_RE = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g
async function parseCommentsXml(xml: string): Promise<Map<string, { author?: string; text: string }>> {
  const authors: string[] = []
  {
    const re = /<author\b[^>]*>([\s\S]*?)<\/author>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(xml))) authors.push(xmlDecode(m[1]))
  }
  const out = new Map<string, { author?: string; text: string }>()
  const re = /<comment\b([^>]*)>([\s\S]*?)<\/comment>/g
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) {
    const attrs = m[1]
    const ref = /\bref="([^"]*)"/.exec(attrs)?.[1]
    if (!ref) continue
    const authorIdS = /\bauthorId="([^"]*)"/.exec(attrs)?.[1]
    const authorId = authorIdS != null ? parseInt(authorIdS, 10) : Number.NaN
    const author = Number.isFinite(authorId) ? authors[authorId] : undefined
    let text = ''
    COMMENT_T_RE.lastIndex = 0
    let tm: RegExpExecArray | null
    while ((tm = COMMENT_T_RE.exec(m[2]))) text += xmlDecode(tm[1])
    out.set(ref.trim().toUpperCase(), { ...(author ? { author } : {}), text })
  }
  return out
}

function relsPathForPart(part: string): string {
  const slash = part.lastIndexOf('/')
  const dir = slash >= 0 ? part.slice(0, slash) : ''
  const base = slash >= 0 ? part.slice(slash + 1) : part
  return `${dir ? dir + '/' : ''}_rels/${base}.rels`
}

/** Resolve a relationship Target against the part that declares it ('/xl/x' is package-absolute). */
function resolveRelTarget(fromPart: string, target: string): string {
  const t = target.trim()
  if (t.startsWith('/')) return t.slice(1)
  const slash = fromPart.lastIndexOf('/')
  const dir = slash >= 0 ? fromPart.slice(0, slash) : ''
  const segs = (dir ? dir.split('/') : []).concat(t.split('/'))
  const out: string[] = []
  for (const s of segs) {
    if (s === '' || s === '.') continue
    if (s === '..') out.pop()
    else out.push(s)
  }
  return out.join('/')
}

function parseSheetProtection(sheetXml: string): boolean | undefined {
  const tag = /<sheetProtection\b([^>]*)\/?\s*>/.exec(sheetXml)?.[1]
  return tag && /\bsheet\s*=\s*"1"/.test(tag) ? true : undefined
}

type ParsedSheetCells = {
  cells: SheetCell[]
  maxRow: number
  maxCol: number
  colWidths?: Record<number, number>
  rowHeights?: Record<number, number>
  hiddenRows?: number[]
  hiddenCols?: number[]
}

function parseSheetCells(sheetXml: string, sharedStrings: string[], styles?: SheetStyles): ParsedSheetCells {
  const { colWidths, hiddenCols } = parseCols(sheetXml)
  const sharedRefs = new Map<string, string>()
  for (const m of sheetXml.matchAll(/<f\b([^>]*)>([\s\S]*?)<\/f>/g)) {
    const attrs = m[1] ?? ''
    const si = /\bsi\s*=\s*"([^"]+)"/.exec(attrs)?.[1]
    const ref = /\bref\s*=\s*"([^"]+)"/.exec(attrs)?.[1]
    if (/\bt\s*=\s*"shared"/.test(attrs) && si != null && ref) sharedRefs.set(si, ref)
  }
  const rowHeights: Record<number, number> = {}
  const hiddenRows: number[] = []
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
    // row heights: ht in points; clamp 0 < h <= 409; cap rows at SHEET_MAX_ROWS
    if (rowNumber >= 0 && rowNumber < SHEET_MAX_ROWS) {
      const htS = /ht="([^"]*)"/.exec(rowAttrs)?.[1]
      if (htS != null) {
        const hRaw = parseFloat(htS)
        const h = clampHeight(hRaw)
        if (h != null) rowHeights[rowNumber] = h
      }
      if (isHiddenAttr(rowAttrs)) hiddenRows.push(rowNumber)
    }

    // parse cells inside row
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g
    let colSeq = 0
    let cMatch: RegExpExecArray | null
    while ((cMatch = cellRe.exec(rowInner))) {
      const cAttrs = cMatch[1] ?? ''
      const cInner = cMatch[2] ?? ''
      const refAttr = /\br="([^"]*)"/.exec(cAttrs)?.[1]
      const tAttr = /\bt="([^"]*)"/.exec(cAttrs)?.[1]
      // style: `s` is the cellXfs index; resolves to undefined when absent, non-numeric, or out of range.
      const sRaw = /\ss="([^"]*)"/.exec(cAttrs)?.[1]
      const sIndex = sRaw != null ? parseInt(sRaw.trim(), 10) : Number.NaN
      const style = resolveCellStyle(styles, sIndex)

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

      // formula: canonical in-memory form is '=…' — normalize bare or '='-prefixed <f> to exactly one leading '='.
      // Order-agnostic: <f> may appear before or after <v>. Entity-decode via xmlDecode.
      // Captured independently of <v> so <c><f>..</f></c> with no cached value still emits a cell.
      let formula: string | undefined
      let formulaType: 'array' | 'shared' | undefined
      let formulaRef: string | undefined
      // self-closing <f/> has no body; paired <f> may be empty (shared). Scan paired first, then self-closing.
      // Use explicit parse to avoid matching an outer <f/> when a paired one exists.
      let fAttrs = ''
      let fBody: string | null = null
      {
        const paired = /<f\b([^>]*)>([\s\S]*?)<\/f>/.exec(cInner)
        const selfClose = /<f\b([^>]*)\/>/.exec(cInner)
        if (paired) {
          fAttrs = paired[1] ?? ''
          fBody = paired[2] ?? ''
        } else if (selfClose) {
          fAttrs = selfClose[1] ?? ''
          fBody = null
        }
        // If paired body is whitespace-only, treat as empty
        const type = /\bt\s*=\s*"(array|shared)"/.exec(fAttrs)?.[1]
        if (type === 'array' || type === 'shared') formulaType = type
        const explicitRef = /\bref\s*=\s*"([^"]+)"/.exec(fAttrs)?.[1]
        const sharedSi = /\bsi\s*=\s*"([^"]+)"/.exec(fAttrs)?.[1]
        formulaRef = explicitRef ?? (type === 'shared' && sharedSi != null ? sharedRefs.get(sharedSi) : undefined)
        if (fBody != null && fBody.trim() === '' && paired) {
          // empty body — could be shared definition; keep as '' to signal empty
          fBody = ''
        }
      }
      if (fBody !== null) {
        // ponytail: shared-formula (t="shared") bodies not expanded — cell keeps its cached value; upgrade when shared formulas must be edited in place
        const isShared = /\bt\s*=\s*"shared"/.test(fAttrs)
        const bodyTrimmed = fBody.trim()
        if (!(isShared && bodyTrimmed === '')) {
          // plain formula (or shared master with body)
          let decoded = xmlDecode(fBody)
          decoded = decoded.trim()
          if (decoded.startsWith('=')) decoded = decoded.slice(1)
          decoded = decoded.trim()
          if (decoded) formula = '=' + decoded
        }
      }

      let value: CellValue | null = null
      if (tAttr === 's') {
        if (vText == null) {
          if (formula == null) continue
        } else {
          const idx = parseInt(vText.trim(), 10)
          const s = sharedStrings[idx] ?? ''
          value = { t: 's', v: s }
        }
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
          else if (formula == null) continue
        }
      } else if (tAttr === 'str') {
        // formula cached string — take <v>
        const raw = vText != null ? xmlDecode(vText) : ''
        if (raw === '' && vText == null) {
          if (formula == null) continue
        } else {
          // if it looks numeric treat as s? spec says str is string
          value = { t: 's', v: raw }
        }
      } else if (tAttr === 'b') {
        const raw = (vText ?? '').trim()
        value = { t: 'b', v: raw === '1' }
      } else if (tAttr === 'e') {
        // Excel writes the error text in <v> ("#REF!", "#DIV/0!", "#N/A"…). Keep it — dropping it made
        // every error identical on the way back out.
        const raw = vText != null ? xmlDecode(vText).trim() : ''
        value = raw ? { t: 'e', v: raw } : { t: 'e' }
      } else {
        // t absent or t="n" — numeric
        if (vText == null) {
          if (formula == null) continue
        } else {
          const raw = vText.trim()
          if (raw === '') {
            if (formula == null) continue
          } else {
            const num = Number(raw)
            if (Number.isNaN(num)) {
              // treat as string fallback
              value = { t: 's', v: xmlDecode(raw) }
            } else {
              value = { t: 'n', v: num }
            }
          }
        }
      }

      if (!value) {
        if (formula != null || formulaType === 'shared') {
          // ponytail: formula cell with no cached value gets an empty-string placeholder; consumers that need a real value must evaluate the formula — upgrade when a headless evaluator exists on the main side.
          value = { t: 's', v: '' }
        } else {
          continue
        }
      }
      // skip empty string cells? keep them if explicitly present but empty? sparse: skip empty s
      // But tasks says sparse: only cells with values — empty string is still a value? keep it; don't over-filter
      const ref = refAttr ?? `${colLetter(col)}${row + 1}`
      const cell: SheetCell = { ref, row, col, value, ...(formula != null ? { formula } : {}), ...(formulaType ? { formulaType } : {}), ...(formulaRef ? { formulaRef } : {}) }
      if (style) cell.style = style
      if (formula != null && isDangerousFormula(formula)) {
        cell.dangerous = true
        console.warn(`[sheet] formula injection defused on export: ${ref} ${formula.slice(0, 80)}`)
      }
      cells.push(cell)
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

  const out: ParsedSheetCells = hasAny ? { cells, maxRow, maxCol } : { cells: [], maxRow: 0, maxCol: 0 }
  if (colWidths) out.colWidths = colWidths
  if (Object.keys(rowHeights).length) out.rowHeights = rowHeights
  if (hiddenCols) out.hiddenCols = hiddenCols
  if (hiddenRows.length) out.hiddenRows = hiddenRows.sort((a, b) => a - b)
  return out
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

    // styles: xl/styles.xml is workbook-wide; absent/empty part degrades to "no styles" (every cell unstyled).
    let styles: SheetStyles | undefined
    const stylesFile = zip.file('xl/styles.xml')
    if (stylesFile) {
      try {
        const stylesXml = await stylesFile.async('string')
        signal?.throwIfAborted?.()
        styles = await parseStylesXml(stylesXml, signal)
      } catch (e) {
        if ((e as DOMException)?.name === 'AbortError') throw e
        styles = undefined
      }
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
        tabs.push({ name: info.name, cells: [], maxRow: 0, maxCol: 0, ...(info.hidden ? { hidden: true } : {}), ...(info.hiddenState ? { hiddenState: info.hiddenState } : {}) })
        continue
      }
      const { cells, maxRow, maxCol, colWidths, rowHeights, hiddenRows, hiddenCols } = parseSheetCells(sheetXml, sharedStrings, styles)
      const protectedSheet = parseSheetProtection(sheetXml)
      // classic comments: the sheet's own rels point at the comments part (targets may be
      // package-absolute '/xl/…' or relative '../comments1.xml'); the conventional filename is the
      // fallback for workbooks that omit the relationship (some producers do).
      let comments: Map<string, { author?: string; text: string }> | null = null
      {
        let commentsPart: string | null = null
        const relsFile = zip.file(relsPathForPart(sheetPath))
        if (relsFile) {
          const relsXml = await relsFile.async('string')
          const re = /<Relationship\b[^>]*\/>/g
          let rm: RegExpExecArray | null
          while ((rm = re.exec(relsXml))) {
            const tag = rm[0]
            if (!/\/comments"/.test(tag)) continue
            const target = /Target="([^"]*)"/.exec(tag)?.[1]
            if (target) commentsPart = resolveRelTarget(sheetPath, target)
            if (commentsPart) break
          }
        }
        if (!commentsPart) {
          const guess = `xl/comments${i + 1}.xml`
          if (zip.file(guess)) commentsPart = guess
        }
        const cf = commentsPart ? zip.file(commentsPart) : null
        if (cf) comments = await parseCommentsXml(await cf.async('string'))
      }
      const merges = await parseMergeCells(sheetXml)
      const frozen = await parseFrozenPanes(sheetXml)
      // cap already applied per-cell; maxRow/Col already within caps except need clamp
      const tab: SheetTab = { name: info.name, cells, maxRow: Math.min(maxRow, SHEET_MAX_ROWS - 1), maxCol: Math.min(maxCol, SHEET_MAX_COLS - 1) }
      // Cast mirrors the merges pattern: worktree node_modules symlinks to the primary checkout,
      // whose built-shared SheetTab predates the `hidden` field; intent is enforced by selfchecks.
      if (info.hidden) (tab as SheetTab & { hidden?: boolean }).hidden = true
      if (protectedSheet) (tab as SheetTab & { protected?: boolean }).protected = true
      if (info.hiddenState) (tab as SheetTab & { hiddenState?: 'hidden' | 'veryHidden' }).hiddenState = info.hiddenState
      if (colWidths) tab.colWidths = colWidths
      if (rowHeights) tab.rowHeights = rowHeights
      if (merges) (tab as SheetTab & { merges?: SheetMerge[] }).merges = merges
      // ponytail: a comment on an EMPTY cell is dropped (the sheet part has no <c> for it, and
      // inventing a cell would move this tab's maxRow/maxCol); upgrade when notes on blank cells
      // matter more than the used-range shape.
      if (comments && comments.size > 0) {
        for (const c of cells) {
          const note = comments.get(c.ref.toUpperCase())
          if (note) c.comment = note
        }
      }
      if (hiddenRows) (tab as SheetTab & { hiddenRows?: number[] }).hiddenRows = hiddenRows
      if (hiddenCols) (tab as SheetTab & { hiddenCols?: number[] }).hiddenCols = hiddenCols
      if (frozen) {
        tab.frozenCols = frozen.frozenCols
        tab.frozenRows = frozen.frozenRows
      }
      tabs.push(tab)
    }

    if (tabs.length === 0) return null
    const model: SheetModel = { version: 1, sheets: tabs }
    if (styles) model.styles = styles
    return model
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') throw e
    // also handle signal aborted
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  }
}
