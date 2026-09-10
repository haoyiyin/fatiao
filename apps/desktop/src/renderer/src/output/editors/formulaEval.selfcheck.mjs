/**
 * Run: node apps/desktop/src/renderer/src/output/editors/formulaEval.selfcheck.mjs
 * Covers: formulaEval lexer/Pratt parser/evaluator + builtins SUM/IF
 */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function ok(cond, label) {
  try {
    assert.ok(cond, label)
    console.log('PASS', label)
  } catch (e) {
    console.log('FAIL', label)
    throw e
  }
}

const { createJiti } = await import('jiti')
const j = createJiti(import.meta.url, { fsCache: false })
const mod = await j.import('./formulaEval.ts')
const { colToIndex, indexToCol, parseA1, createEvalContext, evaluateFormula } = mod

// stub helpers
function makeHost(cells, sheets = ['Sheet1']) {
  const map = new Map(Object.entries(cells))
  const def = sheets[0]
  return {
    sheetNames: () => sheets,
    getCell: (sheet, row, col) => {
      const a1 = indexToCol(col) + String(row + 1)
      const k1 = sheet + '!' + a1
      if (map.has(k1)) return map.get(k1)
      if (sheet === def && map.has(a1)) return map.get(a1)
      const k3 = sheet + ':' + row + ',' + col
      if (map.has(k3)) return map.get(k3)
      return undefined
    },
  }
}
function ev(src, host) {
  return evaluateFormula(src, host ?? makeHost({}))
}

// 1. colToIndex / indexToCol round-trip
{
  const cases = [
    ['A', 0],
    ['Z', 25],
    ['AA', 26],
    ['AB', 27],
    ['ZZ', 701],
    ['AAA', 702],
  ]
  for (const [letters, idx] of cases) {
    ok(colToIndex(letters) === idx, `colToIndex ${letters} === ${idx}`)
    ok(indexToCol(idx) === letters, `indexToCol ${idx} === ${letters}`)
    ok(indexToCol(colToIndex(letters)) === letters, `round-trip colToIndex->indexToCol ${letters}`)
    ok(colToIndex(indexToCol(idx)) === idx, `round-trip indexToCol->colToIndex ${idx}`)
  }
}

// 2. precedence & operators
{
  ok(ev('=1+2*3').t === 'n' && ev('=1+2*3').v === 7, '1+2*3 -> 7')
  ok(ev('=2^3^2').t === 'n' && ev('=2^3^2').v === 512, '2^3^2 -> 512 right-assoc')
  ok(ev('=-2^2').t === 'n' && ev('=-2^2').v === -4, '-2^2 -> -4')
  ok(ev('=50%').t === 'n' && ev('=50%').v === 0.5, '50% -> 0.5')
  const ab = ev('="a"&"b"')
  ok(ab.t === 's' && ab.v === 'ab', '"a"&"b" -> "ab"')
  const lt = ev('=1<2')
  ok(lt.t === 'b' && lt.v === true, '1<2 -> true')
  const ne = ev('=1<>1')
  ok(ne.t === 'b' && ne.v === false, '1<>1 -> false')
}

// 3. absolute refs + range SUM
{
  const a1 = parseA1('A1')
  ok(a1 && a1.row === 0 && a1.col === 0 && a1.absRow === false && a1.absCol === false, 'parseA1 A1 abs flags')
  const absBoth = parseA1('$A$1')
  ok(absBoth && absBoth.absRow === true && absBoth.absCol === true, 'parseA1 $A$1')
  const aDollarRow = parseA1('A$1')
  ok(aDollarRow && aDollarRow.absRow === true && aDollarRow.absCol === false, 'parseA1 A$1')
  const dollarCol = parseA1('$A1')
  ok(dollarCol && dollarCol.absRow === false && dollarCol.absCol === true, 'parseA1 $A1')
  // range A1:A3 through SUM
  const h = makeHost({ A1: { t: 'n', v: 1 }, A2: { t: 'n', v: 2 }, A3: { t: 'n', v: 3 } })
  const r = evaluateFormula('=SUM(A1:A3)', h)
  ok(r.t === 'n' && r.v === 6, 'SUM(A1:A3) -> 6 via absolute-ref-aware range')
}

// 4. cross-sheet
{
  const h2 = makeHost({ 'Sheet2!A1': { t: 'n', v: 42 } }, ['Sheet1', 'Sheet2'])
  const r1 = evaluateFormula('=Sheet2!A1', h2)
  ok(r1.t === 'n' && r1.v === 42, "Sheet2!A1 resolves")
  const hq = makeHost({ 'My Sheet!A1': { t: 'n', v: 99 } }, ['Sheet1', 'My Sheet'])
  const r2 = evaluateFormula("='My Sheet'!A1", hq)
  ok(r2.t === 'n' && r2.v === 99, "'My Sheet'!A1 resolves")
}

