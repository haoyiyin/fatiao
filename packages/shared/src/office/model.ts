// fontFamily / fontFamilyEa / fontFamilyCs are DECLARED typefaces as written in the source file
// (w:rFonts w:ascii|w:hAnsi → latin, w:eastAsia → ea, w:cs → cs, including the theme slot they
// reference), NOT "a font that is installed on this machine". A declared family may be missing at
// render time; the fallback table (office/fontFallback.ts) and an injected FontInventory are what
// turn a declaration into an available face. Same contract as DeckRun.latin/ea/cs below.
export type DocRun = { text: string; bold?: boolean; italic?: boolean; underline?: boolean; color?: string /* #RRGGBB uppercase */; highlight?: string /* #RRGGBB uppercase (w:highlight; the value 'none' is never stored) */; vertAlign?: 'sub' | 'sup' /* w:vertAlign subscript/superscript; baseline omitted */; size?: number /* pt */; fontFamily?: string; fontFamilyEa?: string; fontFamilyCs?: string; link?: string /* external URL (w:hyperlink target / markdown [text](url)); text stays in `text` */ }
export type DocBlock =
  | { kind: 'paragraph'; runs: DocRun[] }
  | { kind: 'heading'; level: 1 | 2 | 3; runs: DocRun[] }
  | { kind: 'listItem'; ordered: boolean; level: number; runs: DocRun[] }
  | { kind: 'table'; rows: DocTableCell[][] }

// A table cell is one entry of `rows`; text-only cells are the 99% case, and `blocks` carries
// nested tables (and any other block that a cell holds) so a 3-level table round-trips instead of
// being flattened into the outer cell's text.
export type DocTableCell = { runs: DocRun[]; blocks?: DocBlock[] }

export type DocModel = { version: 1; blocks: DocBlock[]; styles?: DocStyles }

// ── Doc defaults & styles (word/styles.xml + word/theme/theme1.xml) ──────────────────────────────
// Optional/additive: a doc without styles.xml or theme1.xml parses exactly as before (styles absent).
// Colours #RRGGBB uppercase; sizes in pt; spacing/indent kept in raw twips (OOXML w:spacing/w:ind units).
export type DocRunDefaults = {
  fontFamily?: string
  fontFamilyEa?: string // w:eastAsia / w:eastAsiaTheme (declared, not installed)
  fontFamilyCs?: string // w:cs / w:cstheme (declared, not installed)
  size?: number // pt (w:sz half-points ÷ 2)
  bold?: boolean
  italic?: boolean
  underline?: boolean
  color?: string // #RRGGBB uppercase
}
export type DocSpacing = { before?: number; after?: number; line?: number; lineRule?: string } // twips; lineRule 'auto'|'exact'|'atLeast' (kept verbatim)
export type DocIndent = { left?: number; right?: number; firstLine?: number; hanging?: number } // twips
export type DocParaDefaults = { spacing?: DocSpacing; indent?: DocIndent }
export type DocStyle = {
  id: string // w:styleId
  name?: string // w:name/@w:val
  type?: string // e.g. 'paragraph' | 'character' | 'table' | 'numbering'
  default?: boolean // w:default (the paragraph default, conventionally Normal)
  basedOn?: string // w:basedOn/@w:val → parent styleId
  rPr?: DocRunDefaults
  pPr?: DocParaDefaults
}
export type DocTheme = {
  majorFont?: string
  minorFont?: string
  // a:majorFont/a:ea, a:majorFont/a:cs and the minor twins. Declared typefaces, not installed fonts.
  majorFontEa?: string
  majorFontCs?: string
  minorFontEa?: string
  minorFontCs?: string
  colors?: Record<string, string> // a:clrScheme slot (dk1/lt1/dk2/lt2/accent1..6/hlink/folHlink) → #RRGGBB
}
export type DocStyles = {
  docDefaults?: { rPr?: DocRunDefaults; pPr?: DocParaDefaults }
  styles?: DocStyle[]
  theme?: DocTheme
}

