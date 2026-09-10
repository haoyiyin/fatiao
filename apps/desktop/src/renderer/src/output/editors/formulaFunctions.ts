// ponytail: full spreadsheet function library (35 fns: aggregates+math+logic+conditional+text+lookup+date); remaining gaps are deliberate ceilings noted inline — upgrade when exhaustive compliance needed.
export type EvalErrorCode = '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#N/A' | '#NUM!' | '#CYCLE!'
type CellVal = { t: 's'; v: string } | { t: 'n'; v: number } | { t: 'b'; v: boolean } | { t: 'e'; code: EvalErrorCode } | { t: 'blank' }
type MatrixVal = { t: 'matrix'; data: CellVal[][] }
export type FormulaFn = (...args: unknown[]) => unknown
// ponytail: engine distinguishes range vs scalar via matrix (range) vs CellVal/primitive (scalar); ranges ignore text/booleans, scalars coerce booleans (upgrade when locale text-to-number coercion for scalars needed).

function isError(v: unknown): boolean { return !!v && typeof v === 'object' && (v as CellVal).t === 'e' }
function isMatrix(v: unknown): boolean { return !!v && typeof v === 'object' && (v as MatrixVal).t === 'matrix' }
function isBlank(v: unknown): boolean { return !!v && typeof v === 'object' && (v as CellVal).t === 'blank' }
function err(code: EvalErrorCode): CellVal { return { t: 'e', code } }

function scalarNum(v: unknown): { n: number } | { code: EvalErrorCode } {
  if (v == null) return { n: 0 }
  if (typeof v === 'number') { if (!Number.isFinite(v)) return { code: '#NUM!' }; return { n: v } }
  if (typeof v === 'boolean') return { n: v ? 1 : 0 }
  if (typeof v === 'string') return { code: '#VALUE!' }
  if (isBlank(v)) return { n: 0 }
  if (isError(v)) return { code: (v as CellVal & { t: 'e' }).code }
  if (isMatrix(v)) return { code: '#VALUE!' }
  const c = v as CellVal
  if (c.t === 'n') { if (!Number.isFinite(c.v)) return { code: '#NUM!' }; return { n: c.v } }
  if (c.t === 'b') return { n: c.v ? 1 : 0 }
  if (c.t === 's') return { code: '#VALUE!' }
  // blank already handled
  return { code: '#VALUE!' }
}

function coerceBool(v: unknown): { b: boolean } | { code: EvalErrorCode } {
  if (isError(v)) return { code: (v as CellVal & { t: 'e' }).code }
  if (isMatrix(v)) return { code: '#VALUE!' }
  if (isBlank(v)) return { b: false }
  if (typeof v === 'boolean') return { b: v }
  if (typeof v === 'number') return { b: v !== 0 }
  if (typeof v === 'string') return { code: '#VALUE!' }
  const c = v as CellVal
  if (c.t === 'b') return { b: c.v }
  if (c.t === 'n') return { b: c.v !== 0 }
  if (c.t === 's') return { code: '#VALUE!' }
  return { code: '#VALUE!' }
}

// flatten numeric values for aggregates; returns error CellVal if matrix contains error or if a scalar error arg was passed
function collectNumbers(args: unknown[]): { nums: number[] } | { err: CellVal } {
  const nums: number[] = []
  for (const a of args) {
    if (isMatrix(a)) {
      const m = (a as MatrixVal).data
      for (const row of m) for (const cell of row) {
        if (isBlank(cell)) continue
        if ((cell as CellVal).t === 'e') return { err: cell as CellVal }
        if (cell.t === 'n') nums.push(cell.v)
        // ponytail: ignore s/b inside matrix (Excel range rule); scalar booleans coerced below, upgrade when text→number coercion for scalars needed
      }
      continue
    }
    if (isBlank(a)) continue
    if (isError(a)) return { err: a as CellVal }
    if (typeof a === 'number') { if (!Number.isFinite(a)) return { err: err('#NUM!') }; nums.push(a); continue }
    if (typeof a === 'boolean') { nums.push(a ? 1 : 0); continue }
    if (typeof a === 'string') continue
    const c = a as CellVal
    if (!c || typeof (c as CellVal).t !== 'string') continue
    if (c.t === 'n') nums.push(c.v)
    else if (c.t === 'b') nums.push(c.v ? 1 : 0)
    // s ignored (ponytail: text scalars ignored, upgrade when locale coercion needed)
  }
  return { nums }
}

function SUM(...args: unknown[]): unknown {
  let sum = 0
  for (const a of args) {
    if (isMatrix(a)) {
      const m = (a as MatrixVal).data
      for (const row of m) for (const cell of row) {
        if (isBlank(cell)) continue
        if (cell.t === 'e') return cell
        if (cell.t === 'n') sum += cell.v
      }
      continue
    }
    if (isBlank(a)) continue
    if (isError(a)) return a as CellVal
    if (typeof a === 'number') { sum += a; continue }
    if (typeof a === 'boolean') { sum += a ? 1 : 0; continue }
    if (typeof a === 'string') continue
    const c = a as CellVal
    if (c.t === 'n') sum += c.v
    else if (c.t === 'b') sum += c.v ? 1 : 0
  }
  if (!Number.isFinite(sum)) return err('#NUM!')
  return sum
}
function AVERAGE(...args: unknown[]): unknown {
  const r = collectNumbers(args)
  if ('err' in r) return r.err
  if (r.nums.length === 0) return err('#DIV/0!')
  let s = 0; for (const n of r.nums) s += n
  const v = s / r.nums.length
  if (!Number.isFinite(v)) return err('#NUM!')
  return v
}
function MIN(...args: unknown[]): unknown {
  const r = collectNumbers(args)
  if ('err' in r) return r.err
  if (r.nums.length === 0) return 0
  return Math.min(...r.nums)
}
function MAX(...args: unknown[]): unknown {
  const r = collectNumbers(args)
  if ('err' in r) return r.err
  if (r.nums.length === 0) return 0
  return Math.max(...r.nums)
}
function COUNT(...args: unknown[]): unknown {
  const r = collectNumbers(args)
  if ('err' in r) return r.err
  return r.nums.length
}
function COUNTA(...args: unknown[]): unknown {
  let c = 0
  for (const a of args) {
    if (isMatrix(a)) {
      const m = (a as MatrixVal).data
      for (const row of m) for (const cell of row) {
        if (isBlank(cell)) continue
        if (cell.t === 'e') return cell
        c++
      }
      continue
    }
    if (isBlank(a)) continue
    if (isError(a)) return a as CellVal
    // any non-blank scalar counts
    if (a != null && typeof a === 'object' && 't' in (a as Record<string, unknown>)) {
      c++
    } else if (typeof a === 'number' || typeof a === 'boolean' || typeof a === 'string') c++
    else c++
  }
  return c
}
function PRODUCT(...args: unknown[]): unknown {
  const r = collectNumbers(args)
  if ('err' in r) return r.err
  if (r.nums.length === 0) return 0
  let p = 1
  for (const n of r.nums) p *= n
  if (!Number.isFinite(p)) return err('#NUM!')
  return p
}

