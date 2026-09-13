import type { SheetAlignment, SheetBorder, SheetBorderSide, SheetCellStyle, SheetFill, SheetFont, SheetStyles, SheetXf } from '@fatiao/shared'

// ponytail: minimal xl/styles.xml reader — real XML DOM via linkedom (same loader choice as parseDoc.ts);
// never regex over OOXML and never ExcelJS. Caller owns jszip/unzip. We read numFmts/fonts/fills/borders/cellXfs
// and nothing else; cellStyleXfs (named style templates), dxfs (differential formats), tableStyles, colors-indexed
// palette, theme1.xml, number-format locale variants and conditional formatting are deliberately out of scope.

type AnyEl = {
  tagName?: string
  attributes?: ArrayLike<{ name?: string; localName?: string; value?: string | null } | null>
  children?: ArrayLike<AnyEl | null>
  getAttribute?(name: string): string | null
}

// ── built-in number formats (numFmtId < 164 need no <numFmt> entry in styles.xml) ───────────────
// Covered: the General/number group (0-4), percent (9-10), scientific (11), fractions (12-13),
// the whole date/time block (14-22), accounting variants (37-40) and elapsed time (45-49).
// Deliberately skipped:
//   ponytail: currency group 5-8 and black/blue accounting 41-44 are locale-dependent (symbol/currency
//   substitution differs per locale LANGTAG), so they are not hardcoded; upgrade when styles.xml carries
//   their explicit <numFmt> entries or when locale metadata becomes available.
//   ponytail: legacy compat ids 23-36 (and everything above 49 except listed) carry no established cross-writer
//   formatCode; upgrade when a consumer needs them and can supply authoritative codes.
export const BUILTIN_NUM_FMTS: Record<number, string> = {
  0: 'General',
  1: '0',
  2: '0.00',
  3: '#,##0',
  4: '#,##0.00',
  9: '0%',
  10: '0.00%',
  11: '0.00E+00',
  12: '# ?/?',
  13: '# ??/??',
  14: 'mm-dd-yy',
  15: 'd-mmm-yy',
  16: 'd-mmm',
  17: 'mmm-yy',
  18: 'h:mm AM/PM',
  19: 'h:mm:ss AM/PM',
  20: 'h:mm',
  21: 'h:mm:ss',
  22: 'm/d/yy h:mm',
  37: '#,##0;(#,##0)',
  38: '#,##0;[Red](#,##0)',
  39: '#,##0.00;(#,##0.00)',
  40: '#,##0.00;[Red](#,##0.00)',
  45: 'mm:ss',
  46: '[h]:mm:ss',
  47: 'mmss.0',
  48: '##0.0E+0',
  49: '@',
}

function stripPrefix(t: string): string {
  const i = t.indexOf(':')
  return i >= 0 ? t.slice(i + 1) : t
}

function localName(el: AnyEl): string {
  return stripPrefix(el.tagName ?? '')
}

function kids(el: AnyEl): AnyEl[] {
  const out: AnyEl[] = []
  const c = el.children
  if (!c) return out
  for (let i = 0; i < c.length; i++) {
    const x = c[i]
    if (x) out.push(x)
  }
  return out
}

function findLocal(parent: AnyEl, name: string): AnyEl | undefined {
  return kids(parent).find((k) => localName(k) === name)
}

function listLocal(parent: AnyEl, name: string): AnyEl[] {
  return kids(parent).filter((k) => localName(k) === name)
}

function attr(el: AnyEl | undefined, name: string): string | undefined {
  if (!el) return undefined
  const attrs = el.attributes
  if (attrs) {
    for (let i = 0; i < attrs.length; i++) {
      const a = attrs[i]
      if (!a) continue
      const raw = a.localName ?? stripPrefix(a.name ?? '')
      if (raw === name) return a.value ?? undefined
    }
  }
  const v = typeof el.getAttribute === 'function' ? el.getAttribute(name) : null
  return v == null ? undefined : v
}