export type CellValue =
  | { t: 's'; v: string }
  | { t: 'n'; v: number }
  | { t: 'b'; v: boolean }
  | { t: 'e'; v?: string /* Excel's error text, e.g. '#REF!', '#DIV/0!'. Absent on models imported before it was kept. */ }

// ── Sheet styling (mirrors xl/styles.xml; every field optional so pre-styling models keep working) ──
// Colours are #RRGGBB uppercase (OOXML rgb="AARRGGBB" → alpha dropped). Sizes in pt.
export type SheetFont = { bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; size?: number; name?: string; color?: string }
export type SheetFill = { pattern?: string /* patternType, e.g. 'solid' | 'none' | 'gray125' */; fgColor?: string; bgColor?: string }
export type SheetBorderSide = { style?: string /* e.g. 'thin' | 'medium' | 'thick' | 'dashed' */; color?: string }
export type SheetBorder = { top?: SheetBorderSide; bottom?: SheetBorderSide; left?: SheetBorderSide; right?: SheetBorderSide; diagonal?: SheetBorderSide }
// ponytail: vertical-stacked text (textRotation 255) not distinguished from numeric rotation; upgrade when stacked glyph layout needed.
export type SheetAlignment = {
  horizontal?: 'general' | 'left' | 'center' | 'right' | 'justify' | 'fill' | 'centerContinuous' | 'distributed'
  vertical?: 'top' | 'middle' | 'center' | 'bottom' | 'justify' | 'distributed'
  wrapText?: boolean
  textRotation?: number
  indent?: number
}
// A cellXfs entry: raw references + the applyX flags that gate them.
export type SheetXf = {
  numFmtId?: number
  fontId?: number
  fillId?: number
  borderId?: number
  applyNumberFormat?: boolean
  applyFont?: boolean
  applyFill?: boolean
  applyBorder?: boolean
  applyAlignment?: boolean
  alignment?: SheetAlignment
}
// Attached to a cell when its `s=` index resolves through cellXfs.
// The raw index tuple (xf/numFmtId/fontId/fillId/borderId) is kept verbatim so the write slice can
// round-trip the same indices back into styles.xml; the resolved sub-objects are the render view.
// Contract: present = the raw `cellXfs` slot this cell came from, reusable only while the style is
// untouched; absent = the style was edited and the writer must allocate a fresh/deduped slot.
export type SheetCellStyle = {
  xf?: number
  numFmtId?: number
  fontId?: number
  fillId?: number
  borderId?: number
  numFmt?: string /* resolved formatCode (built-in or numFmts entry) */
  font?: SheetFont
  fill?: SheetFill
  border?: SheetBorder
  alignment?: SheetAlignment
}
export type SheetStyles = {
  numFmts?: Record<number, string> /* numFmtId → formatCode (explicit entries only, not built-ins) */
  fonts?: SheetFont[]
  fills?: SheetFill[]
  borders?: SheetBorder[]
  cellXfs?: SheetXf[]
}