// half-away-from-zero: Math.round is half-up and breaks negatives (ROUND(-2.5,0) must be -3)
function ROUND(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  if (isError(args[1])) return args[1] as CellVal
  const a0 = scalarNum(args[0])
  if ('code' in a0) return err(a0.code)
  let d = 0
  if (args.length >= 2) {
    const ad = scalarNum(args[1])
    if ('code' in ad) return err(ad.code)
    d = Math.trunc(ad.n)
  }
  const n = a0.n
  const factor = Math.pow(10, d)
  if (!Number.isFinite(factor) || !Number.isFinite(n)) return err('#NUM!')
  // avoid division by zero factor for huge negative d (factor ~0)
  if (factor === 0) return 0
  const v = Math.sign(n) * Math.round(Math.abs(n) * factor) / factor
  if (!Number.isFinite(v)) return err('#NUM!')
  // kill -0
  return v === 0 ? 0 : v
}
function ABS(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const r = scalarNum(args[0])
  if ('code' in r) return err(r.code)
  return Math.abs(r.n)
}
function INT(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const r = scalarNum(args[0])
  if ('code' in r) return err(r.code)
  return Math.floor(r.n)
}
function MOD(...args: unknown[]): unknown {
  if (args.length < 2) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  if (isError(args[1])) return args[1] as CellVal
  const a = scalarNum(args[0])
  if ('code' in a) return err(a.code)
  const b = scalarNum(args[1])
  if ('code' in b) return err(b.code)
  if (b.n === 0) return err('#DIV/0!')
  // Excel sign follows divisor: MOD(-1,3)=2 not JS -1%3=-1
  const v = a.n - b.n * Math.floor(a.n / b.n)
  if (!Number.isFinite(v)) return err('#NUM!')
  return v
}
function POWER(...args: unknown[]): unknown {
  if (args.length < 2) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  if (isError(args[1])) return args[1] as CellVal
  const a = scalarNum(args[0])
  if ('code' in a) return err(a.code)
  const b = scalarNum(args[1])
  if ('code' in b) return err(b.code)
  const v = Math.pow(a.n, b.n)
  if (Number.isNaN(v) || !Number.isFinite(v)) {
    // 0^0 =1 is finite, allow; only non-finite from overflow / NaN is #NUM!
    if (Number.isNaN(v)) return err('#NUM!')
    if (!Number.isFinite(v)) return err('#NUM!')
  }
  return v
}
function SQRT(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const r = scalarNum(args[0])
  if ('code' in r) return err(r.code)
  if (r.n < 0) return err('#NUM!')
  const v = Math.sqrt(r.n)
  if (!Number.isFinite(v)) return err('#NUM!')
  return v
}

// ponytail: IF eagerly evaluates both branches in current engine (evaluateWithHost evaluates all args before dispatch); laziness approximated by swallowing error in untaken branch, upgrade when engine supports lazy arg thunks.
function IF(...args: unknown[]): unknown {
  const cond = args[0] as unknown
  const tVal = args[1] as unknown
  const fVal = args[2] as unknown
  if (isError(cond)) return cond as CellVal
  let b: boolean
  if (isBlank(cond)) b = false
  else if (isMatrix(cond)) return err('#VALUE!')
  else if (typeof cond === 'boolean') b = cond
  else if (typeof cond === 'number') b = cond !== 0
  else if (typeof cond === 'string') b = cond.length !== 0
  else {
    const c = cond as CellVal
    if (c.t === 'b') b = c.v
    else if (c.t === 'n') b = c.v !== 0
    else if (c.t === 's') b = c.v.length !== 0
    else if (c.t === 'e') return c
    else b = false
  }
  const chosen = b ? tVal : fVal
  if (chosen === undefined) return 0
  if (isMatrix(chosen)) return err('#VALUE!')
  if (chosen !== null && typeof chosen === 'object' && 't' in (chosen as Record<string, unknown>)) {
    const cv = chosen as CellVal
    if (cv.t === 'blank') return 0
    return cv
  }
  if (typeof chosen === 'number') return chosen
  if (typeof chosen === 'string') return chosen
  if (typeof chosen === 'boolean') return chosen
  return chosen as unknown
}

// ponytail: IFERROR swallowing depends on engine passing error values through; engine eagerly returns on error for normal fns but is patched to allow IFERROR/IF to receive errors.
function IFERROR(...args: unknown[]): unknown {
  const first = args[0] as unknown
  const second = args[1] as unknown
  if (isError(first)) {
    if (second === undefined) return 0
    if (isMatrix(second)) return err('#VALUE!')
    if (second !== null && typeof second === 'object' && 't' in (second as Record<string, unknown>)) {
      const cv = second as CellVal
      if (cv.t === 'blank') return 0
      return cv
    }
    if (typeof second === 'number' || typeof second === 'string' || typeof second === 'boolean') return second
    return second as unknown
  }
  if (first === undefined) return 0
  if (isMatrix(first)) return err('#VALUE!')
  if (first !== null && typeof first === 'object' && 't' in (first as Record<string, unknown>)) {
    const cv = first as CellVal
    if (cv.t === 'blank') return 0
    return cv
  }
  if (typeof first === 'number' || typeof first === 'string' || typeof first === 'boolean') return first as unknown
  return first as unknown
}