function attrInt(el: AnyEl | undefined, name: string): number | undefined {
  const raw = attr(el, name)
  if (raw == null) return undefined
  const n = parseInt(raw.trim(), 10)
  return Number.isFinite(n) ? n : undefined
}

function attrNum(el: AnyEl | undefined, name: string): number | undefined {
  const raw = attr(el, name)
  if (raw == null) return undefined
  const n = parseFloat(raw.trim())
  return Number.isFinite(n) ? n : undefined
}

function attrBool(el: AnyEl | undefined, name: string): boolean | undefined {
  const raw = attr(el, name)
  if (raw == null) return undefined
  const low = raw.trim().toLowerCase()
  if (low === '1' || low === 'true' || low === 'on') return true
  if (low === '0' || low === 'false' || low === 'off') return false
  return undefined
}

// Colors: OOXML writes rgb="AARRGGBB" (alpha first) or plain "RRGGBB"; both normalize to #RRGGBB uppercase.
// ponytail: theme="N" colors (theme1.xml ClrScheme) and indexed="N" legacy palette colors resolve to undefined
// (i.e. unstyled) instead of a guessed tint/shade; upgrade when theme1.xml is read alongside styles.xml.
function parseColor(el: AnyEl | undefined): string | undefined {
  if (!el) return undefined
  const rgb = attr(el, 'rgb')
  if (rgb) {
    const t = rgb.trim()
    if (/^[0-9a-fA-F]{8}$/.test(t)) return '#' + t.slice(2).toUpperCase()
    if (/^[0-9a-fA-F]{6}$/.test(t)) return '#' + t.toUpperCase()
  }
  return undefined
}

function isFlagOff(el: AnyEl): boolean {
  return attrBool(el, 'val') === false
}

function parseFont(el: AnyEl): SheetFont {
  const f: SheetFont = {}
  const bEl = findLocal(el, 'b')
  if (bEl && !isFlagOff(bEl)) f.bold = true
  const iEl = findLocal(el, 'i')
  if (iEl && !isFlagOff(iEl)) f.italic = true
  const uEl = findLocal(el, 'u')
  if (uEl) {
    const v = attr(uEl, 'val')
    const low = v == null ? undefined : v.trim().toLowerCase()
    const off = low === 'none' || isFlagOff(uEl)
    if (!off) f.underline = true
    // ponytail: double/dotted/dashed/singleAccounting underline variants collapse to plain `underline: true`;
    // upgrade when underline must be rendered as double or dotted rather than a single rule.
  }
  const sEl = findLocal(el, 'strike')
  if (sEl && !isFlagOff(sEl)) f.strike = true
  const sz = attrNum(findLocal(el, 'sz'), 'val')
  if (sz != null) f.size = sz
  const name = attr(findLocal(el, 'name'), 'val')
  if (name) f.name = name
  const color = parseColor(findLocal(el, 'color'))
  if (color) f.color = color
  return f
}

function parseFill(el: AnyEl): SheetFill {
  const out: SheetFill = {}
  const pf = findLocal(el, 'patternFill')
  if (pf) {
    const pt = attr(pf, 'patternType')
    if (pt) out.pattern = pt
    const fg = parseColor(findLocal(pf, 'fgColor'))
    if (fg) out.fgColor = fg
    const bg = parseColor(findLocal(pf, 'bgColor'))
    if (bg) out.bgColor = bg
    return out
  }
  const gf = findLocal(el, 'gradientFill')
  if (gf) {
    // ponytail: gradient stops (stop list, type linear/path, degree/left/top) are dropped — only the
    // ordinary index position survives; upgrade when gradient cell backgrounds must be rendered.
    out.pattern = 'gradient'
    return out
  }
  return out
}

const BORDER_SIDES = ['top', 'bottom', 'left', 'right', 'diagonal'] as const

function parseBorderSide(el: AnyEl | undefined): SheetBorderSide | undefined {
  if (!el) return undefined
  const out: SheetBorderSide = {}
  const st = attr(el, 'style')
  if (st) out.style = st
  const color = parseColor(findLocal(el, 'color'))
  if (color) out.color = color
  return Object.keys(out).length > 0 ? out : undefined
}

