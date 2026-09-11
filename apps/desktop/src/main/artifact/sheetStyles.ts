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

function parseAlignment(el: AnyEl): SheetAlignment | undefined {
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
