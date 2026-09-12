// Pure, dependency-free cell style edits.
// No React / DOM / I/O.
import type { CellValue, SheetCell, SheetCellStyle, SheetAlignment } from '@fatiao/shared'

// Sentinel: an edited style carries NO raw index tuple (xf / numFmtId / fontId / fillId / borderId).
// Why: SheetCellStyle from the importer keeps the verbatim indices so an *unchanged* cell can
// round-trip byte-identically (same xf slot). Once a style is edited those indices are stale —
// the writer (`createStylesWriter` in sheetStyles.ts) dedupes resolved font/fill/border/numFmt
// into fresh cellXfs and must NOT be fed the old slot. We delete the tuple (set to undefined)
// so `writer.xfFor(edited.style)` sees `style.xf == null` and allocates a fresh/deduped slot
// instead of reusing the imported one which would emit the OLD font/fill/border.
// The writer detects this by `style.xf != null && style.xf < seed.cellXfs.length` → reuse,
// otherwise → fresh.
// ponytail: no border/alignment-vertical API — ceiled to the attributes the spec lists; add thin wrappers when UI needs them.

export type NumberFormatPreset = { label: string; code: string; id?: number }

// At least: 常规/General, 0.00, 0.00%, #,##0, a date, and 文本/@ — UI imports this for the dropdown.
export const NUMBER_FORMAT_PRESETS: ReadonlyArray<NumberFormatPreset> = [
  { label: '常规', code: 'General', id: 0 },
  { label: '0.00', code: '0.00', id: 2 },
  { label: '0.00%', code: '0.00%', id: 10 },
  { label: '#,##0', code: '#,##0', id: 3 },
  { label: 'yyyy-mm-dd', code: 'yyyy-mm-dd', id: 14 },
  { label: '文本', code: '@', id: 49 },
]

// Single source of truth for display formatting. This formatter is intentionally
// coupled to NUMBER_FORMAT_PRESETS: every preset code is handled below so the
// dropdown and the grid cannot drift (add a preset → add a branch here).
// Date handling uses the Excel 1900 system with the 1900-02-29 leap-year quirk
// preserved (serial 60 → 1900-02-29), so files round-trip the way Excel shows them.
// Pure, dependency-free, no Intl (manual comma grouping, toFixed) to avoid locale drift.
// ponytail: tie rule is half-away-from-zero to match Excel; not verified against a real Excel instance locally.
function fixedAway(n: number, decimals: number): string {
  const sign = n < 0 ? '-' : ''
  return `${sign}${Math.abs(n).toFixed(decimals)}`
}
function formatWithCommas(n: number, decimals: number): string {
  const fixed = fixedAway(n, decimals)
  const sign = fixed.startsWith('-') ? '-' : ''
  const body = sign ? fixed.slice(1) : fixed
  const [intPart, fracPart] = body.split('.')
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fracPart != null ? `${sign}${grouped}.${fracPart}` : `${sign}${grouped}`
}