// A classic (xl/comments*.xml) cell note. `author` is the workbook's <author> for that comment.
type SheetCellComment = { author?: string; text: string }
// dangerous: the imported formula matched the spreadsheet-injection deny list (DDE `cmd|`, HYPERLINK,
// WEBSERVICE, IMPORTDATA…). The writer emits such a cell as inert TEXT instead of a formula.
export type SheetCell = { ref: string; row: number; col: number; value: CellValue; formula?: string; style?: SheetCellStyle; comment?: SheetCellComment; dangerous?: true; formulaType?: 'array' | 'shared'; formulaRef?: string /* array ref / shared master ref, verbatim from <f ref> */ }
// ponytail: merges is display-only (no authoring/unmerge), outer border beyond the merged area not specially rendered — Excel draws a border around the whole merged rect.
// Representation: numeric rects {r1,c1,r2,c2} (0-based inclusive) — consistent with SheetCell row/col and colWidths/rowHeights numeric indices; avoids reparsing A1 strings on every render.
export type SheetMerge = { r1: number; c1: number; r2: number; c2: number }
// colWidths: 0-based col index → width in character units (xlsx <col width> unit); rowHeights: 0-based row index → height in points (xlsx <row ht> unit).
// Sparse records so a 2000-row sheet does not allocate a 2000-entry array.
// frozenCols/frozenRows: 0-based counts from the worksheet's frozen <pane> (state="frozen"/"frozenSplit"); absent when no frozen pane, state="split", or malformed attrs. topLeftCell is not exposed (derivable from the counts).
// hiddenRows/hiddenCols: 0-based indices of <row hidden="1"> / <col hidden="1"> (Excel's Hide Rows/Columns). Sorted ascending; absent when nothing is hidden. The PDF/preview renderer skips them (Excel's print behaviour); the xlsx writer writes the hidden attribute back.
// hiddenState: the exact xl/workbook.xml <sheet state> for the two hidden levels ('hidden' = user-hidden tab, 'veryHidden' = VBA/state-hidden). `hidden` above stays true for both for backward compatibility; absent hiddenState ⇒ visible.
export type SheetTab = { name: string; cells: SheetCell[]; maxRow: number; maxCol: number; colWidths?: Record<number, number>; rowHeights?: Record<number, number>; merges?: SheetMerge[]; frozenCols?: number; frozenRows?: number; hidden?: boolean /* workbook-level visibility (xl/workbook.xml <sheet state>); absent = visible */; hiddenState?: 'hidden' | 'veryHidden'; hiddenRows?: number[]; hiddenCols?: number[]; protected?: boolean /* xl/worksheets/sheetN.xml <sheetProtection sheet="1"> */ }
// styles is workbook-wide (it comes from the single xl/styles.xml part).
export type SheetModel = { version: 1; sheets: SheetTab[]; styles?: SheetStyles }

