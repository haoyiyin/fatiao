/**
 * A1-style reference parsing / serializing and formula rewriting for structural sheet edits.
 *
 * Pure and dependency-free: no imports, no DOM, no renderer state. Safe to call from
 * SheetEditor.tsx's insertRow / deleteRow / insertCol / deleteCol paths and from tests.
 *
 * Indices are 0-based everywhere in this module (row 0 === row "1", col 0 === column "A"),
 * which matches how SheetTab.cells stores row/col.
 */

/** The error token Excel substitutes when a reference can no longer be resolved. */
export const REF_ERROR = '#REF!'

export type A1ShiftKind = 'insertRow' | 'deleteRow' | 'insertCol' | 'deleteCol'

export interface A1ShiftOp {
  kind: A1ShiftKind
  /** 0-based row (insertRow/deleteRow) or column (insertCol/deleteCol) index the edit starts at. */
  at: number
  /** Number of rows/columns inserted or deleted. Defaults to 1. */
  count?: number
}

/** One corner of a reference. `colAbs` / `rowAbs` are the `$` markers. */
export interface A1Pos {
  col: number
  row: number
  colAbs: boolean
  rowAbs: boolean
}

export interface A1Ref {
  /** Decoded sheet name (quotes removed, `''` unescaped). Undefined === reference into the current sheet. */
  sheet?: string
  /** The original sheet prefix verbatim (`Sheet2!` or `'My Sheet'!`) so serialization can be the identity. */
  sheetRaw?: string
  start: A1Pos
  /** Present when the reference is a range (`A1:B2`). May be "before" start for reversed ranges (`B2:A1`). */
  end?: A1Pos
  /** The exact source text this ref was parsed from, when it was parsed from text. */
  raw?: string
}

// Grammar: optional sheet prefix (`Sheet2!` or `'My Sheet'!` with '' escaping), then a cell
// (`$?COL$?ROW`), then an optional `:` + second cell for ranges.
const REF_SOURCE =
  "(?:(?:'((?:[^']|'')*)'|([A-Za-z_][A-Za-z0-9_.]*))!)?(\\$?)([A-Za-z]{1,3})(\\$?)([0-9]{1,7})(?::(\\$?)([A-Za-z]{1,3})(\\$?)([0-9]{1,7}))?"

const REF_SCAN_RE = new RegExp(REF_SOURCE, 'g')
const REF_FULL_RE = new RegExp('^' + REF_SOURCE + '$')

const IDENT_OR_DOLLAR = /[A-Za-z0-9_.$!]/

/** 0 -> A, 25 -> Z, 26 -> AA, 16383 -> XFD. */
export function columnName(col: number): string {
  let n = col
  let out = ''
  while (n >= 0) {
    out = String.fromCharCode(65 + (n % 26)) + out
    n = Math.floor(n / 26) - 1
  }
  return out
}

/** A -> 0, Z -> 25, AA -> 26. Returns -1 when the text is not a column name. */
export function columnIndex(text: string): number {
  let n = 0
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (c >= 65 && c <= 90) n = n * 26 + (c - 64)
    else if (c >= 97 && c <= 122) n = n * 26 + (c - 96)
    else return -1
  }
  return n - 1
}

