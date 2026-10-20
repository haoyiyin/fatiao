import type { CellValue, SheetCellStyle, SheetMerge, SheetModel } from './officeModel'
import { createStylesWriter } from './sheetStyles'
import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from './officeHtmlSanitize'
import { OFFICE_THEME_XML } from './ooxmlTheme'

// ponytail: inlineStr + formulas with their cached <v> (plus fullCalcOnLoad), minimal OOXML. String-XML writer emits its own bytes (not scraping).
// styles (fonts/fills/borders/numFmts/cellXfs + per-cell s=) are now written — see sheetStyles.ts for its ceilings. Upgrade to sharedStrings when needed.
// ponytail: cols/rowHeights/mergedCells/frozen panes/sheet visibility (state="hidden"|"veryHidden")/hidden rows+cols/classic comments emitted; defaultColWidth/BestFit still ignored — upgrade when needed. Comments are written WITHOUT the legacy VML drawing part (Excel shows the note text from comments.xml; the on-sheet red-triangle shape needs VML) — upgrade when the marker shape matters.
const COL_WIDTH_MAX = 255
// Fixed W3CDTF stamp: the writers are pure (no clock, no model date) — mirrors the pptx writer's
// DECK_TIMESTAMP. Upgrade when a real created/modified date is plumbed through SheetModel.
const XLSX_TIMESTAMP = '2000-01-01T00:00:00Z'
const ROW_HEIGHT_MAX = 409
function clampWidth(v: number): number | null { if (!Number.isFinite(v) || v <= 0) return null; if (v > COL_WIDTH_MAX) return COL_WIDTH_MAX; return v }
function clampHeight(v: number): number | null { if (!Number.isFinite(v) || v <= 0) return null; if (v > ROW_HEIGHT_MAX) return ROW_HEIGHT_MAX; return v }
function paneCount(v: number | undefined, max: number): number | null { if (v == null || !Number.isInteger(v) || v <= 0) return null; return Math.min(v, max - 1) }

