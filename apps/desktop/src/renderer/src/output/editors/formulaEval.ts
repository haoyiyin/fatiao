// Pure spreadsheet formula engine — tokenizer → Pratt parser → evaluator
// No DOM, no fs, no React, no imports. Row/col are 0-indexed everywhere.

// ponytail: built-in function registry limited to SUM/IF in this slice; full ~40-function library lands in follow-up slice, upgrade when function library slice adds.

export type EvalErrorCode = '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#N/A' | '#NUM!' | '#CYCLE!'
export type CellValueLike =
  | { t: 's'; v: string }
  | { t: 'n'; v: number }
  | { t: 'b'; v: boolean }
  | { t: 'e'; code: EvalErrorCode }
// ponytail: internal blank sentinel is intentionally NOT part of CellValueLike; upgrade to export Blank when caller needs explicit blank type.
type InternalBlank = { t: 'blank' }
type InternalCell = CellValueLike | InternalBlank

// ponytail: MAX_RANGE_CELLS caps synchronous range materialisation inside useMemo; largest value before ~456k-cell allocation. 50k (~50 full rows of 1k cols, or 264×190) prevents UI jank while covering ordinary sheets. Upgrade when virtualised/lazy range iteration lands.
export const MAX_RANGE_CELLS = 50_000

export interface EvalHost {
  sheetNames(): string[]
  getCell(sheet: string, row: number, col: number): CellValueLike | undefined
}

function resolveSheetCaseInsensitive(requested: string | undefined, sheetNames: string[]): string | undefined {
  if (requested === undefined) return undefined
  const lc = requested.toLowerCase()
  return sheetNames.find(n => n.toLowerCase() === lc)
}

// ── col ↔ index ───────────────────────────────────────────────────────────────
export function colToIndex(letters: string): number {
  const s = letters.trim().toUpperCase()
  let n = 0
  for (let i = 0; i < s.length; i++) n = n * 26 + (s.charCodeAt(i) - 64)
  return n - 1
}

export function indexToCol(index: number): string {
  let n = index
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

// ── parseA1 ─────────────────────────────────────────────────────────────────
function parseRefPart(raw: string): { row: number; col: number; absRow: boolean; absCol: boolean } | null {
  const m = raw.match(/^(\$)?([A-Za-z]+)(\$)?(\d+)$/)
  if (!m) return null
  const absCol = !!m[1]
  const colLetters = m[2]
  const absRow = !!m[3]
  const rowDigits = m[4]
  const col = colToIndex(colLetters)
  const row = parseInt(rowDigits, 10) - 1
  if (row < 0 || col < 0) return null
  return { row, col, absRow, absCol }
}

export function parseA1(
  ref: string,
  _host?: Pick<EvalHost, 'sheetNames'>,
): { sheet?: string; row: number; col: number; absRow: boolean; absCol: boolean } | null {
  const raw = ref.trim()
  if (!raw) return null
  let sheet: string | undefined
  let cellPart: string
  if (raw[0] === "'") {
    let i = 1
    let inner = ''
    let closed = false
    while (i < raw.length) {
      if (raw[i] === "'") {
        if (raw[i + 1] === "'") { inner += "'"; i += 2; continue }
        else { i++; closed = true; break }
      } else { inner += raw[i++]; }
    }
    if (!closed) return null
    if (i >= raw.length || raw[i] !== '!') return null
    sheet = inner
    cellPart = raw.slice(i + 1)
  } else {
    const bang = raw.indexOf('!')
    if (bang !== -1) {
      sheet = raw.slice(0, bang)
      cellPart = raw.slice(bang + 1)
      if (!sheet) return null
    } else {
      cellPart = raw
    }
  }
  const p = parseRefPart(cellPart)
  if (!p) return null
  return sheet !== undefined ? { sheet, ...p } : { ...p }
}

// ── tokenizer ───────────────────────────────────────────────────────────────
type Tok =
  | { type: 'number'; value: number }
  | { type: 'string'; value: string }
  | { type: 'ident'; value: string }
  | { type: 'ref'; sheet?: string; row: number; col: number; absRow: boolean; absCol: boolean; raw: string }
  | { type: 'op'; value: string }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'comma' }
  | { type: 'colon' }
  | { type: 'percent' }
  | { type: 'eof' }