function parseBorder(el: AnyEl): SheetBorder {
  const out: SheetBorder = {}
  for (const side of BORDER_SIDES) {
    const s = parseBorderSide(findLocal(el, side))
    if (s) out[side] = s
  }
  // ponytail: <start>/<end> (locale-direction variants) and diagonalUp/diagonalDown direction flags ignored;
  // upgrade when RTL workbooks or directional diagonals need to render.
  return out
}

function parseAlignment(el: AnyEl | undefined): SheetAlignment | undefined {
  const out: SheetAlignment = {}
  const h = attr(el, 'horizontal')
  if (h && (h === 'general' || h === 'left' || h === 'center' || h === 'right' || h === 'justify' || h === 'fill' || h === 'centerContinuous' || h === 'distributed')) out.horizontal = h
  const v = attr(el, 'vertical')
  if (v && (v === 'top' || v === 'center' || v === 'middle' || v === 'bottom' || v === 'justify' || v === 'distributed')) out.vertical = v === 'middle' ? 'middle' : v
  const wrap = attrBool(el, 'wrapText')
  if (wrap) out.wrapText = true
  const rot = attrNum(el, 'textRotation')
  if (rot != null) out.textRotation = rot
  const indent = attrInt(el, 'indent')
  if (indent != null) out.indent = indent
  return Object.keys(out).length > 0 ? out : undefined
}

function parseXf(el: AnyEl): SheetXf {
  const xf: SheetXf = {}
  const numFmtId = attrInt(el, 'numFmtId')
  if (numFmtId != null) xf.numFmtId = numFmtId
  const fontId = attrInt(el, 'fontId')
  if (fontId != null) xf.fontId = fontId
  const fillId = attrInt(el, 'fillId')
  if (fillId != null) xf.fillId = fillId
  const borderId = attrInt(el, 'borderId')
  if (borderId != null) xf.borderId = borderId
  const applyNumberFormat = attrBool(el, 'applyNumberFormat')
  if (applyNumberFormat != null) xf.applyNumberFormat = applyNumberFormat
  const applyFont = attrBool(el, 'applyFont')
  if (applyFont != null) xf.applyFont = applyFont
  const applyFill = attrBool(el, 'applyFill')
  if (applyFill != null) xf.applyFill = applyFill
  const applyBorder = attrBool(el, 'applyBorder')
  if (applyBorder != null) xf.applyBorder = applyBorder
  const applyAlignment = attrBool(el, 'applyAlignment')
  if (applyAlignment != null) xf.applyAlignment = applyAlignment
  const alignment = parseAlignment(findLocal(el, 'alignment'))
  if (alignment) xf.alignment = alignment
  // ponytail: xfId (parent style template inheritance through cellStyleXfs) is read for no semantic effect —
  // a piece is applied only when its own applyX flag says so; upgrade when named-style inheritance must be resolved.
  return xf
}

function fillDefaults(): SheetFill[] {
  // The two mandatory reserved fills: index 0 = none, index 1 = gray125.
  return [{ pattern: 'none' }, { pattern: 'gray125' }]
}

/**
 * Parse xl/styles.xml into a normalized SheetStyles.
 * Returns undefined when the part is missing/empty (callers treat that as "no styles at all");
 * never throws — malformed values degrade to the absent field.
 */