function quoteSheetName(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : "'" + name.replace(/'/g, "''") + "'"
}

export function formatA1Pos(pos: A1Pos): string {
  return (pos.colAbs ? '$' : '') + columnName(pos.col) + (pos.rowAbs ? '$' : '') + String(pos.row + 1)
}

export function formatA1Ref(ref: A1Ref): string {
  const prefix = ref.sheetRaw ?? (ref.sheet === undefined ? '' : quoteSheetName(ref.sheet) + '!')
  return prefix + formatA1Pos(ref.start) + (ref.end ? ':' + formatA1Pos(ref.end) : '')
}

function posFrom(cAbs: string | undefined, c: string, rAbs: string | undefined, r: string): A1Pos | null {
  const col = columnIndex(c)
  const row = Number(r) - 1
  if (col < 0 || !Number.isInteger(row) || row < 0) return null
  return { col, row, colAbs: cAbs === '$', rowAbs: rAbs === '$' }
}

export function parseA1Pos(text: string): A1Pos | null {
  return parseA1Ref(text)?.start ?? null
}

/** Parse one whole reference (`A1`, `$A$1`, `A1:B2`, `Sheet2!A1`, `'My Sheet'!A1:B2`). Null when not a reference. */
export function parseA1Ref(text: string): A1Ref | null {
  const m = REF_FULL_RE.exec(text)
  if (!m) return null
  const [, quotedSheet, bareSheet, c1Abs, c1, r1Abs, r1, c2Abs, c2, r2Abs, r2] = m
  const start = posFrom(c1Abs, c1 ?? '', r1Abs, r1 ?? '')
  if (!start) return null
  const end = c2 === undefined ? undefined : posFrom(c2Abs, c2, r2Abs, r2 ?? '')
  if (c2 !== undefined && !end) return null
  const sheet = quotedSheet !== undefined ? quotedSheet.replace(/''/g, "'") : bareSheet
  const ref: A1Ref = { start, raw: text }
  if (sheet !== undefined) {
    ref.sheet = sheet
    // Keep the original prefix verbatim (quoting, '' escapes and the `!`) so that parse -> serialize
    // is the identity for `Sheet2!A1` and `'My Sheet'!A1` alike.
    const prefixLen = quotedSheet !== undefined ? quotedSheet.length + 3 : sheet.length + 1
    ref.sheetRaw = text.slice(0, prefixLen)
  }
  if (end) ref.end = end
  return ref
}

function normalizeOp(op: A1ShiftOp): { insert: boolean; rowAxis: boolean; at: number; count: number } {
  return {
    insert: op.kind === 'insertRow' || op.kind === 'insertCol',
    rowAxis: op.kind === 'insertRow' || op.kind === 'deleteRow',
    at: Math.max(0, Math.floor(op.at)),
    count: Math.max(1, Math.floor(op.count ?? 1)),
  }
}

/**
 * Shift one axis coordinate of a *standalone* reference. Returns null when the cell itself
 * was deleted (caller renders `#REF!`).
 */
function shiftSingle(p: number, at: number, count: number, insert: boolean): number | null {
  // Excel moves the reference when the *cell it points at* physically moved. A `$` anchor only
  // pins a coordinate while copy-filling a formula; it does NOT pin it across an insert/delete on
  // the sheet, so `$A$1` becomes `$A$2` after inserting row 1. Do not "fix" this back to
  // "absolute means frozen" — that is not what Excel does.
  if (insert) return p >= at ? p + count : p
  const last = at + count - 1
  if (p > last) return p - count
  if (p < at) return p
  return null
}

/**
 * Shift one axis of a *range* (`lo`/`hi` are the sorted endpoints). Ranges never become `#REF!`
 * just because an endpoint row was deleted — Excel clamps the endpoint onto the next surviving
 * row and shrinks the range instead. Null only when every row/column of the range was deleted.
 */
function shiftRange(
  lo: number,
  hi: number,
  at: number,
  count: number,
  insert: boolean,
): { lo: number; hi: number } | null {
  if (insert) return { lo: lo >= at ? lo + count : lo, hi: hi >= at ? hi + count : hi }
  const last = at + count - 1
  const overlap = Math.max(0, Math.min(hi, last) - Math.max(lo, at) + 1)
  if (hi - lo + 1 - overlap <= 0) return null
  // Lower endpoint: first surviving position at or after it — a deleted `lo` collapses onto `at`,
  // which is where the old row `last + 1` now lives. Upper endpoint: last surviving position at or
  // before it — a deleted `hi` collapses onto `at - 1`, NOT onto `at`, because the row that slid
  // into `at` is outside the original range and must not be swallowed by the shrunken one.
  const mapLo = (p: number): number => (p > last ? p - count : p >= at ? at : p)
  const mapHi = (p: number): number => (p < at ? p : p <= last ? at - 1 : p - count)
  return { lo: mapLo(lo), hi: mapHi(hi) }
}

function shiftedPosOnAxis(
  pos: A1Pos,
  other: A1Pos,
  isLow: boolean,
  single: boolean,
  op: ReturnType<typeof normalizeOp>,
): A1Pos | null {
  const a = op.rowAxis ? 'row' : 'col'
  let shifted: number | null
  if (single) {
    shifted = shiftSingle(pos[a], op.at, op.count, op.insert)
  } else {
    const lo = Math.min(pos[a], other[a])
    const hi = Math.max(pos[a], other[a])
    const r = shiftRange(lo, hi, op.at, op.count, op.insert)
    shifted = r ? (isLow ? r.lo : r.hi) : null
  }
  if (shifted === null) return null
  const out: A1Pos = { col: pos.col, row: pos.row, colAbs: pos.colAbs, rowAbs: pos.rowAbs }
  out[a] = shifted
  return out
}

/**
 * Rewrite one reference for a structural edit. Returns null when the reference is destroyed
 * (render as `#REF!`). Cross-sheet references are returned untouched — see the ponytail below.
 */
export function shiftA1Ref(ref: A1Ref, op: A1ShiftOp): A1Ref | null {
  // ponytail: a prefixed reference (`Sheet2!A1`) addresses a layout this function knows nothing
  // about, so it is passed through byte-for-byte rather than guessed at. Excel only rewrites the
  // sheet being edited; matching that would require the whole workbook, not one formula string.
  if (ref.sheet !== undefined) return ref
  const n = normalizeOp(op)
  if (!ref.end) {
    const start = shiftedPosOnAxis(ref.start, ref.start, true, true, n)
    return start ? { ...ref, start, raw: undefined } : null
  }
  const startIsLow = ref.start[n.rowAxis ? 'row' : 'col'] <= ref.end[n.rowAxis ? 'row' : 'col']
  const start = shiftedPosOnAxis(ref.start, ref.end, startIsLow, false, n)
  const end = shiftedPosOnAxis(ref.end, ref.start, !startIsLow, false, n)
  if (!start || !end) return null
  return { ...ref, start, end, raw: undefined }
}

/**
 * Rewrite every A1 reference in a formula for an insert/delete of rows or columns.
 * Everything that is not a reference — operators, parens, commas, whitespace, function names and
 * the contents of double-quoted string literals — is copied through byte-for-byte.
 */
export function shiftFormula(formula: string, op: A1ShiftOp): string {
  let out = ''
  let i = 0
  while (i < formula.length) {
    const ch = formula.charAt(i)

    // String literals: copy verbatim, `""` is an escaped quote.
    if (ch === '"') {
      let j = i + 1
      while (j < formula.length) {
        if (formula.charAt(j) === '"') {
          if (formula.charAt(j + 1) === '"') {
            j += 2
            continue
          }
          j++
          break
        }
        j++
      }
      out += formula.slice(i, j)
      i = j
      continue
    }

    // An existing #REF! is already an error token; leave it alone.
    if (formula.startsWith(REF_ERROR, i)) {
      out += REF_ERROR
      i += REF_ERROR.length
      continue
    }

    const prev = i === 0 ? '' : formula.charAt(i - 1)
    if (!IDENT_OR_DOLLAR.test(prev)) {
      REF_SCAN_RE.lastIndex = 0
      const m = REF_SCAN_RE.exec(formula.slice(i))
      if (m && m.index === 0) {
        const after = formula.charAt(i + m[0].length)
        // `(` or an identifier character after the match means we are looking at something that is
        // not a reference — e.g. LOG10( or a longer name.
        if (!(after === '(' || IDENT_OR_DOLLAR.test(after))) {
          const ref = parseA1Ref(m[0])
          if (ref) {
            const shifted = shiftA1Ref(ref, op)
            out += shifted ? formatA1Ref(shifted) : REF_ERROR
            i += m[0].length
            continue
          }
        }
      }
    }

    out += ch
    i++
  }
  return out
}

// ponytail: deliberately out of scope, all passed through unchanged or unparsed —
//   * R1C1 notation (R[1]C, R1C1)
//   * structured / table references (Table1[[#Headers],[Col]])
//   * defined names and named ranges (MyRange, including local-sheet names Sheet1!MyName)
//   * 3-D references (Sheet1:Sheet3!A1 — parsed as the trailing sheet and therefore abstained)
//   * external workbook references ([Book1.xlsx]Sheet1!A1)
//   * full-column / full-row references (A:A, 1:1)
//   * anything in another sheet's coordinate space (cross-sheet refs above)