function tokenize(src: string): Tok[] {
  const out: Tok[] = []
  let pos = 0
  const isSpace = (c: string) => /\s/.test(c)
  while (pos < src.length) {
    const ch = src[pos]
    if (isSpace(ch)) { pos++; continue }
    // quoted sheet ! ref
    let m: RegExpMatchArray | null
    // quoted sheet
    m = src.slice(pos).match(/^'((?:[^']|'')*)'!(\$?[A-Za-z]+\$?\d+)/)
    if (m) {
      const inner = m[1].replace(/''/g, "'")
      const refPart = m[2]
      const p = parseRefPart(refPart)
      if (p) {
        out.push({ type: 'ref', sheet: inner, row: p.row, col: p.col, absRow: p.absRow, absCol: p.absCol, raw: m[0] })
        pos += m[0].length
        continue
      }
    }
    // unquoted sheet!ref — restrict sheet chars to avoid swallowing operators
    {
      const bang = src.slice(pos).indexOf('!')
      if (bang !== -1) {
        const candSheet = src.slice(pos, pos + bang)
        if (/^[A-Za-z_][A-Za-z0-9_\.]*$/.test(candSheet) && !/\$/.test(candSheet)) {
          const afterBang = src.slice(pos + bang + 1)
          m = afterBang.match(/^\$?[A-Za-z]+\$?\d+/)
          if (m) {
            const p = parseRefPart(m[0])
            if (p) {
              out.push({ type: 'ref', sheet: candSheet, row: p.row, col: p.col, absRow: p.absRow, absCol: p.absCol, raw: candSheet + '!' + m[0] })
              pos += candSheet.length + 1 + m[0].length
              continue
            }
          }
        }
      }
    }
    // plain ref
    m = src.slice(pos).match(/^\$?[A-Za-z]+\$?\d+/)
    if (m) {
      const raw = m[0]
      const p = parseRefPart(raw)
      if (p) {
        // verify next char isn't alphanum that would make it part of longer ident (e.g., FOO); but ref needs digits, FOO has no digits so already not match
        out.push({ type: 'ref', row: p.row, col: p.col, absRow: p.absRow, absCol: p.absCol, raw })
        pos += raw.length
        continue
      }
    }
    // number
    m = src.slice(pos).match(/^(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?/)
    if (m) {
      out.push({ type: 'number', value: parseFloat(m[0]) })
      pos += m[0].length
      continue
    }
    // string
    if (ch === '"') {
      pos++
      let buf = ''
      while (pos < src.length) {
        if (src[pos] === '"') {
          if (src[pos + 1] === '"') { buf += '"'; pos += 2 }
          else { pos++; break }
        } else { buf += src[pos++]; }
      }
      out.push({ type: 'string', value: buf })
      continue
    }
    // ident
    m = src.slice(pos).match(/^[A-Za-z_][A-Za-z0-9_]*/)
    if (m) {
      out.push({ type: 'ident', value: m[0] })
      pos += m[0].length
      continue
    }
    // two-char ops
    const two = src.slice(pos, pos + 2)
    if (two === '<>' || two === '<=' || two === '>=') {
      out.push({ type: 'op', value: two })
      pos += 2
      continue
    }
    if ('+-*/^&=<>'.includes(ch)) {
      out.push({ type: 'op', value: ch })
      pos++
      continue
    }
    if (ch === '(') { out.push({ type: 'lparen' }); pos++; continue }
    if (ch === ')') { out.push({ type: 'rparen' }); pos++; continue }
    if (ch === ',') { out.push({ type: 'comma' }); pos++; continue }
    if (ch === ':') { out.push({ type: 'colon' }); pos++; continue }
    if (ch === '%') { out.push({ type: 'percent' }); pos++; continue }
    // unknown char — skip to avoid infinite loop, emit as op that will error later
    pos++
    out.push({ type: 'op', value: ch })
  }
  out.push({ type: 'eof' })
  return out
}

// ── parser ──────────────────────────────────────────────────────────────────
type Expr =
  | { type: 'lit'; value: string | number | boolean; litType: 's' | 'n' | 'b' }
  | { type: 'ref'; sheet?: string; row: number; col: number; absRow: boolean; absCol: boolean }
  | { type: 'range'; start: Expr & { type: 'ref' }; end: Expr & { type: 'ref' } }
  | { type: 'unary'; op: '+' | '-'; expr: Expr }
  | { type: 'postfix'; op: '%'; expr: Expr }
  | { type: 'binary'; op: string; left: Expr; right: Expr }
  | { type: 'call'; name: string; args: Expr[] }
  | { type: 'name'; name: string }
  | { type: 'error'; code: EvalErrorCode }