// 5. error codes
{
  const d0 = ev('=1/0')
  ok(d0.t === 'e' && d0.code === '#DIV/0!', '1/0 -> #DIV/0!')
  const v0 = ev('="a"+1')
  ok(v0.t === 'e' && v0.code === '#VALUE!', '"a"+1 -> #VALUE!')
  const ref = ev('=Nope!A1', makeHost({}, ['Sheet1']))
  ok(ref.t === 'e' && ref.code === '#REF!', 'ref to non-existent sheet -> #REF!')
  const nm = ev('=FOO(1)')
  ok(nm.t === 'e' && nm.code === '#NAME?', 'FOO(1) -> #NAME?')
  // self-referencing cycle via createEvalContext
  const host = {
    sheetNames: () => ['Sheet1'],
    getCell: (s, r, c) => {
      if (s === 'Sheet1' && r === 0 && c === 0) return { t: 's', v: '=A1' }
      return undefined
    },
  }
  const ctx = createEvalContext(host)
  const cyc = ctx.evaluateCell('Sheet1', 0, 0)
  ok(cyc.t === 'e' && cyc.code === '#CYCLE!', 'self-referencing A1 -> #CYCLE! via createEvalContext')
}

// 6. SUM and IF through stub host
{
  const h = makeHost({ A1: { t: 'n', v: 1 }, A2: { t: 'n', v: 2 }, A3: { t: 'n', v: 3 } })
  const s = evaluateFormula('=SUM(A1:A3)', h)
  ok(s.t === 'n' && s.v === 6, 'SUM(A1:A3) -> 6')
  const hPos = makeHost({ A1: { t: 'n', v: 5 } })
  const y = evaluateFormula('=IF(A1>0,"y","n")', hPos)
  ok(y.t === 's' && y.v === 'y', 'IF(A1>0,"y","n") true -> "y"')
  const hNeg = makeHost({ A1: { t: 'n', v: -1 } })
  const n = evaluateFormula('=IF(A1>0,"y","n")', hNeg)
  ok(n.t === 's' && n.v === 'n', 'IF(A1>0,"y","n") false -> "n"')
}

// 7. blank sentinel: every missing cell must surface as blank (not numeric 0)
//    verified against Excel behaviour with only A1=1 present
{
  // wire FUNCTIONS so COUNT/COUNTA/AVERAGE/COUNTIF route through same evaluateCell->blank path
  const fnMod2 = await j.import('./formulaFunctions.ts')
  const { FUNCTIONS } = fnMod2
  const blankHost = makeHost({ A1: { t: 'n', v: 1 } })
  function evWithFns(src) { return evaluateFormula(src, blankHost, { functions: FUNCTIONS }) }
  function expectCode(src, code, label) {
    const r = evWithFns(src)
    ok(r.t === 'e' && r.code === code, label + ` => ${code} got ${JSON.stringify(r)}`)
  }
  function expectVal(src, t, v, label) {
    const r = evWithFns(src)
    ok(r.t === t && (t === 'n' ? r.v === v : t === 's' ? r.v === v : t === 'b' ? r.v === v : false), label + ` got ${JSON.stringify(r)}`)
  }
  // COUNT ignores blanks; COUNTA ignores blanks; AVERAGE over blanks only -> #DIV/0!
  expectVal('=COUNT(A2:A5)', 'n', 0, 'COUNT(A2:A5) all blanks -> 0')
  expectVal('=COUNTA(A2:A5)', 'n', 0, 'COUNTA(A2:A5) all blanks -> 0')
  expectCode('=AVERAGE(A2:A5)', '#DIV/0!', 'AVERAGE(A2:A5) all blanks -> #DIV/0!')
  expectVal('=AVERAGE(A1:A2)', 'n', 1, 'AVERAGE(A1:A2) with A2 blank -> 1 (not 0.5)')
  expectVal('=A2&"x"', 's', 'x', 'blank & "x" -> "x" (not "0x")')
  expectVal('=A2=""', 'b', true, 'blank = "" -> true')
  expectVal('=COUNTIF(A2:A5,"<>")', 'n', 0, 'COUNTIF(A2:A5,"<>") blanks -> 0')
  // also via createEvalContext path
  {
    const ctx = createEvalContext(blankHost, { functions: FUNCTIONS })
    const r1 = ctx.evaluateFormula('=COUNT(A2:A5)')
    ok(r1.t === 'n' && r1.v === 0, 'ctx COUNT(A2:A5) -> 0')
    const r2 = ctx.evaluateCell('Sheet1', 1, 0) // A2 blank sentinel
    ok((r2).t === 'blank', 'ctx evaluateCell(A2) -> blank sentinel')
    const r3 = ctx.evaluateFormula('=A2=""')
    ok(r3.t === 'b' && r3.v === true, 'ctx blank = "" -> true')
  }
  // arithmetic identity: blank -> 0 only in arithmetic, not stored as 0
  expectVal('=A2+1', 'n', 1, 'blank + 1 -> 1')
  expectVal('=A2*5', 'n', 0, 'blank * 5 -> 0')
}