// latin/ea/cs are DECLARED typefaces (a:latin / a:ea / a:cs) as written in the source file. The import
// path resolves theme slot refs (`+mj-lt`/`+mn-ea` …) to real family names, but these stay declarations
// — not "the font actually used to render" (the family may be missing on the machine).
export type DeckRun = { text: string; bold?: boolean; italic?: boolean; underline?: boolean; color?: string; colorScheme?: string; size?: number; latin?: string; ea?: string; cs?: string; spc?: number; fill?: DeckFill }
export type DeckPara = { runs: DeckRun[]; level?: number; bullet?: boolean; align?: 'l' | 'ctr' | 'r' }
export type DeckBlockKind = 'text' | 'image' | 'table' | 'chart'
// ponytail: DeckTable cells are string|null only (no rich runs); upgrade when cell formatting needed.
export type DeckTable = { rows: number; cols: number; cells: (string | null)[][] }
// fill/line/geom/transform — additive, optional; colours #RRGGBB uppercase; width in pt; rot in degrees
// ponytail: effects detected via hasEffects/unsupportedEffects (shadow/softEdge/glow/reflection/3D) — not rendered; font availability (declared typeface vs installed on the machine) and complex alpha/lumMod are not resolved; upgrade when fidelity needs them.
export type DeckFill = { kind: 'solid' | 'gradient' | 'picture' | 'none'; color?: string; scheme?: string /* #RRGGBB */; color2?: string /* #RRGGBB second stop for gradient */; angle?: number /* degrees for gradient linear */; mediaRef?: string; alpha?: number /* 0..1 */; alpha2?: number /* 0..1 second gradient stop */ }
export type DeckLine = { color?: string; scheme?: string /* #RRGGBB */; width?: number /* pt */; dash?: string /* prstDash val */; none?: boolean; alpha?: number /* 0..1 */ }
export type DeckEffectKind = 'shadow' | 'softEdge' | 'glow' | 'reflection' | 'scene3d' | 'sp3d' | 'extrusion' | 'bevel3D' | 'effectLst' | 'effectDag' | 'other'
export type DeckBlock = {
  x: number; y: number; w: number; h: number // percent of the slide box, unchanged
  lines: string[] // KEEP required; it is the compat/plain-text view
  color?: string; size?: number // KEEP (existing consumers read these)
  latin?: string; ea?: string; cs?: string // declared typefaces (a:latin / a:ea / a:cs) — a declaration, not a resolved/installed font; omit and PowerPoint picks its own default
  spc?: number // letter-spacing in model px (negative = tighter). Measured decks carry it so the pptx run keeps the deck's tracking; without it a -8px figure measured at 290px renders at 315px and wraps.
  lnSpcPct?: number // 1/1000 percent for a:spcPct (115000 = 115%); carried so pptx line-spacing matches Chromium measured box
  noWrap?: boolean // measured as ONE line in Chromium: the pptx must not re-wrap it (viewer font metrics differ)
  textFill?: DeckFill // glyph paint for background-clip:text (gradient headline); a shape fill would paint a box instead
  kind?: DeckBlockKind // absent = 'text'
  paras?: DeckPara[] // rich text; `lines` must stay derivable from it
  mediaRef?: string // image sidecar reference (e.g. '<sha1>.png')
  alt?: string // image alt text, pass-through from the file
  table?: DeckTable // table content when kind === 'table'
  chartLabel?: string // chart placeholder label when kind === 'chart'
  fill?: DeckFill // shape fill (solid/gradient/picture/none)
  line?: DeckLine // shape outline
  geom?: string // prstGeom preset name e.g. 'rect' | 'roundRect' | 'ellipse'
  rot?: number // degrees (OOXML rot 60000ths → degrees)
  flipH?: boolean
  flipV?: boolean
  hasEffects?: boolean // true when OOXML shape carries one of the unsupportedEffects below
  unsupportedEffects?: DeckEffectKind[] // which effects were dropped; see ponytail above
}
// ponytail: slide bg picture (p:bg p:bgPr a:blipFill) wins over bg colour — PowerPoint paints the picture over the fill. Upgrade when tiling/stretch modes needed beyond cover.
export type DeckSlide = { bg: string; fg: string; blocks: DeckBlock[]; bgMediaRef?: string }
/**
 * Speaker notes, one entry per slide in slide order (`''` = that slide has none). Absent entirely when
 * no slide in the deck has notes, so a notes-less deck keeps its old model shape byte-for-byte.
 */
export type DeckModel = { version: 1 | 2; width: number; height: number; slides: DeckSlide[]; notes?: string[] }

// pipeline changed materially twice: office blueprint rewrite, then formula/pptx-fidelity rewrite
// ponytail: ceiling is single int marker; upgrade to semver/migration map when per-format versioning needed
// eslint-disable-next-line @typescript-eslint/no-unused-vars
// (unused-vars suppression kept for parity with previous local declaration; shared constant is consumed via re-export)
export const CURRENT_PIPELINE_VERSION = 2

export function deckBlockLines(block: DeckBlock): string[] {
  if (block.paras && block.paras.length > 0) {
    return block.paras.map((p) => p.runs.map((r) => r.text).join(''))
  }
  return Array.isArray(block.lines) ? [...block.lines] : []
}