const BP_COMPARE = 1
const BP_CONCAT = 2
const BP_ADD = 3
const BP_MUL = 4
const BP_UNARY = 5
const BP_EXP = 6
const BP_PERCENT = 7
const BP_RANGE = 9

function lbpOf(t: Tok): number {
  if (t.type === 'op') {
    const v = (t as { type: 'op'; value: string }).value
    if (['=', '<>', '<=', '>=', '<', '>'].includes(v)) return BP_COMPARE
    if (v === '&') return BP_CONCAT
    if (v === '+' || v === '-') return BP_ADD
    if (v === '*' || v === '/') return BP_MUL
    if (v === '^') return BP_EXP
  }
  if (t.type === 'colon') return BP_RANGE
  if (t.type === 'percent') return BP_PERCENT
  return 0
}

function parseTokens(toks: Tok[]): Expr {
  let pos = 0
  const peek = (): Tok => toks[pos] ?? { type: 'eof' }
  const consume = (): Tok => toks[pos++] ?? { type: 'eof' }

  function parseExpr(minBP: number): Expr {
    let left = nud()
    while (true) {
      const t = peek()
      if (!t || t.type === 'eof' || t.type === 'rparen' || t.type === 'comma') break
      const lbp = lbpOf(t)
      if (lbp <= minBP) break
      consume()
      if (t.type === 'percent') {
        left = { type: 'postfix', op: '%', expr: left }
        continue
      }
      if (t.type === 'colon') {
        const rt = peek()
        if (!rt || rt.type !== 'ref') {
          left = { type: 'error', code: '#REF!' }
          continue
        }
        const rTok = consume() as Tok & { type: 'ref' }
        if (left.type !== 'ref') {
          left = { type: 'error', code: '#REF!' }
          continue
        }
        const right: Expr & { type: 'ref' } = { type: 'ref', sheet: (rTok as unknown as { sheet?: string }).sheet, row: (rTok as unknown as { row: number }).row, col: (rTok as unknown as { col: number }).col, absRow: (rTok as unknown as { absRow: boolean }).absRow, absCol: (rTok as unknown as { absCol: boolean }).absCol }
        left = { type: 'range', start: left as Expr & { type: 'ref' }, end: right }
        continue
      }
      if (t.type === 'op') {
        const op = (t as { type: 'op'; value: string }).value
        const isRight = op === '^'
        const rbp = isRight ? lbp - 1 : lbp
        const right = parseExpr(rbp)
        left = { type: 'binary', op, left, right }
        continue
      }
      break
    }
    return left
  }

  function nud(): Expr {
    const tok = consume()
    switch (tok.type) {
      case 'number': return { type: 'lit', value: (tok as { value: number }).value, litType: 'n' }
      case 'string': return { type: 'lit', value: (tok as { value: string }).value, litType: 's' }
      case 'ref': {
        const r = tok as unknown as { sheet?: string; row: number; col: number; absRow: boolean; absCol: boolean }
        return { type: 'ref', sheet: r.sheet, row: r.row, col: r.col, absRow: r.absRow, absCol: r.absCol }
      }
      case 'ident': {
        const name = (tok as { value: string }).value
        if (name.toUpperCase() === 'TRUE') return { type: 'lit', value: true, litType: 'b' }
        if (name.toUpperCase() === 'FALSE') return { type: 'lit', value: false, litType: 'b' }
        if (peek().type === 'lparen') {
          consume()
          const args: Expr[] = []
          if (peek().type !== 'rparen' && peek().type !== 'eof') {
            while (true) {
              // trailing comma before ')' means omitted arg — Excel ignores it (e.g. SUM(1,) == 1)
              if (peek().type === 'comma') { consume(); if (peek().type === 'rparen' || peek().type === 'eof') break; else continue }
              args.push(parseExpr(0))
              if (peek().type === 'comma') {
                consume()
                if (peek().type === 'rparen' || peek().type === 'eof') break
                continue
              }
              break
            }
          }
          if (peek().type === 'rparen') consume()
          return { type: 'call', name: name.toUpperCase(), args }
        }
        return { type: 'name', name }
      }
      case 'lparen': {
        const e = parseExpr(0)
        if (peek().type === 'rparen') consume()
        return e
      }
      case 'op': {
        const v = (tok as { value: string }).value
        if (v === '+' || v === '-') {
          const right = parseExpr(BP_UNARY)
          return { type: 'unary', op: v as '+' | '-', expr: right }
        }
        return { type: 'error', code: '#VALUE!' }
      }
      case 'eof': return { type: 'error', code: '#VALUE!' }
      default: return { type: 'error', code: '#VALUE!' }
    }
  }

  const expr = parseExpr(0)
  return expr
}