// 8. cross-sheet case-insensitive + canonical name resolution
{
  const h = makeHost({ 'My Sheet!A1': { t: 'n', v: 99 }, 'Sheet2!A1': { t: 'n', v: 7 } }, ['Sheet1', 'Sheet2', 'My Sheet'])
  const a = evaluateFormula('=sheet2!A1', h)
  ok(a.t === 'n' && a.v === 7, 'sheet2!A1 lowercase resolves (case-insensitive)')
  const b = evaluateFormula('=SHEET2!A1', h)
  ok(b.t === 'n' && b.v === 7, 'SHEET2!A1 uppercase resolves')
  const c = evaluateFormula("='my sheet'!A1", h)
  ok(c.t === 'n' && c.v === 99, "'my sheet'!A1 quoted lowercase resolves")
  const d = evaluateFormula("='MY SHEET'!A1", h)
  ok(d.t === 'n' && d.v === 99, "'MY SHEET'!A1 quoted uppercase resolves")
  const e = evaluateFormula('=Sheet2!A1:Sheet2!A2', h)
  // range case via evaluateCell path — sheet2 lowercase too
  const f = evaluateFormula('=SUM(sheet2!A1:A1)', h)
  ok(f.t === 'n' && f.v === 7, 'SUM(sheet2!A1:A1) lowercase range resolves')
}

// 9. nud at EOF: missing operand must error, not silently 0; trailing comma in args is ignored
{
  const e1 = ev('=1+')
  ok(e1.t === 'e' && e1.code === '#VALUE!', '=1+ -> #VALUE! (not 1)')
  const fnMod3 = await j.import('./formulaFunctions.ts')
  const { FUNCTIONS: F3 } = fnMod3
  const s = evaluateFormula('=SUM(1,)', makeHost({}), { functions: F3 })
  ok(s.t === 'n' && s.v === 1, 'SUM(1,) trailing comma -> 1 (not #VALUE!)')
  const s2 = evaluateFormula('=SUM(1,,2)', makeHost({}), { functions: F3 })
  ok(s2.t === 'n' && s2.v === 3, 'SUM(1,,2) elided middle still sums')
}

// 10. unbounded range cap
{
  const capMod = await j.import('./formulaEval.ts')
  ok(typeof capMod.MAX_RANGE_CELLS === 'number' && capMod.MAX_RANGE_CELLS > 0, 'MAX_RANGE_CELLS exported')
  ok(capMod.MAX_RANGE_CELLS >= 10000 && capMod.MAX_RANGE_CELLS <= 200000, `MAX_RANGE_CELLS ${capMod.MAX_RANGE_CELLS} in [10k,200k]`)
  // exact cap still ok; cap+1 via cols must #REF!  — pick a thin range that crosses the boundary
  // Use a single-row range so (rows=1, cols = cap+1) trips the cap with minimal allocation
  const { indexToCol: i2c } = capMod
  const colsOk = capMod.MAX_RANGE_CELLS // 1 x N where N == cap -> ok
  const colsOver = capMod.MAX_RANGE_CELLS + 1
  // 50k cols is ZZ-ish would exceed column limit? Column index 50000 -> beyond ZZ9999 but still tokenisable; cap test uses row count instead for big col?
  // Easier: use many rows with 1 col: A1:A{cap} vs A1:A{cap+1}
  const okRows = capMod.MAX_RANGE_CELLS
  const overRows = capMod.MAX_RANGE_CELLS + 1
  const h = makeHost({})
  const fnMod4 = await j.import('./formulaFunctions.ts')
  const { FUNCTIONS: F4 } = fnMod4
  const rOk = evaluateFormula(`=SUM(A1:A${okRows})`, h, { functions: F4 })
  ok(rOk.t === 'n' && rOk.v === 0, `SUM(A1:A${okRows}) at cap -> 0 (not #REF!)`)
  const rOver = evaluateFormula(`=SUM(A1:A${overRows})`, h, { functions: F4 })
  ok(rOver.t === 'e' && rOver.code === '#REF!', `SUM(A1:A${overRows}) over cap -> #REF!`)
  // the reviewer's example: ~456k cells must also be #REF!
  const huge = evaluateFormula('=SUM(A1:ZZ9999)', h, { functions: F4 })
  ok(huge.t === 'e' && huge.code === '#REF!', 'SUM(A1:ZZ9999) huge -> #REF!')
}

console.log('formulaEval.selfcheck: all passed')