export async function parseStylesXml(xml: string | null | undefined, signal?: AbortSignal): Promise<SheetStyles | undefined> {
  if (!xml || xml.trim() === '') return undefined
  let root: AnyEl | undefined
  try {
    // linkedom is the same text/xml loader parseDoc.ts uses; @xmldom/xmldom is the selfcheck fallback.
    const { DOMParser } = await import('linkedom')
    signal?.throwIfAborted?.()
    const doc = new DOMParser().parseFromString(xml, 'text/xml')
    root = doc?.documentElement as AnyEl | undefined
  } catch {
    return undefined
  }
  if (!root) return undefined

  const styles: SheetStyles = {}

  const numFmtsRoot = findLocal(root, 'numFmts')
  if (numFmtsRoot) {
    const map: Record<number, string> = {}
    for (const nf of listLocal(numFmtsRoot, 'numFmt')) {
      const id = attrInt(nf, 'numFmtId')
      const code = attr(nf, 'formatCode')
      if (id != null && code) map[id] = code
    }
    if (Object.keys(map).length > 0) styles.numFmts = map
  }

  const fontsRoot = findLocal(root, 'fonts')
  if (fontsRoot) styles.fonts = listLocal(fontsRoot, 'font').map(parseFont)

  const fillsRoot = findLocal(root, 'fills')
  if (fillsRoot) {
    const parsed = listLocal(fillsRoot, 'fill').map(parseFill)
    // Keep the two mandatory reserved slots even if the file omitted them.
    while (parsed.length < 2) parsed.push(fillDefaults()[parsed.length] ?? { pattern: 'none' })
    styles.fills = parsed
  }

  const bordersRoot = findLocal(root, 'borders')
  if (bordersRoot) styles.borders = listLocal(bordersRoot, 'border').map(parseBorder)

  const cellXfsRoot = findLocal(root, 'cellXfs')
  if (cellXfsRoot) styles.cellXfs = listLocal(cellXfsRoot, 'xf').map(parseXf)

  const hasAny = styles.numFmts || styles.fonts || styles.fills || styles.borders || styles.cellXfs
  return hasAny ? styles : undefined
}

/**
 * Map a cell's `s=` index through cellXfs into a SheetCellStyle.
 * Always carries the raw index tuple (xf/numFmtId/fontId/fillId/borderId) so a writer can round-trip
 * the same indices back into styles.xml; the resolved font/fill/border/alignment/numFmt are the render view.
 * Degrades to undefined for: no styles part, missing `s`, non-numeric `s`, out-of-range `s`,
 * and for an xf that carries no applied piece (nothing worth writing back).
 */