// ── evaluation helpers ──────────────────────────────────────────────────────
type MatrixVal = { t: 'matrix'; data: InternalCell[][] }
type EvalVal = InternalCell | MatrixVal

function isError(v: EvalVal | unknown): boolean {
  return !!v && typeof v === 'object' && (v as CellValueLike).t === 'e'
}
function isMatrix(v: EvalVal | unknown): boolean {
  return !!v && typeof v === 'object' && (v as MatrixVal).t === 'matrix'
}
function isBlank(v: EvalVal | unknown): boolean {
  return !!v && typeof v === 'object' && (v as unknown as { t: string }).t === 'blank'
}

function toNumber(v: InternalCell): { n: number } | { err: EvalErrorCode } {
  if ((v as unknown as { t: string }).t === 'blank') return { n: 0 }
  if (v.t === 'n') return { n: v.v }
  if (v.t === 'b') return { n: v.v ? 1 : 0 }
  if (v.t === 's') {
    if (v.v.trim() === '') return { n: 0 }
    return { err: '#VALUE!' }
  }
  if (v.t === 'e') return { err: v.code }
  return { err: '#VALUE!' }
}
// ponytail: blank coerces to '' in concat, to 0 in arithmetic; split helpers keep concat vs arithmetic blank rules explicit, upgrade when locale-aware string coercion needed.
function toStringCoerce(v: InternalCell): { s: string } | { err: EvalErrorCode } {
  if ((v as unknown as { t: string }).t === 'blank') return { s: '' }
  if (v.t === 's') return { s: v.v }
  if (v.t === 'n') return { s: String(v.v) }
  if (v.t === 'b') return { s: v.v ? 'TRUE' : 'FALSE' }
  if (v.t === 'e') return { err: v.code }
  return { err: '#VALUE!' }
}
function compareVals(a: InternalCell, b: InternalCell): { c: number } | { err: EvalErrorCode } {
  const aIsBlank = (a as unknown as { t: string }).t === 'blank'
  const bIsBlank = (b as unknown as { t: string }).t === 'blank'
  if (aIsBlank && bIsBlank) return { c: 0 }
  if (aIsBlank || bIsBlank) {
    const other: CellValueLike = (aIsBlank ? (b as CellValueLike) : (a as CellValueLike))
    if (other.t === 'e') return { err: other.code }
    if (other.t === 's') {
      // blank equals "" and orders as ""
      const cmp = '' < other.v ? -1 : '' > other.v ? 1 : 0
      return { c: aIsBlank ? cmp : -cmp }
    }
    if (other.t === 'n') {
      const cmp = 0 < other.v ? -1 : 0 > other.v ? 1 : 0
      return { c: aIsBlank ? cmp : -cmp }
    }
    if (other.t === 'b') {
      const n = other.v ? 1 : 0
      const cmp = 0 < n ? -1 : 0 > n ? 1 : 0
      return { c: aIsBlank ? cmp : -cmp }
    }
  }
  const ab = a as CellValueLike
  const bb = b as CellValueLike
  if (ab.t === 'e') return { err: ab.code }
  if (bb.t === 'e') return { err: bb.code }
  if (ab.t === 'n' && bb.t === 'n') {
    if (ab.v < bb.v) return { c: -1 }
    if (ab.v > bb.v) return { c: 1 }
    return { c: 0 }
  }
  if (ab.t === 's' && bb.t === 's') {
    if (ab.v < bb.v) return { c: -1 }
    if (ab.v > bb.v) return { c: 1 }
    return { c: 0 }
  }
  if (ab.t === 'b' && bb.t === 'b') {
    if (ab.v === bb.v) return { c: 0 }
    return { c: ab.v ? 1 : -1 }
  }
  const sa = toStringCoerce(ab as CellValueLike)
  const sb = toStringCoerce(bb as CellValueLike)
  if ('err' in sa) return sa
  if ('err' in sb) return sb
  if (sa.s < sb.s) return { c: -1 }
  if (sa.s > sb.s) return { c: 1 }
  return { c: 0 }
}

