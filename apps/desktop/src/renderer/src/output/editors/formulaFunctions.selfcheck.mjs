/**
 * Run: node apps/desktop/src/renderer/src/output/editors/formulaFunctions.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { createJiti } = await import('jiti')
const j = createJiti(import.meta.url, { fsCache: false })
const evalMod = await j.import('./formulaEval.ts')
const fnMod = await j.import('./formulaFunctions.ts')
const { evaluateFormula, createEvalContext } = evalMod
const { FUNCTIONS, setNowProvider } = fnMod

function makeHost(cells, sheets = ['Sheet1']) {
  const { indexToCol } = evalMod
  const map = new Map(Object.entries(cells))
  const def = sheets[0]
  return {
    sheetNames: () => sheets,
    getCell: (sheet, row, col) => {
      const a1 = indexToCol(col) + String(row + 1)
      const k1 = sheet + '!' + a1
      if (map.has(k1)) return map.get(k1)
      if (sheet === def && map.has(a1)) return map.get(a1)
      return undefined
    },
  }
}
const host = makeHost({
  A1: { t: 'n', v: 1 }, A2: { t: 'n', v: 2 }, A3: { t: 'n', v: 3 },
  B1: { t: 's', v: 'hi' }, B2: { t: 'b', v: true },
  C1: { t: 'n', v: 10 },
})

// pin clock for deterministic TODAY/NOW
const fixedDate = new Date(2024, 0, 15, 12, 34, 56)
setNowProvider(() => fixedDate)
const baseUtcDay = Math.floor(Date.UTC(1899, 11, 30) / 86400000)
const fixedUtcDay = Math.floor(Date.UTC(fixedDate.getFullYear(), fixedDate.getMonth(), fixedDate.getDate()) / 86400000)
const todaySerial = fixedUtcDay - baseUtcDay
const nowSerial = todaySerial + (fixedDate.getHours()*3600 + fixedDate.getMinutes()*60 + fixedDate.getSeconds() + fixedDate.getMilliseconds()/1000)/86400

const host2 = makeHost({
  A10: { t: 'n', v: 1 }, B10: { t: 's', v: 'a' },
  A11: { t: 'n', v: 2 }, B11: { t: 's', v: 'b' },
  A12: { t: 'n', v: 3 }, B12: { t: 's', v: 'c' },
  A13: { t: 'n', v: 10 }, B13: { t: 's', v: 'd' },
  D10: { t: 's', v: 'Apple' }, E10: { t: 's', v: 'fruit' },
  D11: { t: 's', v: 'Banana' }, E11: { t: 's', v: 'yellow' },
  G10: { t: 'n', v: 1 }, G11: { t: 'n', v: 2 }, G12: { t: 'n', v: 3 },
  H10: { t: 'n', v: 10 }, H11: { t: 'n', v: 5 }, H12: { t: 'n', v: 1 },
})
// hosts for boolean/range distinction
const hostBool = makeHost({ A1: { t: 'b', v: true } })
const hostMixed = makeHost({ A1: { t: 'n', v: 1 }, A2: { t: 'b', v: true }, A3: { t: 's', v: 'hi' } })
const hostBlankAvg = makeHost({ A1: { t: 'n', v: 1 } }) // A2 is blank
const hostCountIfNumText = makeHost({ A1: { t: 'n', v: 5 }, A2: { t: 's', v: '5' }, A3: { t: 's', v: 'hello' } })

function ev(src) { return evaluateFormula(src, host, { functions: FUNCTIONS }) }
function ev2(src) { return evaluateFormula(src, host2, { functions: FUNCTIONS }) }
function evBool(src) { return evaluateFormula(src, hostBool, { functions: FUNCTIONS }) }
function evMixed(src) { return evaluateFormula(src, hostMixed, { functions: FUNCTIONS }) }
function evBlankAvg(src) { return evaluateFormula(src, hostBlankAvg, { functions: FUNCTIONS }) }
function evNumText(src) { return evaluateFormula(src, hostCountIfNumText, { functions: FUNCTIONS }) }
function val(r) {
  if (r.t === 'e') return r.code
  if (r.t === 'n') return r.v
  if (r.t === 's') return r.v
  if (r.t === 'b') return r.v
  return r
}
function eq(a,b){
  if (typeof a === 'number' && typeof b === 'number') {
    if (Object.is(a,-0)) a=0; if (Object.is(b,-0)) b=0
    if (Number.isNaN(a) && Number.isNaN(b)) return true
    return Math.abs(a-b) < 1e-9
  }
  return Object.is(a,b)
}

const cases = [
  ['=SUM(1,2,3)', 6],
  ['=SUM(A1:A3)', 6],
  ['=AVERAGE(2,4)', 3],
  ['=AVERAGE()', '#DIV/0!'],
  ['=MIN(5,2,9)', 2],
  ['=MAX(5,2,9)', 9],
  ['=MIN()', 0],
  ['=MAX()', 0],
  ['=COUNT(1,"a",TRUE)', 2],
  ['=COUNTA(1,"a","")', 3],
  ['=PRODUCT(2,3,4)', 24],
  ['=ROUND(2.5,0)', 3],
  ['=ROUND(-2.5,0)', -3],
  ['=ROUND(1.235,2)', 1.24],
  ['=ABS(-5)', 5],
  ['=INT(2.9)', 2],
  ['=INT(-2.1)', -3],
  ['=MOD(-1,3)', 2],
  ['=MOD(10,3)', 1],
  ['=POWER(2,10)', 1024],
  ['=SQRT(9)', 3],
  ['=SQRT(-1)', '#NUM!'],
  ['=IF(1>0,"y","n")', 'y'],
  ['=IF(0,"y","n")', 'n'],
  ['=IFERROR(1/0,"x")', 'x'],
  ['=IFERROR(5, "x")', 5],
  ['=AND(TRUE,TRUE)', true],
  ['=AND(TRUE,FALSE)', false],
  ['=OR(FALSE,FALSE)', false],
  ['=OR(FALSE,TRUE)', true],
  ['=NOT(FALSE)', true],
  ['=NOT(TRUE)', false],
  // blank/text ignoring in range via SUM
  ['=SUM(A1:A3,B1)', 6],
  // conditional
  ['=SUMIF(A1:A3,">1")', 5],
  ['=SUMIF(A1:A3,">=2")', 5],
  ['=SUMIF(A1:A3,"<>2")', 4],
  ['=SUMIF(A1:A3,">5")', 0],
  ['=COUNTIF(A1:A3,">1")', 2],
  ['=COUNTIF(A1:A3,"<>2")', 2],
  ['=COUNTIF(B1:B2,"h*")', 1],
  ['=COUNTIF(B1:B2,"?i")', 1],
  ['=COUNTIF(B1:B2,"HI")', 1],
  ['=COUNTIF(B1:B2,"<>")', 2],
  ['=COUNTIF(B1:B2,"<>hi")', 1],
  ['=SUMIFS(A1:A3,A1:A3,">=2",A1:A3,"<=3")', 5],
  ['=SUMIFS(A1:A3,A1:A3,">1",B1:B2,"h*")', '#VALUE!'],
  ['=COUNTIFS(A1:A3,">1",A1:A3,"<3")', 1],
  ['=COUNTIFS(A1:A3,">1",B1:B1,"hi")', '#VALUE!'],
  // text
  ['=LEFT("hello",2)', 'he'],
  ['=LEFT("hello")', 'h'],
  ['=LEFT("hi",10)', 'hi'],
  ['=LEFT("hi",-1)', '#VALUE!'],
  ['=RIGHT("hello",2)', 'lo'],
  ['=RIGHT("hello",0)', ''],
  ['=RIGHT("hi",-1)', '#VALUE!'],
  ['=MID("hello",2,3)', 'ell'],
  ['=MID("hello",0,2)', '#VALUE!'],
  ['=MID("hello",2,-1)', '#VALUE!'],
  ['=MID("hello",10,2)', ''],
  ['=LEN("hello")', 5],
  ['=LEN("")', 0],
  ['=LEN(123)', 3],
  ['=CONCAT("a","b",A1)', 'ab1'],
  ['=CONCATENATE("x","y")', 'xy'],
  ['=CONCAT(A1:A3)', '123'],
  ['=TEXTJOIN(",",TRUE,"a","", "b")', 'a,b'],
  ['=TEXTJOIN(",",FALSE,"a","", "b")', 'a,,b'],
  ['=TEXTJOIN("-",TRUE,A1:A3)', '1-2-3'],
  ['=UPPER("hi")', 'HI'],
  ['=LOWER("HI")', 'hi'],
  ['=TRIM("  a  b  c  ")', 'a b c'],
  // divergence: TRIM NBSP
  ['=TRIM("a' + String.fromCharCode(0x00A0) + ' b")', 'a b'],
  // TRIM internal collapse is the same case as above
  // boolean/range distinction (matrix vs scalar)
  ['=SUM(TRUE)', 1],
  ['=SUM(1,"a",TRUE)', 2],
  ['=SUM(A1)', 1, 'hostBool'],
  ['=SUM(A1:A3)', 1, 'hostMixed'],
  ['=COUNT(A1:A3)', 1, 'hostMixed'],
  ['=COUNT(A1)', 1, 'hostBool'],
  ['=COUNTA("a",TRUE)', 2],
  ['=COUNTA(A1:A3)', 3, 'hostMixed'],
  ['=AVERAGE(1,0)', 0.5],
  ['=AVERAGE(A1:A2)', 1, 'hostBlankAvg'],
  ['=COUNTIF(A1:A3,"=5")', 1, 'hostCountIfNumText'],
  // CONCAT with booleans
  ['=CONCAT(TRUE,FALSE)', 'TRUEFALSE'],
  // lookup/date — host2
  ['=VLOOKUP(2, A10:B13, 2, FALSE)', 'b'],
  ['=VLOOKUP("apple", D10:E11, 2, FALSE)', 'fruit'],
  ['=VLOOKUP("A*", D10:E11, 2, FALSE)', 'fruit'],
  ['=VLOOKUP(99, A10:B13, 2, FALSE)', '#N/A'],
  ['=VLOOKUP(1, A10:B13, 5, FALSE)', '#REF!'],
  ['=VLOOKUP(1, A10:B13, 0, FALSE)', '#VALUE!'],
  ['=VLOOKUP(4, A10:B13, 2)', 'c'],
  ['=VLOOKUP(2, A10:B13, 2, TRUE)', 'b'],
  ['=INDEX(A10:B13, 2, 2)', 'b'],
  ['=INDEX(A10:B13, 10, 1)', '#REF!'],
  ['=INDEX(G10:G12, 2)', 2],
  ['=MATCH(2, G10:G12, 0)', 2],
  ['=MATCH("A*", D10:D11, 0)', 1],
  ['=MATCH(2.5, G10:G12, 1)', 2],
  ['=MATCH(6, H10:H12, -1)', 1],
  ['=TODAY()', todaySerial],
  ['=NOW()', nowSerial],
]

let pass=0, fail=0
for (const [src, expected, hostTag] of cases) {
  let r
  if (hostTag === 'hostBool') r = evBool(src)
  else if (hostTag === 'hostMixed') r = evMixed(src)
  else if (hostTag === 'hostBlankAvg') r = evBlankAvg(src)
  else if (hostTag === 'hostCountIfNumText') r = evNumText(src)
  else {
    const useHost2 = /A10|B1[0-3]|D1[01]|E1[01]|G10|H10|TODAY|NOW/.test(src)
    r = useHost2 ? ev2(src) : ev(src)
  }
  const got = val(r)
  const ok = eq(got, expected)
  if (ok) { console.log(`PASS: ${src} => ${JSON.stringify(got)}`); pass++ }
  else { console.log(`FAIL: ${src} => ${JSON.stringify(got)} expected ${JSON.stringify(expected)} raw=${JSON.stringify(r)}`); fail++ }
}
console.log(`formulaFunctions.selfcheck: ${pass}/${cases.length} passed`)
if (fail) process.exit(1)
console.log('formulaFunctions.selfcheck: all passed')
// restore clock
setNowProvider(() => new Date())