export function resolveCellStyle(styles: SheetStyles | undefined, sIndex: number | null | undefined): SheetCellStyle | undefined {
  if (!styles || !styles.cellXfs || sIndex == null || !Number.isFinite(sIndex)) return undefined
  if (sIndex < 0 || sIndex >= styles.cellXfs.length) return undefined
  const xf = styles.cellXfs[sIndex]
  if (!xf) return undefined

  const out: SheetCellStyle = { xf: sIndex }
  if (xf.numFmtId != null) out.numFmtId = xf.numFmtId
  if (xf.fontId != null) out.fontId = xf.fontId
  if (xf.fillId != null) out.fillId = xf.fillId
  if (xf.borderId != null) out.borderId = xf.borderId

  let pieces = 0

  // number format: applies when applyNumberFormat is true, or when the flag is absent but a non-General id is set
  const fmtApplies = xf.applyNumberFormat === true || (xf.applyNumberFormat === undefined && xf.numFmtId != null && xf.numFmtId > 0)
  if (fmtApplies && xf.applyNumberFormat !== false && xf.numFmtId != null) {
    const code = styles.numFmts?.[xf.numFmtId] ?? BUILTIN_NUM_FMTS[xf.numFmtId]
    if (code) {
      out.numFmt = code
      pieces++
    }
  }

  const pieceApplies = (flag: boolean | undefined, id: number | undefined, zeroOk: boolean): boolean => {
    if (flag === false) return false
    if (flag === true) return true
    return id != null && id > (zeroOk ? -1 : 0)
  }

  const fontId = xf.fontId
  if (pieceApplies(xf.applyFont, fontId, false) && fontId != null) {
    const f = styles.fonts?.[fontId]
    if (f) {
      out.font = f
      pieces++
    }
  }

  const fillId = xf.fillId
  if (pieceApplies(xf.applyFill, fillId, false) && fillId != null) {
    const f = styles.fills?.[fillId]
    if (f) {
      out.fill = f
      pieces++
    }
  }

  const borderId = xf.borderId
  if (pieceApplies(xf.applyBorder, borderId, false) && borderId != null) {
    const b = styles.borders?.[borderId]
    if (b) {
      out.border = b
      pieces++
    }
  }

  if ((xf.applyAlignment === true || xf.applyAlignment === undefined) && xf.alignment) {
    out.alignment = xf.alignment
    pieces++
  }

  return pieces > 0 ? out : undefined
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Write side: model -> xl/styles.xml + per-cell `s=` index.
// Built from the SAME primitives the reader understands, so anything the reader cannot express is not
// written as if it were supported. Ceilings (also mirrored as `// ponytail` comments):
//   ponytail: cellStyleXfs/cellStyles are emitted only as the single built-in "Normal" entry
//   (cellStyleXfs[0] = default xf; cellStyles[0] = Normal with xfId=0/builtinId=0) so third-party
//   readers see a default named style; arbitrary named styles and xfId inheritance are NOT modelled
//   (the reader drops them, so the writer never emits them). No dxfs (conditional formats), no
//   tableStyles, no protections (applyProtection/hidden/locked) and no quotePrefix — same reason.
//   ponytail: gradient fills are NOT round-trippable (the reader collapses them to pattern:'gradient'
//   and drops every stop). Writing one back would fabricate stops, so a `gradient` fill is written as
//   patternType="gradient" with no children — visually lossy by design; upgrade both sides together.
//   ponytail: underline variants (double/dotted/dashed/singleAccounting) and theme/indexed colors are
//   read as plain `underline: true` / undefined color, so the writer emits only those plain forms.
//   ponytail: <start>/<end> locale border variants and diagonalUp/diagonalDown are dropped on read,
//   so the writer emits only left/right/top/bottom/diagonal (in CT_Border sequence order).
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// Custom numFmt ids must start here: 0-163 is the built-in range (BUILTIN_NUM_FMTS covers the ones we
// know). Excel treats >=164 as "user defined", so emitting below 164 would collide with a built-in.
const FIRST_CUSTOM_NUM_FMT_ID = 164

const RESERVED_FILLS: SheetFill[] = [{ pattern: 'none' }, { pattern: 'gray125' }]

function esc(v: string): string {
  return v
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// #RRGGBB -> AARRGGBB with an opaque alpha (the reader drops alpha, so FF is lossless).
function colorRgb(c: string | undefined): string | null {
  if (!c) return null
  const t = c.trim()
  return /^#[0-9a-fA-F]{6}$/.test(t) ? 'FF' + t.slice(1).toUpperCase() : null
}

function colorXml(c: string | undefined): string {
  const rgb = colorRgb(c)
  return rgb ? `<color rgb="${rgb}"/>` : ''
}

function fontKey(f: SheetFont): string {
  return JSON.stringify([f.bold ? 1 : 0, f.italic ? 1 : 0, f.strike ? 1 : 0, f.underline ? 1 : 0, f.size ?? null, f.color ?? null, f.name ?? null])
}

// CT_Font child sequence: b, i, strike, u, sz, color, name — Excel rejects other orders.
function fontXml(f: SheetFont): string {
  let s = '<font>'
  if (f.bold) s += '<b/>'
  if (f.italic) s += '<i/>'
  if (f.strike) s += '<strike/>'
  if (f.underline) s += '<u/>'
  if (f.size != null && Number.isFinite(f.size)) s += `<sz val="${f.size}"/>`
  s += colorXml(f.color)
  if (f.name) s += `<name val="${esc(f.name)}"/>`
  return s === '<font>' ? '<font/>' : s + '</font>'
}

function fillKey(f: SheetFill): string {
  return JSON.stringify([f.pattern ?? null, f.fgColor ?? null, f.bgColor ?? null])
}

// fgColor before bgColor (CT_PatternFill sequence); child names are fgColor/bgColor, not <color>.
function namedColorXml(name: string, c: string | undefined): string {
  const rgb = colorRgb(c)
  return rgb ? `<${name} rgb="${rgb}"/>` : ''
}

function fillXml(f: SheetFill): string {
  const inner = namedColorXml('fgColor', f.fgColor) + namedColorXml('bgColor', f.bgColor)
  const pt = f.pattern ? ` patternType="${esc(f.pattern)}"` : ''
  const pf = inner ? `<patternFill${pt}>${inner}</patternFill>` : `<patternFill${pt}/>`
  return `<fill>${pf}</fill>`
}

function borderSideKey(s: SheetBorderSide | undefined): string {
  return s ? JSON.stringify([s.style ?? null, s.color ?? null]) : ''
}

function borderKey(b: SheetBorder): string {
  return JSON.stringify([borderSideKey(b.left), borderSideKey(b.right), borderSideKey(b.top), borderSideKey(b.bottom), borderSideKey(b.diagonal)])
}

function borderSideXml(name: string, s: SheetBorderSide | undefined): string {
  if (!s) return ''
  const st = s.style ? ` style="${esc(s.style)}"` : ''
  const c = colorXml(s.color)
  return c ? `<${name}${st}>${c}</${name}>` : `<${name}${st}/>`
}

// CT_Border sequence: start, end, left, right, top, bottom, diagonal (start/end dropped — see ceiling).
function borderXml(b: SheetBorder): string {
  const inner =
    borderSideXml('left', b.left) +
    borderSideXml('right', b.right) +
    borderSideXml('top', b.top) +
    borderSideXml('bottom', b.bottom) +
    borderSideXml('diagonal', b.diagonal)
  return inner ? '<border>' + inner + '</border>' : '<border/>'
}

function alignmentXml(a: SheetAlignment): string {
  let s = '<alignment'
  if (a.horizontal) s += ` horizontal="${esc(a.horizontal)}"`
  if (a.vertical) s += ` vertical="${esc(a.vertical)}"`
  if (a.textRotation != null && Number.isFinite(a.textRotation)) s += ` textRotation="${a.textRotation}"`
  if (a.wrapText) s += ' wrapText="1"'
  if (a.indent != null && Number.isFinite(a.indent)) s += ` indent="${a.indent}"`
  return s + '/>'
}

function xfKey(x: SheetXf): string {
  return JSON.stringify([
    x.numFmtId ?? null,
    x.fontId ?? null,
    x.fillId ?? null,
    x.borderId ?? null,
    x.applyNumberFormat ? 1 : 0,
    x.applyFont ? 1 : 0,
    x.applyFill ? 1 : 0,
    x.applyBorder ? 1 : 0,
    x.applyAlignment ? 1 : 0,
    x.alignment ? JSON.stringify(x.alignment) : null,
  ])
}

function xfXml(x: SheetXf): string {
  let s = '<xf'
  s += ` numFmtId="${x.numFmtId ?? 0}"`
  s += ` fontId="${x.fontId ?? 0}"`
  s += ` fillId="${x.fillId ?? 0}"`
  s += ` borderId="${x.borderId ?? 0}"`
  if (x.applyNumberFormat) s += ' applyNumberFormat="1"'
  if (x.applyFont) s += ' applyFont="1"'
  if (x.applyFill) s += ' applyFill="1"'
  if (x.applyBorder) s += ' applyBorder="1"'
  if (x.applyAlignment) s += ' applyAlignment="1"'
  // self-closing when no alignment child, so an unstyled workbook keeps byte-identical shape to before
  if (!x.alignment) return s + '/>'
  return s + '>' + alignmentXml(x.alignment) + '</xf>'
}

function defaultXf(): SheetXf {
  return { numFmtId: 0, fontId: 0, fillId: 0, borderId: 0 }
}

export type StylesWriter = {
  /** cellXfs index for a cell style, or null when the cell should carry no `s=` attribute. */
  xfFor(style: SheetCellStyle | undefined): number | null
  /** Serialize the whole xl/styles.xml part (always a valid, self-contained styleSheet). */
  toXml(): string
  /** Final cellXfs count (for assertions/tests). */
  cellXfsCount(): number
}

/**
 * Build a styleSheet by deduplicating fonts/fills/borders/numFmts across cells.
 * `seed` (the workbook's parsed SheetStyles) is used to preserve the ORIGINAL font/fill/border/numFmt
 * indices and the original `xf` slot where possible, so a read -> write -> read cycle is index-stable.
 */
export function createStylesWriter(seed?: SheetStyles): StylesWriter {
  const fonts: SheetFont[] = []
  const fontKeys = new Map<string, number>()
  const fills: SheetFill[] = [...RESERVED_FILLS]
  const fillKeys = new Map<string, number>(RESERVED_FILLS.map((f, i) => [fillKey(f), i] as const))
  const borders: SheetBorder[] = []
  const borderKeys = new Map<string, number>()
  const numFmts: Record<number, string> = {}
  const codeToId = new Map<string, number>()
  let nextNumFmtId = FIRST_CUSTOM_NUM_FMT_ID
  const xfs: (SheetXf | null)[] = []
  const xfSlots = new Map<string, number>()

  // reverse built-in map: a code we can express with a built-in id never needs a <numFmt> entry
  const builtinByCode = new Map<string, number>()
  for (const [id, code] of Object.entries(BUILTIN_NUM_FMTS)) {
    const n = parseInt(id, 10)
    if (!builtinByCode.has(code)) builtinByCode.set(code, n)
  }

  // Index 0 of fonts/borders (and 0/1 of fills) is the default every unstyled cell gets via cellXfs[0],
  // so it must stay an unstyled entry: intern the fallback at 0 the first time anything is added.
  const intern = <T>(arr: T[], keys: Map<string, number>, val: T, key: string, fallback: T, defaultKey: string): number => {
    const hit = keys.get(key)
    if (hit != null) return hit
    if (arr.length === 0 && key !== defaultKey) {
      arr.push(fallback)
      keys.set(defaultKey, 0)
    }
    const idx = arr.push(val) - 1
    keys.set(key, idx)
    return idx
  }
  const FONT_DK = fontKey({})
  const FILL_DK = fillKey(RESERVED_FILLS[0])
  const BORDER_DK = borderKey({})

  // Seed pass: keep the ORIGINAL table indices (no fallback slot) so untouched cells keep their ids.
  const internAt = <T>(arr: T[], keys: Map<string, number>, val: T, key: string): number => {
    const hit = keys.get(key)
    if (hit != null) return hit
    const idx = arr.push(val) - 1
    keys.set(key, idx)
    return idx
  }
  for (const f of seed?.fonts ?? []) internAt(fonts, fontKeys, f, fontKey(f))
  for (const b of seed?.borders ?? []) internAt(borders, borderKeys, b, borderKey(b))
  // fills: slots 0/1 stay the two mandatory reserved entries even if the seed disagreed (validity wins
  // over index fidelity — ponytail: a file whose fill 0/1 is not none/gray125 is repaired here).
  for (let i = 2; i < (seed?.fills?.length ?? 0); i++) {
    const f = (seed?.fills as SheetFill[])[i]
    intern(fills, fillKeys, f, fillKey(f), { pattern: 'none' }, FILL_DK)
  }
  for (const [idStr, code] of Object.entries((seed?.numFmts ?? {}) as Record<number, string>)) {
    const id = parseInt(idStr, 10)
    if (!Number.isFinite(id) || !code) continue
    // ids below 164 belong to the built-in range: remap rather than collide
    const target = id >= FIRST_CUSTOM_NUM_FMT_ID && numFmts[id] === undefined ? id : nextNumFmtId++
    numFmts[target] = code
    if (!codeToId.has(code)) codeToId.set(code, target)
  }
  for (const used of Object.keys(numFmts)) {
    const n = parseInt(used, 10)
    if (n >= nextNumFmtId) nextNumFmtId = n + 1
  }
  if (fonts.length === 0) fonts.push({})
  if (borders.length === 0) borders.push({})

  const numFmtIdFor = (code: string, hint: number | undefined): number => {
    const builtin = builtinByCode.get(code)
    if (builtin != null) return builtin
    if (hint != null && hint >= FIRST_CUSTOM_NUM_FMT_ID && numFmts[hint] === code) return hint
    const known = codeToId.get(code)
    if (known != null) return known
    const id = nextNumFmtId++
    numFmts[id] = code
    codeToId.set(code, id)
    return id
  }

  return {
    xfFor(style) {
      if (!style) return null
      const xf: SheetXf = defaultXf()
      if (style.numFmt != null) {
        xf.numFmtId = numFmtIdFor(style.numFmt, style.numFmtId)
        xf.applyNumberFormat = true
      } else if (style.numFmtId != null && (style.numFmtId < FIRST_CUSTOM_NUM_FMT_ID || numFmts[style.numFmtId] != null)) {
        // bare id with no resolvable code: keep it only when it cannot dangle
        xf.numFmtId = style.numFmtId
      }
      if (style.font) {
        xf.fontId = intern(fonts, fontKeys, style.font, fontKey(style.font), {} as SheetFont, FONT_DK)
        xf.applyFont = true
      }
      if (style.fill) {
        xf.fillId = intern(fills, fillKeys, style.fill, fillKey(style.fill), { pattern: 'none' }, FILL_DK)
        xf.applyFill = true
      }
      if (style.border) {
        xf.borderId = intern(borders, borderKeys, style.border, borderKey(style.border), {} as SheetBorder, BORDER_DK)
        xf.applyBorder = true
      }
      if (style.alignment) {
        xf.alignment = style.alignment
        xf.applyAlignment = true
      }
      const bare = !xf.applyNumberFormat && !xf.applyFont && !xf.applyFill && !xf.applyBorder && !xf.applyAlignment
      if (bare) return null

      const key = xfKey(xf)
      // Prefer the original cellXfs slot so indices survive a read -> write -> read cycle.
      const preferred = style.xf != null && seed?.cellXfs && style.xf >= 0 && style.xf < seed.cellXfs.length ? style.xf : -1
      let slot = -1
      if (preferred >= 0) {
        while (xfs.length <= preferred) xfs.push(null)
        const occupant = xfs[preferred]
        if (!occupant || xfKey(occupant) === key) slot = preferred
      }
      if (slot < 0) slot = xfSlots.get(key) ?? xfs.length
      while (xfs.length <= slot) xfs.push(null)
      xfs[slot] = xf
      xfSlots.set(key, slot)
      return slot
    },
    cellXfsCount() {
      return Math.max(xfs.length, 1)
    },
    toXml() {
      const fontList = fonts.length > 0 ? fonts : [{} as SheetFont]
      const borderList = borders.length > 0 ? borders : [{} as SheetBorder]
      const xfList: SheetXf[] = []
      for (let i = 0; i < xfs.length; i++) xfList.push(xfs[i] ?? defaultXf())
      if (xfList.length === 0) xfList.push(defaultXf())

      const ids = Object.keys(numFmts)
        .map((k) => parseInt(k, 10))
        .filter((n) => Number.isFinite(n))
        .sort((a, b) => a - b)
      const numFmtsXml = ids.length
        ? `<numFmts count="${ids.length}">${ids.map((id) => `<numFmt numFmtId="${id}" formatCode="${esc(numFmts[id])}"/>`).join('')}</numFmts>`
        : ''
      // CT_Stylesheet sequence: numFmts, fonts, fills, borders, cellStyleXfs, cellXfs, cellStyles.
      // cellStyleXfs[0] + cellStyles "Normal" (builtinId=0, xfId=0) declare the built-in default named
      // style so third-party readers (openpyxl) see a default instead of falling back to their own.
      const cellStyleXfsXml = `<cellStyleXfs count="1">${xfXml(defaultXf())}</cellStyleXfs>`
      const cellStylesXml = '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
      return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        numFmtsXml +
        `<fonts count="${fontList.length}">${fontList.map(fontXml).join('')}</fonts>` +
        `<fills count="${fills.length}">${fills.map(fillXml).join('')}</fills>` +
        `<borders count="${borderList.length}">${borderList.map(borderXml).join('')}</borders>` +
        cellStyleXfsXml +
        `<cellXfs count="${xfList.length}">${xfList.map(xfXml).join('')}</cellXfs>` +
        cellStylesXml +
        '</styleSheet>'
      )
    },
  }
}