// ── builtins ────────────────────────────────────────────────────────────────
function sumImpl(...args: unknown[]): number | CellValueLike {
  let sum = 0
  for (const a of args) {
    if (a && typeof a === 'object' && (a as MatrixVal).t === 'matrix') {
      const m = (a as MatrixVal).data
      for (const row of m) for (const cell of row) {
        if ((cell as unknown as { t: string }).t === 'blank') continue
        if (cell.t === 'e') return cell
        if (cell.t === 'n') sum += cell.v
        else if (cell.t === 'b') sum += cell.v ? 1 : 0
        // s ignored — ponytail: SUM ignores text (Excel compat), upgrade when strict #VALUE! wanted
      }
      continue
    }
    if (a && typeof a === 'object' && (a as unknown as { t: string }).t === 'blank') continue
    if (a && typeof a === 'object' && (a as CellValueLike).t === 'e') return a as CellValueLike
    if (a && typeof a === 'object' && (a as CellValueLike).t === 'n') { sum += (a as CellValueLike & { t: 'n' }).v; continue }
    if (a && typeof a === 'object' && (a as CellValueLike).t === 'b') { sum += (a as CellValueLike & { t: 'b' }).v ? 1 : 0; continue }
    if (a && typeof a === 'object' && (a as CellValueLike).t === 's') continue
    if (typeof a === 'number') { sum += a; continue }
    if (typeof a === 'boolean') { sum += a ? 1 : 0; continue }
  }
  return sum
}

function ifImpl(...args: unknown[]): unknown {
  const cond = args[0] as EvalVal | undefined
  const tVal = args[1] as EvalVal | undefined
  const fVal = args[2] as EvalVal | undefined
  if (cond && typeof cond === 'object' && (cond as CellValueLike).t === 'e') return cond
  let b = false
  if (!cond || (cond as unknown as { t: string }).t === 'blank') b = false
  else if ((cond as CellValueLike).t === 'b') b = (cond as CellValueLike & { t: 'b' }).v
  else if ((cond as CellValueLike).t === 'n') b = (cond as CellValueLike & { t: 'n' }).v !== 0
  else if ((cond as CellValueLike).t === 's') b = (cond as CellValueLike & { t: 's' }).v.length !== 0
  else b = !!cond
  const chosen = b ? tVal : fVal
  if (!chosen) return 0
  if (chosen && typeof chosen === 'object' && (chosen as MatrixVal).t === 'matrix') return { t: 'e', code: '#VALUE!' } as CellValueLike
  return chosen
}

