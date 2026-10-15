/**
 * displayFormat.ts — one shared Excel display formatter for sheet cells.
 *
 * Why this module exists: every display path stringified `value.v` without
 * consulting the cell style, so a date serial showed as `46310`, a ratio as
 * `0.042` and a money amount as `12345.678`. The three call sites
 * (`renderSheet.cellValueToString` for PDF/preview, `sheetModelView.cellText`
 * for the editor grid + chat-card thumb, `convertSpreadsheet.cellString` for
 * CSV export) all delegate here so editor display == preview == CSV export.
 *
 * Scope guard (per plan F5): this is NOT an arbitrary Excel format-code
 * evaluator. Only the subset below is implemented; anything unparseable
 * (colors/conditions/`[$-409]`/quoted literals beyond a currency symbol)
 * falls back to the raw string. A bad style must never blank a cell, and this
 * function never throws.
 *
 * Covered subset:
 * - percent: `0%`, `0.00%` (decimals taken from the code)
 * - currency prefixes `¥`/`$`/`€`/`£` + thousands (`¥#,##0.00`)
 * - thousands separators (`#,##0.00`, `#,##0`)
 * - date/datetime (`yyyy-mm-dd`, `yyyy-mm-dd hh:mm:ss`, `m/d/yyyy`,
 *   `mm/dd/yyyy`, `yyyy/m/d`), time (`hh:mm:ss`)
 * - plain `General`/0/absent → raw decimal string (no separators added, so
 *   downstream CSV parsing keeps working)
 *
 * Excel serial → date uses the 1900 system with the standard 25569-offset
 * epoch math (uniform offset; the 1900 leap-year quirk needs no special case
 * at this offset).
 */
import type { CellValue, SheetCellStyle } from './model'

/** Excel serial day (1900 system) → UTC milliseconds. NaN on bad input. */
export function excelSerialToUtcMs(serial: number): number {
  if (typeof serial !== 'number' || !Number.isFinite(serial)) return NaN
  return Math.round((serial - 25569) * 86400 * 1000)
}

function pad2(n: number): string {
  return (n < 10 ? '0' : '') + String(n)
}

/**
 * Strip the parts of a format code this evaluator does not implement:
 * `;`-separated sections after the first (negative/zero/text), `[...]`
 * color/condition/locale blocks, `"quoted"` literals, `_x`/`*x` spacing and
 * `\x` escapes. Returns the first (positive) section, trimmed.
 */
function firstSection(code: string): string {
  // Split on `;` outside quotes.
  let depth = false
  let cut = code.length
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]
    if (ch === '"') depth = !depth
    else if (ch === ';' && !depth) { cut = i; break }
  }
  let s = code.slice(0, cut)
  s = s.replace(/\[[^\]]*\]/g, '')
  s = s.replace(/"[^"]*"/g, '')
  s = s.replace(/_[^]/g, '')
  s = s.replace(/\*[^]/g, '')
  s = s.replace(/\\(.)/g, '$1')
  return s.trim()
}

function decimalsOf(numericPart: string): number {
  const dot = numericPart.lastIndexOf('.')
  if (dot < 0) return 0
  let n = 0
  for (let i = dot + 1; i < numericPart.length; i++) {
    if (numericPart[i] === '0') n++
    else break
  }
  return n
}

function groupInt(intPart: string): string {
  let out = ''
  let count = 0
  for (let i = intPart.length - 1; i >= 0; i--) {
    out = intPart[i] + out
    count++
    if (count === 3 && i > 0 && intPart[i - 1] !== '-') { out = ',' + out; count = 0 }
  }
  return out
}

function formatNumber(v: number, decimals: number, grouped: boolean): string {
  if (!Number.isFinite(v)) return String(v)
  const fixed = v.toFixed(decimals)
  if (!grouped) return fixed
  const dot = fixed.indexOf('.')
  const intPart = dot < 0 ? fixed : fixed.slice(0, dot)
  const fracPart = dot < 0 ? '' : fixed.slice(dot)
  return groupInt(intPart) + fracPart
}