function excelSerialToISO(serial: number): string {
  const s = Math.floor(serial)
  if (s === 60) return '1900-02-29'
  const adjusted = s > 60 ? s - 1 : s
  const base = Date.UTC(1899, 11, 31)
  const ms = base + adjusted * 86400000
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/**
 * Pure display formatter. Applies `style.numFmt` to a numeric CellValue and
 * returns the exact string the grid should show. Non-numeric / empty / error
 * values and a missing style return sensible text without throwing.
 */
export function formatCellDisplay(
  value: CellValue | null | undefined,
  style: SheetCellStyle | undefined,
  _opts?: unknown,
): string {
  if (value == null) return ''
  const t = (value as CellValue).t
  const v: unknown = (value as unknown as { v?: unknown }).v
  // Error cells: Excel writes the error text in <v> ("#DIV/0!", "#N/A", …). Show the real text when the
  // model kept it — the model only gained that field recently, so legacy imports have none; '#REF!' was
  // the old blanket placeholder and stays only as that fallback.
  if (t === 'e') return typeof v === 'string' && v !== '' ? v : '#REF!'
  if (t === 's') return String(v ?? '')
  if (t === 'b') return v ? 'TRUE' : 'FALSE'
  if (t !== 'n') {
    // empty or unknown shape: fall back to raw v if present
    if (v != null) return String(v)
    return ''
  }
  const n = v as number
  if (!Number.isFinite(n)) return String(v)
  const code = style?.numFmt?.trim() ?? ''
  if (!code || code.toLowerCase() === 'general') return String(n)
  if (code === '@') return String(n)
  // date preset (the only date code in presets)
  if (code === 'yyyy-mm-dd') return excelSerialToISO(n)
  // core presets
  if (code === '0.00') return fixedAway(n, 2)
  if (code === '0.00%') return `${fixedAway(n * 100, 2)}%`
  if (code === '#,##0') return formatWithCommas(n, 0)
  // common imported codes
  if (code === '0%') return `${fixedAway(n * 100, 0)}%`
  if (code === '#,##0.00') return formatWithCommas(n, 2)
  if (code === '0.0') return fixedAway(n, 1)
  // ponytail: ceiling is 8 codes (6 presets + 0%, #,##0.00, 0.0); unknown codes fall back to String(v) — add a real formatCode parser when custom codes needed.
  return String(n)
}

const PRESET_BY_ID = new Map<number, string>(NUMBER_FORMAT_PRESETS.filter((p) => p.id != null).map((p) => [p.id as number, p.code]))
// also allow lookup by code for round-trip checks (not exported, tested via presets)
function resolveNumFmtCode(fmt: string | number | null | undefined): string | undefined {
  if (fmt == null) return undefined
  if (typeof fmt === 'number') {
    if (PRESET_BY_ID.has(fmt)) return PRESET_BY_ID.get(fmt)
    // unknown id: treat as no-op clear would be surprising — return undefined so caller clears
    return undefined
  }
  const s = String(fmt).trim()
  return s ? s : undefined
}

function stripIndices(s: SheetCellStyle): void {
  // delete rather than set to -1 so `style.xf != null` is false and writer allocates fresh slot
  delete s.xf
  delete s.numFmtId
  delete s.fontId
  delete s.fillId
  delete s.borderId
}

function cloneStyle(base: SheetCellStyle | undefined): SheetCellStyle {
  if (!base) return {} as SheetCellStyle
  const out: SheetCellStyle = {} as SheetCellStyle
  // copy only resolved fields; indices will be stripped anyway
  if (base.numFmt != null) out.numFmt = base.numFmt
  if (base.font) out.font = { ...base.font }
  if (base.fill) out.fill = { ...base.fill }
  if (base.border) out.border = { ...base.border, ...(base.border.top ? { top: { ...base.border.top } } : {}), ...(base.border.bottom ? { bottom: { ...base.border.bottom } } : {}), ...(base.border.left ? { left: { ...base.border.left } } : {}), ...(base.border.right ? { right: { ...base.border.right } } : {}), ...(base.border.diagonal ? { diagonal: { ...base.border.diagonal } } : {}) }
  if (base.alignment) out.alignment = { ...base.alignment }
  // preserve indices temporarily so we can test invalidation (caller strips); but clone without sharing refs
  // indices copied then deleted by withStyle — intentional so input's indices are not mutated
  if (base.xf != null) out.xf = base.xf
  if (base.numFmtId != null) out.numFmtId = base.numFmtId
  if (base.fontId != null) out.fontId = base.fontId
  if (base.fillId != null) out.fillId = base.fillId
  if (base.borderId != null) out.borderId = base.borderId
  return out
}

function withStyle(cell: SheetCell, updater: (draft: SheetCellStyle) => void): SheetCell {
  const nextStyle = cloneStyle(cell.style)
  updater(nextStyle)
  // drop empty sub-objects so style stays minimal (and writer sees no apply flag)
  if (nextStyle.font && Object.keys(nextStyle.font).length === 0) delete nextStyle.font
  if (nextStyle.fill && Object.keys(nextStyle.fill).length === 0) delete nextStyle.fill
  if (nextStyle.border && Object.keys(nextStyle.border).length === 0) delete nextStyle.border
  if (nextStyle.alignment && Object.keys(nextStyle.alignment).length === 0) delete nextStyle.alignment
  // if style became empty (no resolved pieces) return cell without style (clear)
  const hasAny = nextStyle.numFmt != null || nextStyle.font != null || nextStyle.fill != null || nextStyle.border != null || nextStyle.alignment != null
  if (!hasAny) {
    const out: SheetCell = { ...cell }
    delete out.style
    // also ensure no stale style ref shared
    return out
  }
  stripIndices(nextStyle)
  return { ...cell, style: nextStyle }
}

function ensureFont(s: SheetCellStyle): NonNullable<SheetCellStyle['font']> {
  if (!s.font) s.font = {}
  else s.font = { ...s.font }
  return s.font
}

// — font booleans: true sets, false/null clears —

export function setBold(cell: SheetCell, on: boolean | null | undefined): SheetCell {
  if (!on) {
    if (!cell.style?.font?.bold) {
      // still need to strip indices if cell had a style with indices but no bold — editing is a no-op but indices would be stale if we returned same object?
      // No mutation needed: if no bold to clear, return cell as-is (no invalidation) to keep identity stable.
      // Only invalidate when we actually change something.
      return cell
    }
    return withStyle(cell, (s) => {
      const f = ensureFont(s)
      delete f.bold
    })
  }
  if (cell.style?.font?.bold === true) return cell
  return withStyle(cell, (s) => {
    ensureFont(s).bold = true
  })
}

export function setItalic(cell: SheetCell, on: boolean | null | undefined): SheetCell {
  if (!on) {
    if (!cell.style?.font?.italic) return cell
    return withStyle(cell, (s) => { delete ensureFont(s).italic })
  }
  if (cell.style?.font?.italic === true) return cell
  return withStyle(cell, (s) => { ensureFont(s).italic = true })
}

export function setUnderline(cell: SheetCell, on: boolean | null | undefined): SheetCell {
  if (!on) {
    if (!cell.style?.font?.underline) return cell
    return withStyle(cell, (s) => { delete ensureFont(s).underline })
  }
  if (cell.style?.font?.underline === true) return cell
  return withStyle(cell, (s) => { ensureFont(s).underline = true })
}

export function setStrike(cell: SheetCell, on: boolean | null | undefined): SheetCell {
  if (!on) {
    if (!cell.style?.font?.strike) return cell
    return withStyle(cell, (s) => { delete ensureFont(s).strike })
  }
  if (cell.style?.font?.strike === true) return cell
  return withStyle(cell, (s) => { ensureFont(s).strike = true })
}

export function setFontSize(cell: SheetCell, size: number | null | undefined): SheetCell {
  if (size == null) {
    if (cell.style?.font?.size == null) return cell
    return withStyle(cell, (s) => { delete ensureFont(s).size })
  }
  const n = Number(size)
  if (!Number.isFinite(n) || n <= 0) return cell
  if (cell.style?.font?.size === n) return cell
  return withStyle(cell, (s) => { ensureFont(s).size = n })
}

export function setFontName(cell: SheetCell, name: string | null | undefined): SheetCell {
  if (name == null || String(name).trim() === '') {
    if (cell.style?.font?.name == null) return cell
    return withStyle(cell, (s) => { delete ensureFont(s).name })
  }
  const v = String(name).trim()
  if (cell.style?.font?.name === v) return cell
  return withStyle(cell, (s) => { ensureFont(s).name = v })
}

export function setFontColor(cell: SheetCell, color: string | null | undefined): SheetCell {
  if (color == null || String(color).trim() === '') {
    if (cell.style?.font?.color == null) return cell
    return withStyle(cell, (s) => { delete ensureFont(s).color })
  }
  const c = String(color).trim().toUpperCase()
  if (!/^#[0-9A-F]{6}$/.test(c)) return cell
  if (cell.style?.font?.color === c) return cell
  return withStyle(cell, (s) => { ensureFont(s).color = c })
}

export function setFillColor(cell: SheetCell, color: string | null | undefined): SheetCell {
  if (color == null || String(color).trim() === '') {
    if (!cell.style?.fill) return cell
    return withStyle(cell, (s) => {
      if (!s.fill) return
      const next = { ...s.fill }
      delete next.fgColor
      // if fill was only solid+fgColor, removing fgColor leaves empty/solid-only -> drop fill entirely
      const keys = Object.keys(next).filter((k) => (next as Record<string, unknown>)[k] != null)
      // keep fill only if it has meaningful content beyond just pattern solid with no color
      if (keys.length === 0 || (keys.length === 1 && next.pattern === 'solid')) {
        delete s.fill
      } else {
        // if only fgColor removed but pattern solid remains without color, drop pattern too
        if (next.pattern === 'solid' && next.fgColor == null && next.bgColor == null) delete next.pattern
        if (Object.keys(next).length === 0) delete s.fill
        else s.fill = next
      }
    })
  }
  const c = String(color).trim().toUpperCase()
  if (!/^#[0-9A-F]{6}$/.test(c)) return cell
  if (cell.style?.fill?.fgColor === c && cell.style?.fill?.pattern === 'solid') return cell
  return withStyle(cell, (s) => {
    const prev = s.fill ? { ...s.fill } : {}
    s.fill = { ...prev, pattern: 'solid', fgColor: c }
  })
}

/** Text colours for filled cells: the same pair the light/dark themes use for body text. */
export const CELL_TEXT_ON_LIGHT_FILL = '#111827'
export const CELL_TEXT_ON_DARK_FILL = '#F9FAFB'

/**
 * Text colour for a cell whose fill would otherwise swallow the theme colour.
 *
 * A filled cell used to set only `background`; its text colour came from
 * `.bp-sheet-input { color: var(--ft-text) }` — white in the dark theme — so any light fill
 * (Excel's own white, our #FFEB3B swatch) rendered white-on-white. Filled cells now pick their
 * own colour from the fill's relative luminance, so the answer does not depend on the app theme:
 * a light fill stays readable in both.
 */
// ponytail: solid fgColor only — the importer already resolves theme-indexed fills to a hex
// fgColor, which is everything the grid can render. Upgrade when gradients are rendered.
export function readableTextColor(fill: string | null | undefined): string | undefined {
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

export function setHorizontalAlignment(cell: SheetCell, align: SheetAlignment['horizontal'] | null | undefined): SheetCell {
  if (align == null) {
    if (cell.style?.alignment?.horizontal == null) return cell
    return withStyle(cell, (s) => {
      if (!s.alignment) return
      const next = { ...s.alignment }
      delete next.horizontal
      if (Object.keys(next).length === 0) delete s.alignment
      else s.alignment = next
    })
  }
  const v = align as string
  const allowed = new Set(['general', 'left', 'center', 'right', 'justify', 'fill', 'centerContinuous', 'distributed'])
  if (!allowed.has(v)) return cell
  if (cell.style?.alignment?.horizontal === align) return cell
  return withStyle(cell, (s) => {
    const prev = s.alignment ? { ...s.alignment } : {}
    s.alignment = { ...prev, horizontal: align as SheetAlignment['horizontal'] }
  })
}

export function setNumberFormat(cell: SheetCell, fmt: string | number | null | undefined): SheetCell {
  const code = resolveNumFmtCode(fmt)
  if (code == null) {
    if (cell.style?.numFmt == null) return cell
    return withStyle(cell, (s) => { delete s.numFmt })
  }
  if (cell.style?.numFmt === code) return cell
  return withStyle(cell, (s) => { s.numFmt = code })
}

export function clearFormatting(cell: SheetCell): SheetCell {
  if (!cell.style) return cell
  const out: SheetCell = { ...cell }
  delete out.style
  return out
}