// ── core eval ───────────────────────────────────────────────────────────────
function evaluateWithHost(
  src: string,
  host: EvalHost,
  activeSheet: string | undefined,
  functions: Record<string, (...args: unknown[]) => unknown>,
): CellValueLike {
  let s = src.trim()
  if (s.startsWith('=')) s = s.slice(1)
  if (s.trim() === '') return { t: 'n', v: 0 }
  const toks = tokenize(s)
  const ast = parseTokens(toks)

  function evalNode(node: Expr): EvalVal {
    switch (node.type) {
      case 'lit': {
        if (node.litType === 'n') return { t: 'n', v: node.value as number }
        if (node.litType === 's') return { t: 's', v: node.value as string }
        return { t: 'b', v: node.value as boolean }
      }
      case 'name': return { t: 'e', code: '#NAME?' }
      case 'error': return { t: 'e', code: node.code }
      case 'ref': {
        const rawSheet = node.sheet ?? activeSheet ?? host.sheetNames()[0]
        const names = host.sheetNames()
        const sheet = rawSheet !== undefined ? (resolveSheetCaseInsensitive(rawSheet, names) ?? null) : undefined
        if (!sheet) return { t: 'e', code: '#REF!' }
        const v = host.getCell(sheet, node.row, node.col)
        if (v === undefined) return { t: 'blank' } as unknown as CellValueLike
        return v
      }
      case 'range': {
        const rawSheet = node.start.sheet ?? activeSheet ?? host.sheetNames()[0]
        const rawEndSheet = node.end.sheet ?? rawSheet
        const names = host.sheetNames()
        const canonSheet = rawSheet !== undefined ? (resolveSheetCaseInsensitive(rawSheet, names) ?? null) : undefined
        const canonEndSheet = rawEndSheet !== undefined ? (resolveSheetCaseInsensitive(rawEndSheet, names) ?? null) : canonSheet
        if (!canonSheet || canonSheet !== canonEndSheet) return { t: 'e', code: '#REF!' }
        const r1 = Math.min(node.start.row, node.end.row)
        const r2 = Math.max(node.start.row, node.end.row)
        const c1 = Math.min(node.start.col, node.end.col)
        const c2 = Math.max(node.start.col, node.end.col)
        const cells = (r2 - r1 + 1) * (c2 - c1 + 1)
        if (cells > MAX_RANGE_CELLS) return { t: 'e', code: '#REF!' }
        const data: CellValueLike[][] = []
        for (let r = r1; r <= r2; r++) {
          const rowArr: CellValueLike[] = []
          for (let c = c1; c <= c2; c++) {
            const v = host.getCell(canonSheet, r, c)
            rowArr.push((v === undefined ? ({ t: 'blank' } as unknown as CellValueLike) : v))
          }
          data.push(rowArr)
        }
        return { t: 'matrix', data } as unknown as EvalVal
      }
      case 'unary': {
        const v = evalNode(node.expr)
        if (isError(v)) return v as CellValueLike
        if (isMatrix(v)) return { t: 'e', code: '#VALUE!' }
        const cv = v as CellValueLike
        const n = toNumber(cv)
        if ('err' in n) return { t: 'e', code: n.err }
        return { t: 'n', v: node.op === '+' ? +n.n : -n.n }
      }
      case 'postfix': {
        const v = evalNode(node.expr)
        if (isError(v)) return v as CellValueLike
        if (isMatrix(v)) return { t: 'e', code: '#VALUE!' }
        const n = toNumber(v as CellValueLike)
        if ('err' in n) return { t: 'e', code: n.err }
        return { t: 'n', v: n.n / 100 }
      }
      case 'binary': {
        const l = evalNode(node.left)
        if (isError(l)) return l as CellValueLike
        const r = evalNode(node.right)
        if (isError(r)) return r as CellValueLike
        if (isMatrix(l) || isMatrix(r)) return { t: 'e', code: '#VALUE!' }
        const op = node.op
        if (op === '&') {
          const ls = toStringCoerce(l as InternalCell)
          if ('err' in ls) return { t: 'e', code: ls.err }
          const rs = toStringCoerce(r as InternalCell)
          if ('err' in rs) return { t: 'e', code: rs.err }
          return { t: 's', v: ls.s + rs.s }
        }
        if (['=', '<>', '<=', '>=', '<', '>'].includes(op)) {
          const cmp = compareVals(l as InternalCell, r as CellValueLike)
          if ('err' in cmp) return { t: 'e', code: cmp.err }
          let b = false
          switch (op) {
            case '=': b = cmp.c === 0; break
            case '<>': b = cmp.c !== 0; break
            case '<': b = cmp.c < 0; break
            case '>': b = cmp.c > 0; break
            case '<=': b = cmp.c <= 0; break
            case '>=': b = cmp.c >= 0; break
          }
          return { t: 'b', v: b }
        }
        const ln = toNumber(l as CellValueLike)
        if ('err' in ln) return { t: 'e', code: ln.err }
        const rn = toNumber(r as CellValueLike)
        if ('err' in rn) return { t: 'e', code: rn.err }
        let res: number
        switch (op) {
          case '+': res = ln.n + rn.n; break
          case '-': res = ln.n - rn.n; break
          case '*': res = ln.n * rn.n; break
          case '/':
            if (rn.n === 0) return { t: 'e', code: '#DIV/0!' }
            res = ln.n / rn.n; break
          case '^': {
            res = Math.pow(ln.n, rn.n)
            if (Number.isNaN(res)) return { t: 'e', code: '#NUM!' }
            if (!Number.isFinite(res) && Number.isFinite(ln.n) && Number.isFinite(rn.n)) return { t: 'e', code: '#NUM!' }
            break
          }
          default: return { t: 'e', code: '#VALUE!' }
        }
        if (!Number.isFinite(res)) {
          // overflow outside ^ already handled; for other ops, infinite is #NUM!
          if (!Number.isFinite(res)) return { t: 'e', code: '#NUM!' }
        }
        return { t: 'n', v: res }
      }
      case 'call': {
        const builtins: Record<string, (...args: unknown[]) => unknown> = {
          SUM: sumImpl,
          IF: ifImpl,
        }
        const nameUp = node.name.toUpperCase()
        let fn: ((...args: unknown[]) => unknown) | undefined
        {
          const found = Object.keys(functions).find(k => k.toUpperCase() === nameUp)
          if (found) fn = functions[found]
          else fn = (builtins as Record<string, (...args: unknown[]) => unknown>)[nameUp]
        }
        if (!fn) return { t: 'e', code: '#NAME?' }
        const swallowErrors = nameUp === 'IF' || nameUp === 'IFERROR'
        const argVals: unknown[] = []
        for (const a of node.args) {
          const v = evalNode(a)
          if (!swallowErrors && isError(v)) return v as CellValueLike
          argVals.push(v)
        }
        try {
          const out = fn(...argVals)
          if (out && typeof out === 'object' && 't' in (out as Record<string, unknown>)) {
            const cv = out as CellValueLike
            // normalize blank sentinel to 0
            if ((cv as unknown as { t: string }).t === 'blank') return { t: 'n', v: 0 }
            return cv
          }
          if (typeof out === 'number') {
            if (!Number.isFinite(out)) return { t: 'e', code: '#NUM!' }
            return { t: 'n', v: out }
          }
          if (typeof out === 'string') return { t: 's', v: out }
          if (typeof out === 'boolean') return { t: 'b', v: out }
          if (out == null) return { t: 'n', v: 0 }
          return { t: 'e', code: '#VALUE!' }
        } catch {
          return { t: 'e', code: '#VALUE!' }
        }
      }
    }
  }

  const res = evalNode(ast)
  if (isMatrix(res)) return { t: 'e', code: '#VALUE!' }
  if (isBlank(res)) return { t: 'n', v: 0 }
  return res as CellValueLike
}