/**
 * Render a UTC date from a code's date/time tokens. Token pass is single-shot
 * (longest-first alternation) so `mm` never degrades into two `m`. An `mm`
 * before the first hour token is a month, after it a minute.
 */
function formatDateTime(ms: number, code: string): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const Y = d.getUTCFullYear()
  const M = d.getUTCMonth() + 1
  const D = d.getUTCDate()
  const h = d.getUTCHours()
  const mi = d.getUTCMinutes()
  const s = d.getUTCSeconds()
  const lower = code.toLowerCase()
  const hourPos = lower.search(/h/)
  return code.replace(/yyyy|yy|mm|dd|hh|ss|m|d|h|s/g, (tok, offset: number) => {
    switch (tok.toLowerCase()) {
      case 'yyyy': return String(Y)
      case 'yy': return pad2(Y % 100)
      case 'mm': return offset > hourPos && hourPos >= 0 ? pad2(mi) : pad2(M)
      case 'dd': return pad2(D)
      case 'hh': return pad2(h)
      case 'ss': return pad2(s)
      case 'm': return offset > hourPos && hourPos >= 0 ? String(mi) : String(M)
      case 'd': return String(D)
      case 'h': return String(h)
      case 's': return String(s)
      default: return tok
    }
  })
}

function looksLikeDateTime(clean: string): boolean {
  const c = clean.toLowerCase()
  if (/y/.test(c) && /[md]/.test(c)) return true
  if (/[md]/.test(c) && /\//.test(c)) return true
  if (/h/.test(c) && /:/.test(c)) return true
  return false
}

/**
 * Cell → display text. `style` is the cell's `SheetCellStyle` (a resolved
 * `numFmt` code); a bare format-code string is also accepted. Non-numeric
 * values pass through untouched; unknown/absent codes fall back to the raw
 * string.
 */
export function formatCellForDisplay(
  value: CellValue | null | undefined,
  style?: SheetCellStyle | string | null,
): string {
  if (value == null || typeof value !== 'object') return ''
  if (value.t === 's') return typeof value.v === 'string' ? value.v : ''
  if (value.t === 'b') return value.v ? 'TRUE' : 'FALSE'
  if (value.t === 'e') return value.v ?? '#ERR'
  if (value.t !== 'n') return ''
  if (typeof value.v !== 'number') return ''
  const raw = String(value.v)

  let code =
    typeof style === 'string'
      ? style.trim()
      : typeof style?.numFmt === 'string'
        ? style.numFmt.trim()
        : ''
  if (code === '' || /^general$/i.test(code) || code === '0') return raw
  let clean: string
  try {
    clean = firstSection(code)
  } catch {
    return raw
  }
  if (clean === '' || /^general$/i.test(clean)) return raw

  try {
    // Percent: scale by 100, decimals from the code.
    if (clean.includes('%')) {
      const numeric = clean.replace(/%/g, '')
      return formatNumber(value.v * 100, decimalsOf(numeric), numeric.includes(',')) + '%'
    }
    // Date / datetime / time.
    if (looksLikeDateTime(clean)) {
      const ms = excelSerialToUtcMs(value.v)
      if (!Number.isFinite(ms)) return raw
      const out = formatDateTime(ms, clean)
      return out === '' ? raw : out
    }
    // Currency prefix (¥/$/€/£) and/or thousands separators.
    const symMatch = clean.match(/[¥$€£]/)
    const sym = symMatch ? symMatch[0] : ''
    const numeric = clean.replace(/[¥$€£\s]/g, '')
    if (!/[0#?.,]/.test(numeric)) return raw
    const grouped = numeric.includes(',')
    const text = formatNumber(value.v, decimalsOf(numeric), grouped)
    if (sym === '') return text
    return value.v < 0 ? '-' + sym + text.replace(/^-/, '') : sym + text
  } catch {
    return raw
  }
}