function AND(...args: unknown[]): unknown {
  let hasLogical = false
  for (const a of args) {
    if (isMatrix(a)) {
      const m = (a as MatrixVal).data
      for (const row of m) for (const cell of row) {
        if (isBlank(cell)) continue
        if (cell.t === 'e') return cell
        if (cell.t === 's') continue
        hasLogical = true
        const bv = cell.t === 'b' ? cell.v : cell.t === 'n' ? cell.v !== 0 : false
        if (!bv) return false
      }
      continue
    }
    if (isBlank(a)) continue
    if (isError(a)) return a as CellVal
    if (typeof a === 'string') return err('#VALUE!')
    if (typeof a === 'object' && (a as CellVal).t === 's') return err('#VALUE!')
    if (typeof a === 'boolean') { hasLogical = true; if (!a) return false; continue }
    if (typeof a === 'number') { hasLogical = true; if (a === 0) return false; continue }
    const c = a as CellVal
    if (c.t === 'b') { hasLogical = true; if (!c.v) return false }
    else if (c.t === 'n') { hasLogical = true; if (c.v === 0) return false }
    else if (c.t === 's') return err('#VALUE!')
  }
  if (!hasLogical) return err('#VALUE!')
  return true
}
function OR(...args: unknown[]): unknown {
  let hasLogical = false
  for (const a of args) {
    if (isMatrix(a)) {
      const m = (a as MatrixVal).data
      for (const row of m) for (const cell of row) {
        if (isBlank(cell)) continue
        if (cell.t === 'e') return cell
        if (cell.t === 's') continue
        hasLogical = true
        const bv = cell.t === 'b' ? cell.v : cell.t === 'n' ? cell.v !== 0 : false
        if (bv) return true
      }
      continue
    }
    if (isBlank(a)) continue
    if (isError(a)) return a as CellVal
    if (typeof a === 'string') return err('#VALUE!')
    if (typeof a === 'object' && (a as CellVal).t === 's') return err('#VALUE!')
    if (typeof a === 'boolean') { hasLogical = true; if (a) return true; continue }
    if (typeof a === 'number') { hasLogical = true; if (a !== 0) return true; continue }
    const c = a as CellVal
    if (c.t === 'b') { hasLogical = true; if (c.v) return true }
    else if (c.t === 'n') { hasLogical = true; if (c.v !== 0) return true }
    else if (c.t === 's') return err('#VALUE!')
  }
  if (!hasLogical) return err('#VALUE!')
  return false
}
function NOT(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  const v = args[0]
  if (isError(v)) return v as CellVal
  if (isMatrix(v)) return err('#VALUE!')
  const r = coerceBool(v)
  if ('code' in r) return err(r.code)
  return !r.b
}