// ── public API ──────────────────────────────────────────────────────────────
export function createEvalContext(
  host: EvalHost,
  opts?: { functions?: Record<string, (...args: unknown[]) => unknown> },
): { evaluateCell(sheet: string, row: number, col: number): CellValueLike; evaluateFormula(src: string): CellValueLike } {
  const cache = new Map<string, CellValueLike>()
  const inFlight = new Set<string>()
  const fns = opts?.functions ?? {}
  const defaultSheet = host.sheetNames()[0]

  function keyOf(sheet: string, row: number, col: number): string { return sheet + '\x00' + row + '\x00' + col }

  function evaluateCell(sheet: string, row: number, col: number): CellValueLike {
    const k = keyOf(sheet, row, col)
    if (inFlight.has(k)) return { t: 'e', code: '#CYCLE!' }
    if (cache.has(k)) return cache.get(k)!
    inFlight.add(k)
    try {
      const raw = host.getCell(sheet, row, col)
      if (raw === undefined) {
        const res = { t: 'blank' } as unknown as CellValueLike
        cache.set(k, res)
        return res
      }
      if (raw.t === 's' && raw.v.startsWith('=')) {
        const res = evaluateFormulaImpl(raw.v, sheet)
        cache.set(k, res)
        return res
      }
      if (raw.t === 'e') { cache.set(k, raw); return raw }
      cache.set(k, raw)
      return raw
    } finally {
      inFlight.delete(k)
    }
  }

  function evaluateFormulaImpl(src: string, explicitActive?: string): CellValueLike {
    const active = explicitActive ?? defaultSheet
    const proxy: EvalHost = { sheetNames: host.sheetNames, getCell: (s, r, c) => evaluateCell(s, r, c) }
    return evaluateWithHost(src, proxy, active, fns)
  }

  function evaluateFormula(src: string): CellValueLike {
    return evaluateFormulaImpl(src)
  }

  return { evaluateCell, evaluateFormula }
}

export function evaluateFormula(
  src: string,
  host: EvalHost,
  opts?: { functions?: Record<string, (...args: unknown[]) => unknown> },
): CellValueLike {
  const ctx = createEvalContext(host, opts ? { functions: opts.functions } : undefined)
  return ctx.evaluateFormula(src)
}