function xmlEscape(s: string): string {
  s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function sanitizeSheetName(name: string): string {
  let n = name.replace(/[\[\]:*?\/\\]/g, '_').trim()
  if (n.length === 0) n = 'Sheet1'
  if (n.length > 31) n = n.slice(0, 31)
  // Excel disallows leading/trailing apostrophe issues, but underscore is safe
  return n
}

function colLetter(idx: number): string {
  let n = idx
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function mergeRef(m: SheetMerge): string {
  return `${colLetter(m.c1)}${m.r1 + 1}:${colLetter(m.c2)}${m.r2 + 1}`
}

function sanitizeMerges(raw: SheetMerge[] | undefined): SheetMerge[] {
  if (!raw || raw.length === 0) return []
  const out: SheetMerge[] = []
  const seen = new Set<string>()
  for (const mm of raw) {
    const r1Raw = (mm as SheetMerge).r1
    const c1Raw = (mm as SheetMerge).c1
    const r2Raw = (mm as SheetMerge).r2
    const c2Raw = (mm as SheetMerge).c2
    if (!Number.isInteger(r1Raw) || !Number.isInteger(c1Raw) || !Number.isInteger(r2Raw) || !Number.isInteger(c2Raw)) continue
    if (r1Raw < 0 || c1Raw < 0 || r2Raw < 0 || c2Raw < 0) continue
    let r1 = Math.min(r1Raw, r2Raw)
    let r2 = Math.max(r1Raw, r2Raw)
    let c1 = Math.min(c1Raw, c2Raw)
    let c2 = Math.max(c1Raw, c2Raw)
    if (r1 === r2 && c1 === c2) continue
    if (r1 >= SHEET_MAX_ROWS || c1 >= SHEET_MAX_COLS) continue
    if (r2 >= SHEET_MAX_ROWS) r2 = SHEET_MAX_ROWS - 1
    if (c2 >= SHEET_MAX_COLS) c2 = SHEET_MAX_COLS - 1
    if (r1 === r2 && c1 === c2) continue
    let overlap = false
    for (const ex of out) {
      if (!(r2 < ex.r1 || r1 > ex.r2 || c2 < ex.c1 || c1 > ex.c2)) { overlap = true; break }
    }
    if (overlap) continue
    const key = `${r1},${c1},${r2},${c2}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ r1, c1, r2, c2 })
  }
  return out
}

function parseRefA1(ref: string): { row: number; col: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim())
  if (!m) return null
  let n = 0
  const letters = m[1].toUpperCase()
  for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64)
  const col = n - 1
  const row = parseInt(m[2], 10) - 1
  if (row < 0 || col < 0 || !Number.isFinite(row) || !Number.isFinite(col)) return null
  return { row, col }
}

function cellXml(ref: string, value: CellValue, formula?: string, sIdx?: number | null, formulaType?: 'array' | 'shared', formulaRef?: string, sharedSi?: number): string {
  // `s` is the cellXfs index; omitted entirely when the cell carries no applied piece.
  const sAttr = sIdx != null ? ` s="${sIdx}"` : ''
  if (formula !== undefined && formula !== '') {
    // canonical is '=…'; OOXML <f> must not carry leading '='
    const bare = formula.startsWith('=') ? formula.slice(1) : formula
    if (bare !== '') {
      // Cached value beside the formula. Without it an imported workbook's every formula cell came
      // back EMPTY: the <f> survived but nothing rendered in viewers that do not recalculate
      // (previewers, headless LibreOffice) and the value was gone from our model after a round-trip.
      // fullCalcOnLoad stays on, so Excel still recomputes on open — <v> is only the pre-calc display.
      const v = cachedValueXml(value)
      const fAttrs = formulaType === 'array'
        ? ` t="array"${formulaRef ? ` ref="${xmlEscape(formulaRef)}"` : ''}`
        : formulaType === 'shared'
          ? ` t="shared" si="${sharedSi ?? 0}"${formulaRef ? ` ref="${xmlEscape(formulaRef)}"` : ''}`
          : ''
      return `<c r="${xmlEscape(ref)}"${sAttr}${v.t}><f${fAttrs}>${xmlEscape(bare)}</f>${v.inner}</c>`
    }
    // formula was bare '=' (or '==' collapsing to '=') -> never emit empty <f>
  }
  if (formulaType === 'shared') {
    const v = cachedValueXml(value)
    return `<c r="${xmlEscape(ref)}"${sAttr}${v.t}><f t="shared" si="${sharedSi ?? 0}"/>${v.inner}</c>`
  }
  if (value.t === 's') {
    const t = xmlEscape(value.v)
    // xml:space preserve keeps leading/trailing spaces
    return `<c r="${xmlEscape(ref)}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${t}</t></is></c>`
  }
  if (value.t === 'n') {
    return `<c r="${xmlEscape(ref)}"${sAttr}><v>${String(value.v)}</v></c>`
  }
  if (value.t === 'b') {
    return `<c r="${xmlEscape(ref)}"${sAttr} t="b"><v>${value.v ? '1' : '0'}</v></c>`
  }
  // t==='e' — Excel writes the error text in <v>; emit it when the model kept it. Non-self-closing
  // either way so parseSheet's <c>...</c> regex matches.
  const errText = typeof value.v === 'string' && value.v !== '' ? `<v>${xmlEscape(value.v)}</v>` : ''
  return `<c r="${xmlEscape(ref)}"${sAttr} t="e">${errText}</c>`
}

/** The cached-result half of a formula cell: `t` attribute + `<v>` body for the value's type. */
function cachedValueXml(value: CellValue): { t: string; inner: string } {
  if (value.t === 'n') return { t: '', inner: `<v>${Number.isFinite(value.v) ? String(value.v) : '0'}</v>` }
  if (value.t === 'b') return { t: ' t="b"', inner: `<v>${value.v ? '1' : '0'}</v>` }
  if (value.t === 'e') return { t: ' t="e"', inner: typeof value.v === 'string' && value.v !== '' ? `<v>${xmlEscape(value.v)}</v>` : '' }
  // t="str" = the formula's STRING result. inlineStr is only for cells without a formula.
  return { t: ' t="str"', inner: `<v>${xmlEscape(value.v)}</v>` }
}

/** Text of a cell whose formula was defused (injected as inert text instead of a live formula). */
function defusedText(value: CellValue, formula?: string): string {
  if (value.t === 's') return value.v !== '' ? value.v : (formula ?? '')
  if (value.t === 'n') return String(value.v)
  if (value.t === 'b') return value.v ? 'TRUE' : 'FALSE'
  if (value.t === 'e') return value.v ?? ''
  return formula ?? ''
}


// ── filled-cell text contrast (export side) ─────────────────────────────────────────────
// A cell that carries a fill but no explicit font colour exports with the viewer's default text
// colour (black), which is unreadable on a dark fill (black-on-dark) — and light fills show
// white-on-white in dark-themed previews. The renderer already fixes the *display* case via
// `readableTextColor` in apps/desktop/src/renderer/src/output/editors/sheetStyleEdits.ts; the
// export path mirrors that rule so the written xlsx reads the same in Excel / other viewers.
// Rule (identical to sheetStyleEdits.readableTextColor): WCAG relative luminance of the fill's
// fgColor; lum > 0.5 → light fill → dark text (#111827), else → light text (#F9FAFB).
// Only solid fgColor is ever stored on SheetFill (theme/indexed fills are resolved to hex — or
// dropped — at ingest; gradients carry no fgColor), so a non-hex fgColor means "no resolvable
// fill colour" and is left untouched. An explicit font colour always wins (author intent).
// numFmt has no interaction: number formats never set a text colour.
const CELL_TEXT_ON_LIGHT_FILL = '#111827'
const CELL_TEXT_ON_DARK_FILL = '#F9FAFB'

function readableTextColorForFill(fill: string | null | undefined): string | undefined {
  const m = /^#?([0-9A-Fa-f]{6})$/.exec(String(fill ?? '').trim())
  if (!m) return undefined
  const n = parseInt(m[1], 16)
  const channel = (v: number): number => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  const lum =
    0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
  return lum > 0.5 ? CELL_TEXT_ON_LIGHT_FILL : CELL_TEXT_ON_DARK_FILL
}

// Return the style a cell is exported with: if it has a resolvable fill colour and no explicit
// font colour, clone the style with a contrast font colour. The clone is deliberate — `style.font`
// may be a shared instance (several cells resolve to the same styles.fonts[i]), and mutating it
// would leak the contrast colour onto every other cell using that font.
function withFillContrast(style: SheetCellStyle | undefined): SheetCellStyle | undefined {
  if (!style) return style
  if (style.font?.color) return style
  const fg = style.fill?.fgColor
  if (!fg) return style
  const contrast = readableTextColorForFill(fg)
  if (!contrast) return style
  return { ...style, font: { ...(style.font ?? {}), color: contrast } }
}

export async function sheetToXlsx(model: SheetModel): Promise<Buffer> {
  const { default: JSZip } = await import('jszip')
  const zip = new JSZip()
  // jszip 3.x rejects constructor args and synthesizes a `dir/` entry for every nested path, so pass createFolders:false per part: conventional OPC writers (openpyxl/Excel) emit no directory entries and some third-party readers are known to be picky about them.
  const noFolders = { createFolders: false }

  // Normalize sheets: empty model -> one empty sheet so zip is openable
  const rawSheets = model.sheets.length === 0 ? [{ name: 'Sheet1', cells: [], maxRow: 0, maxCol: 0 } as SheetModel['sheets'][number]] : model.sheets
  const sheets = rawSheets.map((s, i) => ({
    name: sanitizeSheetName(s.name || `Sheet${i + 1}`),
    cells: s.cells,
    colWidths: (s as { colWidths?: Record<number, number> }).colWidths,
    rowHeights: (s as { rowHeights?: Record<number, number> }).rowHeights,
    merges: (s as { merges?: SheetMerge[] }).merges,
    frozenCols: (s as { frozenCols?: number }).frozenCols,
    frozenRows: (s as { frozenRows?: number }).frozenRows,
    hidden: (s as { hidden?: boolean }).hidden === true,
    hiddenState: (s as { hiddenState?: 'hidden' | 'veryHidden' }).hiddenState,
    protected: (s as { protected?: boolean }).protected === true,
    hiddenRows: (s as { hiddenRows?: number[] }).hiddenRows ?? [],
    hiddenCols: (s as { hiddenCols?: number[] }).hiddenCols ?? [],
  }))

  // Classic comments (xl/comments*.xml) + the per-sheet rels part that points at it.
  type CommentEntry = { ref: string; author?: string; text: string }
  const sheetComments: CommentEntry[][] = sheets.map((sh) => {
    const out: CommentEntry[] = []
    for (const c of sh.cells) {
      const note = (c as { comment?: { author?: string; text: string } }).comment
      if (!note || typeof note.text !== 'string') continue
      out.push({ ref: c.ref, ...(note.author ? { author: note.author } : {}), text: note.text })
    }
    return out
  })
  const commentOverrides = sheetComments
    .map((list, i) =>
      list.length > 0
        ? `<Override PartName="/xl/comments${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/>`
        : '',
    )
    .join('')

  const ctOverrides = sheets
    .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('')

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${ctOverrides}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>${commentOverrides}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
    noFolders,
  )
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    noFolders,
  )

  const workbookSheets = sheets.map((s, i) => {
    // hiddenState 是准确级别（veryHidden 写回）；老模型只有 hidden → 仍写 hidden。
    const stateAttr = s.hiddenState === 'veryHidden' ? ' state="veryHidden"' : s.hiddenState === 'hidden' || s.hidden ? ' state="hidden"' : ''
    return `<sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}"${stateAttr} r:id="rId${i + 1}"/>`
  }).join('')
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheets}</sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`,
    noFolders,
  )

  const rels = sheets
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('')
  // styles rel uses id after all worksheet ids so it can never collide
  const stylesRel = `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
  // theme rel id follows styles so it can never collide with a worksheet id either
  const themeRel = `<Relationship Id="rId${sheets.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>`
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}${stylesRel}${themeRel}</Relationships>`,
    noFolders,
  )

  // Parts every conventional xlsx carries besides the sheets. We shipped without them at first; a
  // package-level diff against files third-party viewers accept showed this was the only structural
  // difference left, and the pptx/docx writers already emit them, so the shape is proven.
  // Order note: CT_Properties is an ordered sequence in the schema, but Microsoft's own app.xml does
  // not follow it either (measured on the MS template: TotalTime→Words→Application→PresentationFormat…),
  // so the minimal Application-only shape openpyxl writes and every viewer opens is what we emit.
  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:creator>Fatiao</dc:creator><cp:lastModifiedBy>Fatiao</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${XLSX_TIMESTAMP}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${XLSX_TIMESTAMP}</dcterms:modified></cp:coreProperties>`,
    noFolders,
  )
  zip.file(
    'docProps/app.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Fatiao</Application></Properties>`,
    noFolders,
  )
  zip.file('xl/theme/theme1.xml', OFFICE_THEME_XML, noFolders)
  // Style writer: seeded with the workbook's parsed styles so untouched cells keep their original
  // indices; every styled cell is walked up-front so cellXfs is final before any part is written.
  // ponytail: fonts/fills/borders/numFmts/cellXfs are emitted; cellStyleXfs, cellStyles (named styles),
  // dxfs (conditional formats), tableStyles and protections are not modelled, so they are never written.
  const stylesWriter = createStylesWriter(model.styles)
  // Keyed by sheetIndex:row:col — row/col are per-sheet (0-based), so a row:col-only key would let
  // cells at the same position in different sheets steal each other's style (round9-C: multi-sheet
  // workbooks cross-contaminated styles, e.g. 概览 B9 and 能力矩阵 B9).
  const styleIdxOf = new Map<string, number | null>()
  for (let si = 0; si < sheets.length; si++) {
    const sh = sheets[si]
    for (const c of sh.cells) {
      styleIdxOf.set(`${si}:${c.row}:${c.col}`, stylesWriter.xfFor(withFillContrast((c as { style?: SheetCellStyle }).style)))
    }
  }
  zip.file('xl/styles.xml', stylesWriter.toXml(), noFolders)

  for (let si = 0; si < sheets.length; si++) {
    const sh = sheets[si]
    // Group cells by row (truncate per SHEET_MAX caps); ref is source of truth for coords
    const byRow = new Map<number, string[]>()
    // bounding box of written cells (0-based inclusive) drives <dimension ref>; per-row column
    // range drives each <row spans>. Both derive from the SAME effective coords the cells are
    // grouped under, so dimension/spans can never disagree with what sheetData actually contains.
    let minR = Infinity
    let maxR = -Infinity
    let minC = Infinity
    let maxC = -Infinity
    const rowSpan = new Map<number, { min: number; max: number }>()
    const sharedFormulaSi = new Map<string, number>()
    for (const c of sh.cells) {
      if ((c as { formulaType?: string }).formulaType === 'shared') {
        const formulaRef = (c as { formulaRef?: string }).formulaRef
        const key = `${si}:${formulaRef ?? ''}`
        if (!sharedFormulaSi.has(key)) sharedFormulaSi.set(key, sharedFormulaSi.size)
      }
      // ponytail: parse ref as source of truth for row/col; fallback to c.row/c.col only when ref malformed. Upgrade when ref validation is strict at ingestion.
      const parsed = c.ref ? parseRefA1(c.ref) : null
      let effRow: number
      let effCol: number
      let outRef: string
      if (parsed) {
        effRow = parsed.row; effCol = parsed.col
        outRef = c.ref as string
      } else {
        // ponytail: malformed or missing ref falls back to stored row/col; writer emits derived ref so XML stays well-formed. Upgrade when writer should reject malformed refs.
        effRow = c.row; effCol = c.col
        outRef = `${colLetter(effCol)}${effRow + 1}`
      }
      if (effRow >= SHEET_MAX_ROWS || effCol >= SHEET_MAX_COLS) continue
      if (c.value.t === 'e') {
        // Error cells: still emit t=e (no value), but skip? emit to preserve but parseSheet maps to t=e
        // We emit them; parseSheet will roundtrip.
      }
      const xml = (() => {
        const sIdx = styleIdxOf.get(`${si}:${effRow}:${effCol}`) ?? null
        // Spreadsheet injection: a formula that would make the viewer launch a program / phone home
        // is written as INERT TEXT (apostrophe-prefixed, inlineStr) so the string survives as data
        // but can never execute. It never comes back as a formula, so it is never re-armed.
        if ((c as { dangerous?: boolean }).dangerous === true) {
          return cellXml(outRef, { t: 's', v: `'${defusedText(c.value, c.formula)}` }, undefined, sIdx)
        }
        const formulaType = (c as { formulaType?: 'array' | 'shared' }).formulaType
        const formulaRef = (c as { formulaRef?: string }).formulaRef
        const sharedSi = formulaType === 'shared' ? sharedFormulaSi.get(`${si}:${formulaRef ?? ''}`) : undefined
        return cellXml(outRef, c.value, c.formula, sIdx, formulaType, formulaRef, sharedSi)
      })()
      const arr = byRow.get(effRow)
      if (arr) arr.push(xml)
      else byRow.set(effRow, [xml])
      if (effRow < minR) minR = effRow
      if (effRow > maxR) maxR = effRow
      if (effCol < minC) minC = effCol
      if (effCol > maxC) maxC = effCol
      const sp = rowSpan.get(effRow)
      if (sp) {
        if (effCol < sp.min) sp.min = effCol
        if (effCol > sp.max) sp.max = effCol
      } else {
        rowSpan.set(effRow, { min: effCol, max: effCol })
      }
    }
    // Conventional worksheet prologue (openpyxl/Excel both emit it; Apple Numbers' used-range
    // detection reads <dimension> and, without it, showed only the header rows — round4 X1/X4 fix).
    // Element order follows CT_Worksheet: sheetPr, dimension, sheetViews, sheetFormatPr, cols, sheetData.
    const dimensionRef = minR === Infinity ? 'A1:A1' : `${colLetter(minC)}${minR + 1}:${colLetter(maxC)}${maxR + 1}`
    // Frozen panes: split counts are 0-based (frozenCols columns / frozenRows rows) and either axis
    // may be absent (=0). openpyxl/Excel shape for a rows-only freeze: <pane ySplit="1" ... state="frozen"/>
    // with no xSplit. Without this pane the re-export silently unfreezes (F6).
    const freezeCols = paneCount(sh.frozenCols, SHEET_MAX_COLS)
    const freezeRows = paneCount(sh.frozenRows, SHEET_MAX_ROWS)
    let viewInner = '<selection activeCell="A1" sqref="A1"/>'
    if (freezeCols != null || freezeRows != null) {
      const xc = freezeCols ?? 0
      const yc = freezeRows ?? 0
      const topLeft = `${colLetter(xc)}${yc + 1}`
      const activePane = xc > 0 && yc > 0 ? 'bottomRight' : yc > 0 ? 'bottomLeft' : 'topRight'
      viewInner =
        `<pane${xc > 0 ? ` xSplit="${xc}"` : ''}${yc > 0 ? ` ySplit="${yc}"` : ''} topLeftCell="${topLeft}" activePane="${activePane}" state="frozen"/>` +
        `<selection pane="${activePane}" activeCell="${topLeft}" sqref="${topLeft}"/>`
    }
    const headerXml =
      '<sheetPr><outlinePr summaryBelow="1" summaryRight="1"/><pageSetUpPr/></sheetPr>' +
      `<dimension ref="${dimensionRef}"/>` +
      `<sheetViews><sheetView workbookViewId="0">${viewInner}</sheetView></sheetViews>` +
      '<sheetFormatPr baseColWidth="8" defaultRowHeight="15"/>'
    // cols: sorted by index, clamped, capped at SHEET_MAX_COLS. Widths and hidden flags share the
    // <col> entry (Excel writes one <col> per range carrying both).
    let colsXml = ''
    {
      const entries = new Map<number, { w?: number; hidden: boolean }>()
      if (sh.colWidths) {
        for (const [k, v] of Object.entries(sh.colWidths)) {
          const idx = parseInt(k, 10)
          if (!Number.isInteger(idx) || idx < 0 || idx >= SHEET_MAX_COLS) continue
          const w = clampWidth(v as number)
          if (w == null) continue
          entries.set(idx, { w, hidden: false })
        }
      }
      for (const idx of sh.hiddenCols) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= SHEET_MAX_COLS) continue
        const prev = entries.get(idx)
        entries.set(idx, { ...(prev?.w != null ? { w: prev.w } : {}), hidden: true })
      }
      const sorted = [...entries.entries()].sort((a, b) => a[0] - b[0])
      if (sorted.length) {
        const cols = sorted.map(([idx, e]) => {
          const n = idx + 1
          const wAttr = e.w != null ? ` width="${e.w}" customWidth="1"` : ''
          const hiddenAttr = e.hidden ? ' hidden="1"' : ''
          return `<col min="${n}" max="${n}"${wAttr}${hiddenAttr}/>`
        }).join('')
        colsXml = `<cols>${cols}</cols>`
      }
    }
    // rows: inject ht/customHeight and hidden="1" where present (clamped, capped)
    const rowHeights = sh.rowHeights
    // ensure rows that carry a height or a hidden flag but no cells still emit a <row>
    if (rowHeights) {
      for (const k of Object.keys(rowHeights)) {
        const idx = parseInt(k, 10)
        if (!Number.isInteger(idx) || idx < 0 || idx >= SHEET_MAX_ROWS) continue
        if (clampHeight(rowHeights[idx] as number) == null) continue
        if (!byRow.has(idx)) byRow.set(idx, [])
      }
    }
    for (const idx of sh.hiddenRows) {
      if (!Number.isInteger(idx) || idx < 0 || idx >= SHEET_MAX_ROWS) continue
      if (!byRow.has(idx)) byRow.set(idx, [])
    }
    const hiddenRowSet = new Set(sh.hiddenRows)
    const rows = [...byRow.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rowIdx, cells]) => {
        let extra = ''
        if (rowHeights && rowIdx >= 0 && rowIdx < SHEET_MAX_ROWS) {
          const hRaw = rowHeights[rowIdx]
          const h = hRaw != null ? clampHeight(hRaw as number) : null
          if (h != null) extra = ` ht="${h}" customHeight="1"`
        }
        if (hiddenRowSet.has(rowIdx)) extra += ' hidden="1"'
        const sp = rowSpan.get(rowIdx)
        const spansAttr = sp ? ` spans="${sp.min + 1}:${sp.max + 1}"` : ' spans="1:1"'
        return `<row r="${rowIdx + 1}"${spansAttr}${extra}>${cells.join('')}</row>`
      })
      .join('')
    // ponytail: covered (non-anchor) cells keep their values in the model; writer does not invent extra XML for them — Excel displays only the anchor cell's value for the merged rect and covered values reappear on unmerge.
    const merges = sanitizeMerges(sh.merges as SheetMerge[] | undefined)
    let mergeCellsXml = ''
    if (merges.length > 0) {
      const refs = merges.map(m => `<mergeCell ref="${mergeRef(m)}"/>`).join('')
      mergeCellsXml = `<mergeCells count="${merges.length}">${refs}</mergeCells>`
    }
    zip.file(
      `xl/worksheets/sheet${si + 1}.xml`,
      // CT_Worksheet element order: sheetPr/dimension/sheetViews/sheetFormatPr, cols, sheetData,
      // sheetProtection, mergeCells. Excel rejects a worksheet with sheetProtection before sheetData.
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${headerXml}${colsXml}<sheetData>${rows}</sheetData>${sh.protected ? '<sheetProtection sheet="1" objects="1" scenarios="1"/>' : ''}${mergeCellsXml}</worksheet>`, 
      noFolders,
    )

    // classic comments: authors are deduped workbook-wide within this sheet's part, one <comment>
    // per annotated cell. A note may point at a cell the writer never emits (blank cell with a
    // note) — the ref is kept as-is, Excel accepts it.
    const notes = sheetComments[si]
    if (notes.length > 0) {
      const authors: string[] = []
      const commentXml = notes.map((n) => {
        const author = n.author && n.author !== '' ? n.author : 'Fatiao'
        let ai = authors.indexOf(author)
        if (ai < 0) { ai = authors.length; authors.push(author) }
        return `<comment ref="${xmlEscape(n.ref)}" authorId="${ai}"><text><t xml:space="preserve">${xmlEscape(n.text)}</t></text></comment>`
      }).join('')
      zip.file(
        `xl/comments${si + 1}.xml`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors>${authors.map((a) => `<author>${xmlEscape(a)}</author>`).join('')}</authors><commentList>${commentXml}</commentList></comments>`,
        noFolders,
      )
      zip.file(
        `xl/worksheets/_rels/sheet${si + 1}.xml.rels`,
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments${si + 1}.xml"/></Relationships>`,
        noFolders,
      )
    }
  }

  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  return Buffer.from(buf)
}