// ponytail: criteria engine covers common Excel patterns (operators, wildcards *,?, ~=escape, case-insensitive, numeric vs text branches); full locale/tilde-edge and array-criteria not covered, upgrade when exhaustive compliance needed.
function isNumericStr(s: string): boolean { return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s.trim()) }
function escapeReg(s: string): string { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
function wildcardToReg(pattern: string): RegExp {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '~' && i + 1 < pattern.length && (pattern[i + 1] === '*' || pattern[i + 1] === '?' || pattern[i + 1] === '~')) { re += escapeReg(pattern[i + 1]); i++ }
    else if (ch === '*') re += '.*'
    else if (ch === '?') re += '.'
    else re += escapeReg(ch)
  }
  return new RegExp('^' + re + '$', 'i')
}
function toCriteriaString(v: unknown): string | null {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number') return String(v)
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE'
  if (isBlank(v)) return ''
  if (isError(v)) return null
  if (isMatrix(v)) return null
  const c = v as CellVal
  if (c.t === 's') return c.v
  if (c.t === 'n') return String(c.v)
  if (c.t === 'b') return c.v ? 'TRUE' : 'FALSE'
  return ''
}
function parseCriteria(s: string): { op: string; operand: string } {
  if (s.startsWith('>=') || s.startsWith('<=') || s.startsWith('<>')) return { op: s.slice(0, 2), operand: s.slice(2) }
  if (s.startsWith('>') || s.startsWith('<') || s.startsWith('=')) return { op: s[0], operand: s.slice(1) }
  return { op: '=', operand: s }
}
function cellDisplayForCriteria(cell: unknown): { isBlank: boolean; isError: boolean; code?: EvalErrorCode; s: string; n: number | null } {
  if (isBlank(cell)) return { isBlank: true, isError: false, s: '', n: 0 }
  if (isError(cell)) return { isBlank: false, isError: true, code: (cell as CellVal & { t: 'e' }).code, s: '', n: null }
  let s = ''
  let n: number | null = null
  if (typeof cell === 'string') s = cell
  else if (typeof cell === 'number') { s = String(cell); n = cell }
  else if (typeof cell === 'boolean') s = cell ? 'TRUE' : 'FALSE'
  else {
    const c = cell as CellVal
    if (c.t === 's') s = c.v
    else if (c.t === 'n') { s = String(c.v); n = c.v }
    else if (c.t === 'b') s = c.v ? 'TRUE' : 'FALSE'
  }
  if (n === null && isNumericStr(s)) n = parseFloat(s.trim())
  return { isBlank: false, isError: false, s, n }
}
function matchesCriteria(cell: unknown, criteriaRaw: unknown): boolean {
  const critStr = toCriteriaString(criteriaRaw)
  if (critStr == null) return false
  const { op, operand } = parseCriteria(critStr)
  // "<>" with empty operand means non-blank
  if (op === '<>' && operand === '') {
    if (isBlank(cell)) return false
    const d = cellDisplayForCriteria(cell)
    if (d.isError) return false
    return d.s !== ''
  }
  const operandIsNumeric = operand !== '' && isNumericStr(operand)
  const operandNum = operandIsNumeric ? parseFloat(operand.trim()) : NaN
  const hasWildcard = !operandIsNumeric && (operand.includes('*') || operand.includes('?') || operand.includes('~'))
  const d = cellDisplayForCriteria(cell)
  if (d.isError) return false
  if (operandIsNumeric) {
    const cellNum = d.n
    // ponytail: numeric criteria must not match text "5" (Excel); check original cell type, not parsed string
    const cellIsNumOrig = typeof cell === 'number' || (!isBlank(cell) && !isError(cell) && (cell as CellVal).t === 'n')
    const cellIsNum = cellIsNumOrig && cellNum !== null
    // for numeric criteria, text cells that are numeric strings already have n
    if (op === '=' ) return cellIsNum ? cellNum === operandNum : false
    if (op === '<>') return cellIsNum ? cellNum !== operandNum : true
    if (!cellIsNum) return false
    if (op === '>') return (cellNum as number) > operandNum
    if (op === '<') return (cellNum as number) < operandNum
    if (op === '>=') return (cellNum as number) >= operandNum
    if (op === '<=') return (cellNum as number) <= operandNum
    return false
  }
  // text branch (case-insensitive, wildcard for = and <>)
  const cellStr = d.s
  if ((op === '=' || op === '<>') && hasWildcard) {
    const re = wildcardToReg(operand)
    const m = re.test(cellStr)
    return op === '=' ? m : !m
  }
  const lo = cellStr.toLowerCase()
  const ro = operand.toLowerCase()
  if (op === '=') return lo === ro
  if (op === '<>') return lo !== ro
  if (op === '>') return lo > ro
  if (op === '<') return lo < ro
  if (op === '>=') return lo >= ro
  if (op === '<=') return lo <= ro
  return false
}
// ponytail: SUMIF sum_range anchoring not implemented — requires equal shape (mismatched sizes → truncated/aligned); upgrade when Excel anchoring (top-left anchored expansion) needed.
function SUMIF(...args: unknown[]): unknown {
  if (args.length < 2) return err('#VALUE!')
  const range = args[0]; const criteria = args[1]; const sumRange = args[2]
  // error propagation for scalar criteria
  if (isError(criteria)) return criteria as CellVal
  if (isError(range)) return range as CellVal
  if (sumRange !== undefined && isError(sumRange)) return sumRange as CellVal
  let rangeM: MatrixVal | null = null
  let sumM: MatrixVal | null = null
  if (isMatrix(range)) rangeM = range as MatrixVal
  else return err('#VALUE!')
  if (sumRange !== undefined) {
    if (isMatrix(sumRange)) sumM = sumRange as MatrixVal
    else if (isBlank(sumRange)) sumM = null
    else return err('#VALUE!')
  }
  // check errors inside range/sum_range propagate? Excel propagates error in sum_range only if corresponding criteria matches; we check lazily per row
  let sum = 0
  const rows = rangeM.data.length; const cols = rangeM.data[0]?.length ?? 0
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    const cell = rangeM.data[i][j]
    if ((cell as CellVal).t === 'e') continue // errors in criteria range don't propagate unless matched? but skip; only sum_range errors propagate when matched
    if (!matchesCriteria(cell, criteria)) continue
    let sv: unknown
    if (sumM) sv = sumM.data[i]?.[j] as unknown
    else sv = cell
    if (isError(sv)) return sv as CellVal
    if (isBlank(sv)) continue
    const c = sv as CellVal
    if (c.t === 'n') sum += c.v
    else if (typeof sv === 'number') sum += sv as number
    else if (c.t === 's') { if (isNumericStr(c.v)) sum += parseFloat(c.v.trim()) }
  }
  if (!Number.isFinite(sum)) return err('#NUM!')
  return sum
}
function SUMIFS(...args: unknown[]): unknown {
  if (args.length < 3 || args.length % 2 === 0) return err('#VALUE!')
  const sumM = args[0]
  if (isError(sumM)) return sumM as CellVal
  if (!isMatrix(sumM)) return err('#VALUE!')
  const sm = sumM as MatrixVal
  const rows = sm.data.length; const cols = sm.data[0]?.length ?? 0
  // collect criteria pairs and validate equal-length
  const pairs: { range: MatrixVal; criteria: unknown }[] = []
  for (let i = 1; i < args.length; i += 2) {
    const r = args[i]; const c = args[i + 1]
    if (isError(r)) return r as CellVal
    if (isError(c)) return c as CellVal
    if (!isMatrix(r)) return err('#VALUE!')
    const rm = r as MatrixVal
    if (rm.data.length !== rows || (rm.data[0]?.length ?? 0) !== cols) return err('#VALUE!')
    pairs.push({ range: rm, criteria: c })
  }
  let sum = 0
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    let ok = true
    for (const p of pairs) {
      const cell = p.range.data[i][j]
      if ((cell as CellVal).t === 'e') { ok = false; break }
      if (!matchesCriteria(cell, p.criteria)) { ok = false; break }
    }
    if (!ok) continue
    const sv = sm.data[i][j]
    if (isError(sv)) return sv as CellVal
    if (isBlank(sv)) continue
    if ((sv as CellVal).t === 'n') sum += (sv as CellVal & { t: 'n' }).v
    else if ((sv as CellVal).t === 's' && isNumericStr((sv as CellVal & { t: 's' }).v)) sum += parseFloat(((sv as CellVal & { t: 's' }).v).trim())
  }
  if (!Number.isFinite(sum)) return err('#NUM!')
  return sum
}
function COUNTIF(...args: unknown[]): unknown {
  if (args.length < 2) return err('#VALUE!')
  const range = args[0]; const criteria = args[1]
  if (isError(criteria)) return criteria as CellVal
  if (isError(range)) return range as CellVal
  if (!isMatrix(range)) return err('#VALUE!')
  const m = range as MatrixVal
  let cnt = 0
  for (const row of m.data) for (const cell of row) {
    if ((cell as CellVal).t === 'e') continue
    if (matchesCriteria(cell, criteria)) cnt++
  }
  return cnt
}
function COUNTIFS(...args: unknown[]): unknown {
  if (args.length < 2 || args.length % 2 !== 0) return err('#VALUE!')
  const pairs: { range: MatrixVal; criteria: unknown }[] = []
  let rows = -1, cols = -1
  for (let i = 0; i < args.length; i += 2) {
    const r = args[i]; const c = args[i + 1]
    if (isError(r)) return r as CellVal
    if (isError(c)) return c as CellVal
    if (!isMatrix(r)) return err('#VALUE!')
    const rm = r as MatrixVal
    if (rows === -1) { rows = rm.data.length; cols = rm.data[0]?.length ?? 0 }
    else if (rm.data.length !== rows || (rm.data[0]?.length ?? 0) !== cols) return err('#VALUE!')
    pairs.push({ range: rm, criteria: c })
  }
  let cnt = 0
  for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
    let ok = true
    for (const p of pairs) {
      const cell = p.range.data[i][j]
      if ((cell as CellVal).t === 'e') { ok = false; break }
      if (!matchesCriteria(cell, p.criteria)) { ok = false; break }
    }
    if (ok) cnt++
  }
  return cnt
}
// ponytail: number→text uses String(n) without thousands/locale/exponent normalization; upgrade when Excel general-format fidelity needed.
function toTextString(v: unknown): { s: string } | { err: CellVal } {
  if (isError(v)) return { err: v as CellVal }
  if (isMatrix(v)) return { err: err('#VALUE!') }
  if (isBlank(v)) return { s: '' }
  if (typeof v === 'string') return { s: v }
  if (typeof v === 'number') return { s: String(v) }
  if (typeof v === 'boolean') return { s: v ? 'TRUE' : 'FALSE' }
  const c = v as CellVal
  if (c.t === 's') return { s: c.v }
  if (c.t === 'n') return { s: String(c.v) }
  if (c.t === 'b') return { s: c.v ? 'TRUE' : 'FALSE' }
  if (c.t === 'e') return { err: c as CellVal }
  return { s: '' }
}
function LEFT(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const ts = toTextString(args[0]); if ('err' in ts) return ts.err
  let n = 1
  if (args.length >= 2) {
    if (isError(args[1])) return args[1] as CellVal
    if (isMatrix(args[1])) return err('#VALUE!')
    const r = scalarNum(args[1]); if ('code' in r) return err(r.code)
    n = Math.trunc(r.n)
    if (n < 0) return err('#VALUE!')
  }
  return ts.s.slice(0, n)
}
function RIGHT(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const ts = toTextString(args[0]); if ('err' in ts) return ts.err
  let n = 1
  if (args.length >= 2) {
    if (isError(args[1])) return args[1] as CellVal
    if (isMatrix(args[1])) return err('#VALUE!')
    const r = scalarNum(args[1]); if ('code' in r) return err(r.code)
    n = Math.trunc(r.n)
    if (n < 0) return err('#VALUE!')
  }
  if (n >= ts.s.length) return ts.s
  return ts.s.slice(ts.s.length - n)
}
function MID(...args: unknown[]): unknown {
  if (args.length < 3) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  if (isError(args[1])) return args[1] as CellVal
  if (isError(args[2])) return args[2] as CellVal
  const ts = toTextString(args[0]); if ('err' in ts) return ts.err
  if (isMatrix(args[1]) || isMatrix(args[2])) return err('#VALUE!')
  const rs = scalarNum(args[1]); if ('code' in rs) return err(rs.code)
  const rn = scalarNum(args[2]); if ('code' in rn) return err(rn.code)
  const start = Math.trunc(rs.n); const len = Math.trunc(rn.n)
  if (start < 1) return err('#VALUE!')
  if (len < 0) return err('#VALUE!')
  return ts.s.slice(start - 1, start - 1 + len)
}
function LEN(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const ts = toTextString(args[0]); if ('err' in ts) return ts.err
  return ts.s.length
}
function CONCAT(...args: unknown[]): unknown {
  let out = ''
  for (const a of args) {
    if (isError(a)) return a as CellVal
    if (isMatrix(a)) {
      for (const row of (a as MatrixVal).data) for (const cell of row) {
        if (isError(cell)) return cell as CellVal
        if (isBlank(cell)) continue
        const c = cell as CellVal
        if (c.t === 's') out += c.v
        else if (c.t === 'n') out += String(c.v)
        else if (c.t === 'b') out += c.v ? 'TRUE' : 'FALSE'
      }
      continue
    }
    if (isBlank(a)) continue
    const ts = toTextString(a); if ('err' in ts) return ts.err
    out += ts.s
  }
  return out
}
const CONCATENATE = CONCAT
function TEXTJOIN(...args: unknown[]): unknown {
  if (args.length < 3) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  if (isError(args[1])) return args[1] as CellVal
  const d = toTextString(args[0]); if ('err' in d) return d.err
  const delim = d.s
  // ignore_empty coerced via truthiness like Excel: TRUE/FALSE, 1/0, "TRUE"
  let ignoreEmpty = true
  const ie = args[1]
  if (isError(ie)) return ie as CellVal
  if (isMatrix(ie)) return err('#VALUE!')
  if (isBlank(ie)) ignoreEmpty = false
  else if (typeof ie === 'boolean') ignoreEmpty = ie
  else if (typeof ie === 'number') ignoreEmpty = ie !== 0
  else {
    const c = ie as CellVal
    if (c.t === 'b') ignoreEmpty = c.v
    else if (c.t === 'n') ignoreEmpty = c.v !== 0
    else if (c.t === 's') ignoreEmpty = c.v.toLowerCase() === 'true'
    else if (typeof ie === 'string') ignoreEmpty = (ie as string).toLowerCase() === 'true'
  }
  const parts: string[] = []
  for (let i = 2; i < args.length; i++) {
    const a = args[i]
    if (isError(a)) return a as CellVal
    if (isMatrix(a)) {
      for (const row of (a as MatrixVal).data) for (const cell of row) {
        if (isError(cell)) return cell as CellVal
        if (isBlank(cell)) { if (!ignoreEmpty) parts.push(''); continue }
        const c = cell as CellVal
        let s = ''
        if (c.t === 's') s = c.v
        else if (c.t === 'n') s = String(c.v)
        else if (c.t === 'b') s = c.v ? 'TRUE' : 'FALSE'
        if (s === '' && ignoreEmpty) continue
        parts.push(s)
      }
      continue
    }
    if (isBlank(a)) { if (!ignoreEmpty) parts.push(''); continue }
    const ts = toTextString(a); if ('err' in ts) return ts.err
    if (ts.s === '' && ignoreEmpty) continue
    parts.push(ts.s)
  }
  return parts.join(delim)
}
function UPPER(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const ts = toTextString(args[0]); if ('err' in ts) return ts.err
  return ts.s.toUpperCase()
}
function LOWER(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const ts = toTextString(args[0]); if ('err' in ts) return ts.err
  return ts.s.toLowerCase()
}
function TRIM(...args: unknown[]): unknown {
  if (args.length < 1) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  const ts = toTextString(args[0]); if ('err' in ts) return ts.err
  // collapse internal runs, strip ends, treat NBSP as space
  const s = ts.s.replace(/\u00A0/g, ' ')
  return s.trim().replace(/ +/g, ' ')
}