// ponytail: ceiling is "normalize to v2 with line/para symmetry + defaults"; upgrade when nested validation/migration needed.
export function normalizeDeck(model: DeckModel | unknown): DeckModel {
  const raw = model != null && typeof model === 'object' && !Array.isArray(model) ? (model as Record<string, unknown>) : {}
  const width = typeof raw['width'] === 'number' && (raw['width'] as number) > 0 ? (raw['width'] as number) : 1280
  const height = typeof raw['height'] === 'number' && (raw['height'] as number) > 0 ? (raw['height'] as number) : 720
  const slidesRaw: unknown[] = Array.isArray(raw['slides']) ? (raw['slides'] as unknown[]) : []
  const slides: DeckSlide[] = slidesRaw.map((s) => {
    const rec = s != null && typeof s === 'object' && !Array.isArray(s) ? (s as Record<string, unknown>) : {}
    const bg = typeof rec['bg'] === 'string' ? (rec['bg'] as string) : '#FFFFFF'
    const fg = typeof rec['fg'] === 'string' ? (rec['fg'] as string) : pickFg(bg)
    const blocksRaw: unknown[] = Array.isArray(rec['blocks']) ? (rec['blocks'] as unknown[]) : []
    const blocks: DeckBlock[] = blocksRaw.map((b) => {
      const br = b != null && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {}
      const x = typeof br['x'] === 'number' ? (br['x'] as number) : 0
      const y = typeof br['y'] === 'number' ? (br['y'] as number) : 0
      const w = typeof br['w'] === 'number' ? (br['w'] as number) : 0
      const h = typeof br['h'] === 'number' ? (br['h'] as number) : 0
      const lines: string[] = Array.isArray(br['lines']) ? (br['lines'] as unknown[]).map((v) => String(v)) : []
      const color = typeof br['color'] === 'string' ? (br['color'] as string) : undefined
      const size = typeof br['size'] === 'number' ? (br['size'] as number) : undefined
      const noWrap = br['noWrap'] === true
      const kindRaw = br['kind']
      const kind: DeckBlockKind = kindRaw === 'image' || kindRaw === 'table' || kindRaw === 'chart' || kindRaw === 'text' ? (kindRaw as DeckBlockKind) : 'text'
      let paras: DeckPara[] | undefined
      if (Array.isArray(br['paras'])) {
        paras = (br['paras'] as unknown[]).map((p) => {
          const pr = p != null && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {}
          const runsRaw: unknown[] = Array.isArray(pr['runs']) ? (pr['runs'] as unknown[]) : []
          const runs: DeckRun[] = runsRaw.map((r) => {
            const rr = r != null && typeof r === 'object' && !Array.isArray(r) ? (r as Record<string, unknown>) : {}
            const run: DeckRun = { text: typeof rr['text'] === 'string' ? (rr['text'] as string) : String(rr['text'] ?? '') }
            if (typeof rr['bold'] === 'boolean') run.bold = rr['bold'] as boolean
            if (typeof rr['italic'] === 'boolean') run.italic = rr['italic'] as boolean
            if (typeof rr['underline'] === 'boolean') run.underline = rr['underline'] as boolean
            if (typeof rr['color'] === 'string') run.color = rr['color'] as string
            if (typeof rr['size'] === 'number') run.size = rr['size'] as number
            // declared typefaces must survive normalization or the import→export path loses them
            if (typeof rr['latin'] === 'string' && (rr['latin'] as string)) run.latin = rr['latin'] as string
            if (typeof rr['ea'] === 'string' && (rr['ea'] as string)) run.ea = rr['ea'] as string
            if (typeof rr['cs'] === 'string' && (rr['cs'] as string)) run.cs = rr['cs'] as string
            return run
          })
          const para: DeckPara = { runs: runs.length > 0 ? runs : [{ text: '' }] }
          if (typeof pr['level'] === 'number' && Number.isInteger(pr['level'] as number) && (pr['level'] as number) >= 0) para.level = pr['level'] as number
          if (typeof pr['bullet'] === 'boolean') para.bullet = pr['bullet'] as boolean
          if (pr['align'] === 'l' || pr['align'] === 'ctr' || pr['align'] === 'r') para.align = pr['align'] as DeckPara['align']
          return para
        })
        if (paras.length === 0) paras = undefined
      }
      const mediaRef = typeof br['mediaRef'] === 'string' ? (br['mediaRef'] as string) : undefined
      const alt = typeof br['alt'] === 'string' ? (br['alt'] as string) : undefined
      let table: DeckTable | undefined
      if (br['table'] != null && typeof br['table'] === 'object' && !Array.isArray(br['table'])) {
        const tr = br['table'] as Record<string, unknown>
        if (typeof tr['rows'] === 'number' && typeof tr['cols'] === 'number' && Array.isArray(tr['cells'])) {
          table = { rows: tr['rows'] as number, cols: tr['cols'] as number, cells: tr['cells'] as (string | null)[][] }
        }
      }
      const chartLabel = typeof br['chartLabel'] === 'string' ? (br['chartLabel'] as string) : undefined
      // fill: safe defaults — unknown kind becomes undefined
      let fill: DeckFill | undefined
      if (br['fill'] != null && typeof br['fill'] === 'object' && !Array.isArray(br['fill'])) {
        const fr = br['fill'] as Record<string, unknown>
        const k = fr['kind']
        if (k === 'solid' || k === 'gradient' || k === 'picture' || k === 'none') {
          const f: DeckFill = { kind: k as DeckFill['kind'] }
          if (typeof fr['color'] === 'string' && /^#[0-9A-F]{6}$/.test(fr['color'] as string)) f.color = (fr['color'] as string).toUpperCase()
          else if (typeof fr['color'] === 'string' && /^[0-9A-F]{6}$/.test((fr['color'] as string).replace(/^#/, ''))) f.color = `#${(fr['color'] as string).replace(/^#/, '').toUpperCase()}`
          if (typeof fr['color2'] === 'string' && /^#[0-9A-F]{6}$/.test(fr['color2'] as string)) f.color2 = (fr['color2'] as string).toUpperCase()
          else if (typeof fr['color2'] === 'string' && /^[0-9A-F]{6}$/.test((fr['color2'] as string).replace(/^#/, ''))) f.color2 = `#${(fr['color2'] as string).replace(/^#/, '').toUpperCase()}`
          if (typeof fr['angle'] === 'number' && Number.isFinite(fr['angle'] as number)) f.angle = fr['angle'] as number
          if (typeof fr['mediaRef'] === 'string') f.mediaRef = fr['mediaRef'] as string
          if (typeof fr['alpha'] === 'number' && Number.isFinite(fr['alpha'] as number)) f.alpha = Math.max(0, Math.min(1, fr['alpha'] as number))
          fill = f
        }
      }
      let line: DeckLine | undefined
      if (br['line'] != null && typeof br['line'] === 'object' && !Array.isArray(br['line'])) {
        const lr = br['line'] as Record<string, unknown>
        const hasAny = typeof lr['color'] === 'string' || typeof lr['width'] === 'number' || typeof lr['dash'] === 'string' || typeof lr['none'] === 'boolean'
        if (hasAny) {
          const l: DeckLine = {}
          if (typeof lr['color'] === 'string' && /^#[0-9A-F]{6}$/.test(lr['color'] as string)) l.color = (lr['color'] as string).toUpperCase()
          else if (typeof lr['color'] === 'string' && /^[0-9A-F]{6}$/.test((lr['color'] as string).replace(/^#/, ''))) l.color = `#${(lr['color'] as string).replace(/^#/, '').toUpperCase()}`
          if (typeof lr['width'] === 'number' && Number.isFinite(lr['width'] as number) && (lr['width'] as number) >= 0) l.width = lr['width'] as number
          if (typeof lr['dash'] === 'string') l.dash = lr['dash'] as string
          if (typeof lr['none'] === 'boolean') l.none = lr['none'] as boolean
          if (typeof lr['alpha'] === 'number' && Number.isFinite(lr['alpha'] as number)) l.alpha = Math.max(0, Math.min(1, lr['alpha'] as number))
          if (l.color !== undefined || l.width !== undefined || l.dash !== undefined || l.none !== undefined || l.alpha !== undefined) line = l
        }
      }
      const geom = typeof br['geom'] === 'string' && br['geom'].length > 0 ? (br['geom'] as string) : undefined
      const rot = typeof br['rot'] === 'number' && Number.isFinite(br['rot'] as number) ? (br['rot'] as number) : undefined
      const flipH = typeof br['flipH'] === 'boolean' ? (br['flipH'] as boolean) : undefined
      const flipV = typeof br['flipV'] === 'boolean' ? (br['flipV'] as boolean) : undefined
      const latinFace = typeof br['latin'] === 'string' && (br['latin'] as string) ? (br['latin'] as string) : undefined
      const eaFace = typeof br['ea'] === 'string' && (br['ea'] as string) ? (br['ea'] as string) : undefined
      const csFace = typeof br['cs'] === 'string' && (br['cs'] as string) ? (br['cs'] as string) : undefined
      let unsupportedEffects: string[] | undefined
      if (Array.isArray(br['unsupportedEffects'])) unsupportedEffects = (br['unsupportedEffects'] as unknown[]).filter(v => typeof v === 'string') as string[]
      const hasEffects = typeof br['hasEffects'] === 'boolean' ? (br['hasEffects'] as boolean) : (unsupportedEffects && unsupportedEffects.length ? true : undefined)
      const lnSpcPct = typeof br['lnSpcPct'] === 'number' && Number.isFinite(br['lnSpcPct'] as number) && (br['lnSpcPct'] as number) > 0 ? Math.round(br['lnSpcPct'] as number) : undefined
      const block: DeckBlock = { x, y, w, h, lines, ...(color !== undefined ? { color } : {}), ...(size !== undefined ? { size } : {}), ...(latinFace !== undefined ? { latin: latinFace } : {}), ...(eaFace !== undefined ? { ea: eaFace } : {}), ...(csFace !== undefined ? { cs: csFace } : {}), ...(lnSpcPct !== undefined ? { lnSpcPct } : {}), kind, ...(paras ? { paras } : {}), ...(mediaRef !== undefined ? { mediaRef } : {}), ...(alt !== undefined ? { alt } : {}), ...(table ? { table } : {}), ...(chartLabel !== undefined ? { chartLabel } : {}), ...(fill ? { fill } : {}), ...(line ? { line } : {}), ...(geom ? { geom } : {}), ...(rot !== undefined ? { rot } : {}), ...(flipH !== undefined ? { flipH } : {}), ...(flipV !== undefined ? { flipV } : {}), ...(noWrap ? { noWrap: true } : {}), ...(hasEffects ? { hasEffects: true } : {}), ...(unsupportedEffects && unsupportedEffects.length ? { unsupportedEffects: unsupportedEffects as unknown as DeckBlock['unsupportedEffects'] } : {}) }
      if (block.paras && block.paras.length > 0) {
        block.lines = deckBlockLines(block)
      } else if ((!block.paras || block.paras.length === 0) && block.lines.length > 0) {
        block.paras = block.lines.map((text) => ({ runs: [{ text }] }))
      } else if ((!block.paras || block.paras.length === 0) && block.lines.length === 0 && (block.fill || block.line || block.geom || block.rot !== undefined || block.flipH || block.flipV)) {
        // keep text-less decorative shape with empty lines/paras if it carries visual props
        block.lines = []
        block.paras = []
      }
      return block
    })
    const bgMediaRef = typeof rec['bgMediaRef'] === 'string' && rec['bgMediaRef'] ? (rec['bgMediaRef'] as string) : undefined
    return { bg, fg, blocks, ...(bgMediaRef ? { bgMediaRef } : {}) }
  })
  // speaker notes survive normalization (dropping them here is what silently emptied `export const notes`)
  const notes = Array.isArray(raw['notes']) ? (raw['notes'] as unknown[]).map((v) => String(v ?? '')) : undefined
  return { version: 2, width, height, slides, ...(notes && notes.length ? { notes } : {}) }
}

export function pickFg(bg: string): string {
  const hex = bg.startsWith('#') ? bg.slice(1) : bg
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '#111'
  const r = parseInt(hex.slice(0, 2), 16)
  const g = parseInt(hex.slice(2, 4), 16)
  const b = parseInt(hex.slice(4, 6), 16)
  const lum = 0.299 * r + 0.587 * g + 0.114 * b
  return lum >= 128 ? '#111' : '#fff'
}