// ── lookup/date helpers ─────────────────────────────────────────────────────
let nowProvider: () => Date = () => new Date()
export function setNowProvider(fn: () => Date) { nowProvider = fn }
// ponytail: Excel epoch 1899-12-30 gives correct serial for dates >=1900-03-01; dates before 1900-03-01 not supported (fictional 1900-02-29 offset), upgrade when pre-1900 needed.
function excelSerialFromLocalDate(d: Date): number {
  // DST-safe calendar-day count via UTC (avoids historical TZ/DST offset in getTime diff)
  const utcDay = Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000)
  const baseUtcDay = Math.floor(Date.UTC(1899, 11, 30) / 86400000)
  return utcDay - baseUtcDay
}
function excelSerialNow(d: Date): number {
  const days = excelSerialFromLocalDate(d)
  const frac = (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() + d.getMilliseconds() / 1000) / 86400
  return days + frac
}
function toScalarCell(v: unknown): CellVal | null {
  if (v == null) return { t: 'blank' } as unknown as CellVal
  if (typeof v === 'string') return { t: 's', v }
  if (typeof v === 'number') return { t: 'n', v }
  if (typeof v === 'boolean') return { t: 'b', v }
  if (isBlank(v) || isError(v) || isMatrix(v)) return null
  return v as CellVal
}
function cellCompare(a: CellVal, b: CellVal): number {
  // numeric < text < boolean ordering like Excel compareVals, but for lookup ordering use simple:
  // numbers compare numerically, strings case-insensitively, mixed: numbers < text
  const ta = a.t === 'blank' ? 's' : a.t
  const tb = b.t === 'blank' ? 's' : b.t
  if (a.t === 'n' && b.t === 'n') return a.v < b.v ? -1 : a.v > b.v ? 1 : 0
  if (ta === 'n' && tb !== 'n') return -1
  if (ta !== 'n' && tb === 'n') return 1
  // both text-ish: case-insensitive
  const sa = ta === 's' ? (a as { v: string }).v : ta === 'b' ? ((a as { v: boolean }).v ? 'TRUE' : 'FALSE') : ''
  const sb = tb === 's' ? (b as { v: string }).v : tb === 'b' ? ((b as { v: boolean }).v ? 'TRUE' : 'FALSE') : ''
  const la = sa.toLowerCase(), lb = sb.toLowerCase()
  return la < lb ? -1 : la > lb ? 1 : 0
}
function cellEquals(a: CellVal, b: CellVal): boolean {
  if (a.t === 'n' && b.t === 'n') return a.v === b.v
  if (a.t === 'n' || b.t === 'n') return false
  const sa = a.t === 's' ? a.v : a.t === 'b' ? (a.v ? 'TRUE' : 'FALSE') : a.t === 'blank' ? '' : ''
  const sb = b.t === 's' ? b.v : b.t === 'b' ? (b.v ? 'TRUE' : 'FALSE') : b.t === 'blank' ? '' : ''
  return sa.toLowerCase() === sb.toLowerCase()
}
function cellMatchesExact(cell: CellVal, lookup: CellVal): boolean {
  // numeric exact, text with wildcards case-insensitive
  if (lookup.t === 'n' && cell.t === 'n') return cell.v === lookup.v
  if (lookup.t === 'n' || cell.t === 'n') return false
  // if lookup contains wildcard, treat lookup as pattern, cell as value; also blank
  const lookupStr = lookup.t === 's' ? lookup.v : lookup.t === 'b' ? (lookup.v ? 'TRUE' : 'FALSE') : lookup.t === 'blank' ? '' : ''
  if (lookupStr.includes('*') || lookupStr.includes('?') || lookupStr.includes('~')) {
    const cellStr = cell.t === 's' ? cell.v : cell.t === 'b' ? (cell.v ? 'TRUE' : 'FALSE') : cell.t === 'blank' ? '' : ''
    return wildcardToReg(lookupStr).test(cellStr)
  }
  // plain case-insensitive equality
  return cellEquals(cell, lookup)
}
function scalarToLookupCell(v: unknown): CellVal | { code: EvalErrorCode } {
  if (isError(v)) return { code: (v as CellVal & { t: 'e' }).code }
  if (isMatrix(v)) return { code: '#VALUE!' }
  if (isBlank(v)) return { t: 's', v: '' } as unknown as CellVal
  if (typeof v === 'string') return { t: 's', v }
  if (typeof v === 'number') { if (!Number.isFinite(v)) return { code: '#NUM!' }; return { t: 'n', v } }
  if (typeof v === 'boolean') return { t: 'b', v }
  const c = v as CellVal
  if (c.t === 'e') return { code: c.code }
  return c
}
function VLOOKUP(...args: unknown[]): unknown {
  if (args.length < 3) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  if (isError(args[1])) return args[1] as CellVal
  if (isError(args[2])) return args[2] as CellVal
  if (args.length >= 4 && isError(args[3])) return args[3] as CellVal
  const lookupRaw = scalarToLookupCell(args[0])
  if (lookupRaw && 'code' in (lookupRaw as Record<string, unknown>)) return err((lookupRaw as { code: EvalErrorCode }).code)
  const lookup = lookupRaw as CellVal
  const tableRaw = args[1]
  if (!isMatrix(tableRaw)) return err('#VALUE!')
  const table = (tableRaw as MatrixVal).data
  if (table.length === 0 || (table[0]?.length ?? 0) === 0) return err('#REF!')
  const width = table[0].length
  const colArg = scalarNum(args[2])
  if ('code' in colArg) return err(colArg.code)
  const colIdx = Math.trunc(colArg.n)
  if (colIdx < 1) return err('#VALUE!')
  if (colIdx > width) return err('#REF!')
  // range_lookup: omitted/TRUE -> approximate, FALSE/0 -> exact
  let approx = true
  if (args.length >= 4) {
    const rl = args[3]
    if (isBlank(rl)) approx = true
    else if (typeof rl === 'boolean') approx = rl
    else if (typeof rl === 'number') approx = rl !== 0
    else {
      const c = rl as CellVal
      if (c.t === 'b') approx = c.v
      else if (c.t === 'n') approx = c.v !== 0
      else if (c.t === 's') {
        const up = c.v.toUpperCase()
        if (up === 'TRUE') approx = true
        else if (up === 'FALSE') approx = false
        else return err('#VALUE!')
      } else approx = true
    }
  }
  if (!approx) {
    for (let r = 0; r < table.length; r++) {
      const first = table[r][0] as unknown as CellVal
      if (isError(first)) continue
      const fc: CellVal = (first as CellVal).t === 'blank' ? ({ t: 's', v: '' } as unknown as CellVal) : first as CellVal
      if (cellMatchesExact(fc, lookup)) {
        const out = table[r][colIdx - 1] as unknown as CellVal
        if (!out || (out as unknown as { t: string }).t === 'blank') return 0
        if ((out as CellVal).t === 'e') return out
        return out
      }
    }
    return err('#N/A')
  }
  // ponytail: approximate scan is linear "last ≤" (assumes ascending); binary search not needed, upgrade when perf matters.
  let best = -1
  for (let r = 0; r < table.length; r++) {
    const first = table[r][0] as unknown as CellVal
    if (isError(first)) continue
    const fc: CellVal = (first as CellVal).t === 'blank' ? ({ t: 's', v: '' } as unknown as CellVal) : first as CellVal
    // only numeric ordering if both numeric; else case-insensitive text ordering
    const cmp = (() => {
      if (lookup.t === 'n' && fc.t === 'n') return fc.v <= lookup.v
      if (lookup.t === 'n' || fc.t === 'n') return false // mixed type mismatched -> treat as not ≤ to skip; best stays -1
      const ls = lookup.t === 's' ? lookup.v : lookup.t === 'b' ? (lookup.v ? 'TRUE' : 'FALSE') : ''
      const cs = fc.t === 's' ? fc.v : fc.t === 'b' ? (fc.v ? 'TRUE' : 'FALSE') : ''
      return cs.toLowerCase() <= ls.toLowerCase()
    })()
    if (cmp) best = r
    else {
      // for sorted ascending, first > lookup means we passed it; but with linear we just continue to find last ≤
      // don't break so mixed types don't mis-evaluate; keep scanning
    }
  }
  if (best === -1) return err('#N/A')
  const out = table[best][colIdx - 1] as unknown as CellVal
  if (!out || (out as unknown as { t: string }).t === 'blank') return 0
  if ((out as CellVal).t === 'e') return out
  return out
}
function TODAY(...args: unknown[]): unknown {
  if (args.length > 0) {
    if (isError(args[0])) return args[0] as CellVal
    return err('#VALUE!')
  }
  return excelSerialFromLocalDate(nowProvider())
}
function NOW(...args: unknown[]): unknown {
  if (args.length > 0) {
    if (isError(args[0])) return args[0] as CellVal
    return err('#VALUE!')
  }
  return excelSerialNow(nowProvider())
}
function INDEX(...args: unknown[]): unknown {
  if (args.length < 2) {
    // 1-arg form: if array is 1-D vector, return? Excel allows INDEX(array, row) when 1-D; treat single arg error
    return err('#VALUE!')
  }
  // Support 1-arg special: INDEX(range) when range is 1-D? But spec says row_num omittable only when 1-D; we handle 2 args where second may be missing
  // Actually we need to allow INDEX(array, row_num, [col_num]) where array is matrix
  // Also "single-row or single-column range with row_num omitted" -> INDEX(A1:A3) alone? The spec says 1-argument form where range is 1-D behaves like Excel.
  // For engine, calling INDEX(A1:A3) would be args.length===1; handle it as return first element? We'll treat as #VALUE! unless we detect call with 1 matrix arg that is vector -> return whole? Simpler: require >=2 but allow 1 when matrix is vector -> return matrix value?
  const arrayRaw = args[0]
  if (isError(arrayRaw)) return arrayRaw as CellVal
  if (!isMatrix(arrayRaw)) return err('#VALUE!')
  const data = (arrayRaw as MatrixVal).data
  const rows = data.length; const cols = data[0]?.length ?? 0
  if (rows === 0 || cols === 0) return err('#REF!')
  // Handle special: if args.length===1 and vector, not used after above; but args.length>=2 here
  const rowRaw = args[1]
  const colRaw = args.length >= 3 ? args[2] : undefined
  if (isError(rowRaw)) return rowRaw as CellVal
  if (colRaw !== undefined && isError(colRaw)) return colRaw as CellVal
  // parse row/col: blank/undefined means omitted? In our engine, omitted trailing col_num arrives as undefined; explicit blank cell as {t:'blank'}
  let rowNum: number | undefined
  let colNum: number | undefined
  let rowIsZero = false
  let colIsZero = false
  if (rowRaw === undefined || isBlank(rowRaw)) rowNum = undefined
  else {
    if (isMatrix(rowRaw)) return err('#VALUE!')
    const rn = scalarNum(rowRaw)
    if ('code' in rn) return err(rn.code)
    const v = Math.trunc(rn.n)
    if (v < 0) return err('#VALUE!')
    if (v === 0) rowIsZero = true
    else rowNum = v
  }
  if (colRaw === undefined || isBlank(colRaw)) colNum = undefined
  else {
    if (isMatrix(colRaw)) return err('#VALUE!')
    const cn = scalarNum(colRaw)
    if ('code' in cn) return err(cn.code)
    const v = Math.trunc(cn.n)
    if (v < 0) return err('#VALUE!')
    if (v === 0) colIsZero = true
    else colNum = v
  }
  // 1-D convenience: single row vector (1×N) with only row_num supplied -> treat row_num as column index
  // Single column vector (N×1) already works as row selection. Detect 1×N with col omitted and row provided:
  // Excel: INDEX(1×N, row) where rows===1 -> row is column
  // Also INDEX(N×1, row) is normal.
  // For generality, handle 1-row matrix + col omitted + rowNum provided: interpret as column
  if (rows === 1 && cols > 1 && rowNum !== undefined && colNum === undefined && !rowIsZero) {
    // treat rowNum as column
    if (rowNum < 1 || rowNum > cols) return err('#REF!')
    const cell = data[0][rowNum - 1] as unknown as CellVal
    if (!cell || (cell as unknown as { t: string }).t === 'blank') return 0
    if ((cell as CellVal).t === 'e') return cell
    return cell
  }
  // 0 means whole row/column
  if (rowIsZero && colIsZero) {
    // whole matrix
    return { t: 'matrix', data } as unknown as unknown
  }
  if (rowIsZero && colNum !== undefined) {
    const c = colNum
    if (c < 1 || c > cols) return err('#REF!')
    // return column as N×1 matrix
    const colData: CellVal[][] = data.map(r => [r[c - 1] as unknown as CellVal])
    return { t: 'matrix', data: colData } as unknown as unknown
  }
  if (colIsZero && rowNum !== undefined) {
    if (rowNum < 1 || rowNum > rows) return err('#REF!')
    const rowData: CellVal[][] = [data[rowNum - 1] as unknown as CellVal[]]
    return { t: 'matrix', data: rowData } as unknown as unknown
  }
  if (rowIsZero && colNum === undefined) {
    // 0, omitted -> whole row? treat as whole matrix row 0 => whole matrix
    return { t: 'matrix', data } as unknown as unknown
  }
  if (colIsZero && rowNum === undefined) {
    return { t: 'matrix', data } as unknown as unknown
  }
  // single cell cases
  // if one dimension omitted, default: for 2-D, both required except vector cases above; if missing, infer 1
  if (rowNum === undefined && colNum === undefined) {
    // both omitted -> whole matrix or 1-D first element?
    if (rows === 1 && cols === 1) {
      const cell = data[0][0] as unknown as CellVal
      if (!cell || (cell as unknown as { t: string }).t === 'blank') return 0
      return cell
    }
    return { t: 'matrix', data } as unknown as unknown
  }
  if (rowNum === undefined) {
    // row omitted, col provided -> for single-row vector, row=1
    if (rows === 1) rowNum = 1
    else return err('#REF!')
  }
  if (colNum === undefined) {
    if (cols === 1) colNum = 1
    else if (rows > 1 && cols > 1) return err('#REF!') // need both for 2-D
    else colNum = 1
  }
  if (rowNum < 1 || rowNum > rows || colNum < 1 || colNum > cols) return err('#REF!')
  const cell = data[rowNum - 1][colNum - 1] as unknown as CellVal
  if (!cell || (cell as unknown as { t: string }).t === 'blank') return 0
  if ((cell as CellVal).t === 'e') return cell
  return cell
}
function MATCH(...args: unknown[]): unknown {
  if (args.length < 2) return err('#VALUE!')
  if (isError(args[0])) return args[0] as CellVal
  if (isError(args[1])) return args[1] as CellVal
  if (args.length >= 3 && isError(args[2])) return args[2] as CellVal
  const lookupRaw = scalarToLookupCell(args[0])
  if (lookupRaw && 'code' in (lookupRaw as Record<string, unknown>)) return err((lookupRaw as { code: EvalErrorCode }).code)
  const lookup = lookupRaw as CellVal
  const rangeRaw = args[1]
  if (!isMatrix(rangeRaw)) return err('#VALUE!')
  const data = (rangeRaw as MatrixVal).data
  // flatten to 1-D in row-major; Excel requires 1-D; if 2-D with both >1 -> #N/A or #VALUE! -> use #N/A per Excel? spec says wrong-shaped -> #VALUE! or #REF!; for 2-D use #N/A? We'll use #VALUE! for 2-D non-vector
  let vec: CellVal[]
  if (data.length === 1) vec = data[0] as unknown as CellVal[]
  else if ((data[0]?.length ?? 0) === 1) vec = data.map(r => r[0] as unknown as CellVal)
  else return err('#N/A')
  let matchType = 1
  if (args.length >= 3) {
    const mt = args[2]
    if (isBlank(mt) || mt === undefined) matchType = 1
    else if (isMatrix(mt)) return err('#VALUE!')
    else {
      const r = scalarNum(mt)
      if ('code' in r) return err(r.code)
      matchType = Math.trunc(r.n)
      if (matchType !== 1 && matchType !== 0 && matchType !== -1) return err('#N/A')
    }
  }
  if (matchType === 0) {
    for (let i = 0; i < vec.length; i++) {
      const cell = vec[i] as unknown as CellVal
      if (isError(cell)) continue
      const fc: CellVal = (cell as CellVal).t === 'blank' ? ({ t: 's', v: '' } as unknown as CellVal) : cell as CellVal
      if (cellMatchesExact(fc, lookup)) return i + 1
    }
    return err('#N/A')
  }
  if (matchType === 1) {
    // largest ≤ lookup, ascending
    // ponytail: linear scan "last ≤", assumes ascending, upgrade when binary search needed.
    let best = -1
    for (let i = 0; i < vec.length; i++) {
      const cell = vec[i] as unknown as CellVal
      if (isError(cell)) continue
      const fc: CellVal = (cell as CellVal).t === 'blank' ? ({ t: 's', v: '' } as unknown as CellVal) : cell as CellVal
      let le = false
      if (lookup.t === 'n' && fc.t === 'n') le = fc.v <= lookup.v
      else if (lookup.t === 'n' || fc.t === 'n') le = false
      else {
        const ls = lookup.t === 's' ? lookup.v : lookup.t === 'b' ? (lookup.v ? 'TRUE' : 'FALSE') : ''
        const cs = fc.t === 's' ? fc.v : fc.t === 'b' ? (fc.v ? 'TRUE' : 'FALSE') : ''
        le = cs.toLowerCase() <= ls.toLowerCase()
      }
      if (le) best = i
    }
    if (best === -1) return err('#N/A')
    return best + 1
  }
  // matchType -1 : smallest ≥ lookup, descending
  // ponytail: linear scan for "last ≥" would be wrong for descending; scan for first from start where cell ≥ lookup and minimal; brute-force pick smallest ≥ by value ordering, upgrade when spec-perfect ordering needed.
  let bestIdx = -1
  let bestVal: CellVal | null = null
  for (let i = 0; i < vec.length; i++) {
    const cell = vec[i] as unknown as CellVal
    if (isError(cell)) continue
    const fc: CellVal = (cell as CellVal).t === 'blank' ? ({ t: 's', v: '' } as unknown as CellVal) : cell as CellVal
    let ge = false
    if (lookup.t === 'n' && fc.t === 'n') ge = fc.v >= lookup.v
    else if (lookup.t === 'n' || fc.t === 'n') ge = false
    else {
      const ls = lookup.t === 's' ? lookup.v : lookup.t === 'b' ? (lookup.v ? 'TRUE' : 'FALSE') : ''
      const cs = fc.t === 's' ? fc.v : fc.t === 'b' ? (fc.v ? 'TRUE' : 'FALSE') : ''
      ge = cs.toLowerCase() >= ls.toLowerCase()
    }
    if (!ge) continue
    if (bestIdx === -1) { bestIdx = i; bestVal = fc }
    else {
      // want smallest ≥ : pick smaller value
      const cmp = cellCompare(fc, bestVal as CellVal)
      if (cmp < 0) { bestIdx = i; bestVal = fc }
    }
  }
  if (bestIdx === -1) return err('#N/A')
  // For descending assumption, Excel returns position of smallest ≥ (which in descending order is last occurrence). Our brute-force smallest ≥ suffices for sorted descending.
  return bestIdx + 1
}

export const FUNCTIONS: Record<string, FormulaFn> = { SUM, AVERAGE, MIN, MAX, COUNT, COUNTA, PRODUCT, ROUND, ABS, INT, MOD, POWER, SQRT, IF, IFERROR, AND, OR, NOT, SUMIF, SUMIFS, COUNTIF, COUNTIFS, LEFT, RIGHT, MID, LEN, CONCAT, CONCATENATE, TEXTJOIN, UPPER, LOWER, TRIM, VLOOKUP, INDEX, MATCH, TODAY, NOW }
