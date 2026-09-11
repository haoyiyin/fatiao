/**
 * Run: node --input-type=module apps/desktop/src/renderer/src/output/editors/a1Ref.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import {
  REF_ERROR,
  columnIndex,
  columnName,
  formatA1Ref,
  parseA1Ref,
  parseA1Pos,
  shiftA1Ref,
  shiftFormula,
} from './a1Ref.ts'

let count = 0
function ok(cond, label) {
  assert.ok(cond, label)
  count++
  console.log('PASS:', label)
}

function assertRef(text, expected) {
  const ref = parseA1Ref(text)
  ok(ref !== null, `parse ${text} !== null`)
  ok(
    ref.start.col === expected.col &&
      ref.start.row === expected.row &&
      ref.start.colAbs === expected.colAbs &&
      ref.start.rowAbs === expected.rowAbs,
    `parse pos ${text}`,
  )
  if (expected.sheet !== undefined) ok(ref.sheet === expected.sheet, `sheet ${text}`)
  else ok(ref.sheet === undefined, `no sheet ${text}`)
  if (expected.range !== undefined) {
    ok(ref.end !== null && ref.end !== undefined, `range ${text} has end`)
    ok(
      ref.end.col === expected.range.col && ref.end.row === expected.range.row,
      `range end ${text}`,
    )
  } else ok(!ref.end, `not a range ${text}`)
  ok(formatA1Ref(ref) === text, `round-trip ${text}`)
}

function assertShift(formula, op, expected, label) {
  const got = shiftFormula(formula, op)
  ok(got === expected, label || `${formula} ${JSON.stringify(op)} -> ${expected} (got ${got})`)
}

//
// parse/serialize helpers
//
ok(columnIndex('A') === 0, 'columnIndex A')
ok(columnIndex('Z') === 25, 'columnIndex Z')
ok(columnIndex('AA') === 26, 'columnIndex AA')
ok(columnName(0) === 'A', 'columnName 0')
ok(columnName(26) === 'AA', 'columnName 26')
ok(parseA1Pos('$A1')?.colAbs === true, 'parse $A1 colAbs')

// Null inputs
ok(parseA1Ref('A1-') === null, 'reject A1-')
ok(parseA1Ref('My Sheet!A1') === null, 'reject unquoted spaced sheet')
ok(parseA1Ref('') === null, 'reject empty')
ok(parseA1Pos('nonsense') === null, 'parseA1Pos null on junk')

//
// Required identity inputs (round-trip examples sized to expose prefix quoting bugs)
//
assertRef('A1', { col: 0, row: 0, colAbs: false, rowAbs: false })
assertRef('$A$1', { col: 0, row: 0, colAbs: true, rowAbs: true })
assertRef('$A1', { col: 0, row: 0, colAbs: true, rowAbs: false })
assertRef('A$1', { col: 0, row: 0, colAbs: false, rowAbs: true })
ok(parseA1Ref('Sheet2!A1') !== null, 'parse Sheet2!A1')
ok(formatA1Ref(parseA1Ref('Sheet2!A1')) === 'Sheet2!A1', 'round-trip Sheet2!A1')
ok(formatA1Ref(parseA1Ref("'My Sheet'!A1:B2")) === "'My Sheet'!A1:B2", "round-trip 'My Sheet'!A1:B2")
ok(
  formatA1Ref(parseA1Ref("'O''Reilly'!A1")) === "'O''Reilly'!A1",
  "round-trip 'O''Reilly'!A1",
)
ok(parseA1Ref('A1:B2')?.end !== undefined, 'A1:B2 range')
ok(formatA1Ref(parseA1Ref('A1:B2')) === 'A1:B2', 'round-trip A1:B2')
ok(formatA1Ref(parseA1Ref('$A$1:$B$2')) === '$A$1:$B$2', 'round-trip $A$1:$B$2')

//
// Insert shifts ($ is ignored: the target cell itself moved — see the comment on shiftSingle)
// Both directions are pinned so a future reader will not silently "fix" $-semantics back.
// Note for future readers: $ only pins a coordinate while *copy-filling* a formula; it does NOT
// pin the coordinate across an insert/delete on the sheet. That in-formula copy behaviour lives
// in HYPERLINK.ts, not here, so leave this alone — Excel moves $A$1 when the sheet inserts.
// Each of the four pin shapes is exercised so _none_ can be misread as "only $A$1 moves".
//
assertShift('=$A$1', { kind: 'insertRow', at: 0 }, '=$A$2', '$A$1 moves (row insert)')
assertShift('=$A1', { kind: 'insertRow', at: 0 }, '=$A2', '$A1 moves (row insert)')
assertShift('=A$1', { kind: 'insertRow', at: 0 }, '=A$2', 'A$1 moves (row insert)')
assertShift('=$A$1', { kind: 'insertCol', at: 0 }, '=$B$1', '$A$1 moves (col insert)')

assertShift('=$A$1', { kind: 'insertRow', at: 2 }, '=$A$1', '$A$1 untouched before insert')
assertShift('=A10', { kind: 'insertRow', at: 10 }, '=A10', 'A10 untouched when insert is after it')
assertShift('=A10', { kind: 'insertRow', at: 9 }, '=A11', 'A10 at insertion point is shifted')
assertShift('=A1', { kind: 'insertRow', at: 1 }, '=A1', 'A1 untouched (row 0 < at 1)')
assertShift('=B1', { kind: 'insertCol', at: 1 }, '=C1', 'B1 at col insert point is shifted')

//
// Ranges: before / inside (grow) / after / span cases
//
assertShift('=SUM(A1:A3)', { kind: 'insertRow', at: 1 }, '=SUM(A1:A4)', 'range grows (insert inside)')
assertShift('=SUM(A1:A3)', { kind: 'insertRow', at: 0 }, '=SUM(A2:A4)', 'range shifts (insert before)')
assertShift('=SUM(A1:A3)', { kind: 'insertRow', at: 5 }, '=SUM(A1:A3)', 'range untouched (insert after)')
assertShift('=SUM(A1:C3)', { kind: 'insertCol', at: 0 }, '=SUM(B1:D3)', 'range shifts whole (col insert before)')
assertShift('=SUM(A1:C3)', { kind: 'insertCol', at: 1 }, '=SUM(A1:D3)', 'range grows (col insert inside)')
assertShift('=A1:B2', { kind: 'insertCol', at: 1 }, '=A1:C2', 'two-col range grows on inner col insert')

// Delete distinguishes ranges (shrink/clamp — deleted endpoints collapse "inward") from single
// cells (deleted cells become #REF!). Each assertion shows _which_ semantic it pins, so the split
// is not accidentally merged into one code path. Both branches are needed: a single cell really
// vanishes while a range really shrinks.
assertShift('=SUM(A1:A3)', { kind: 'deleteRow', at: 1, count: 1 }, '=SUM(A1:A2)', 'range shrinks (delete inside)')
assertShift('=SUM(A1:A3)', { kind: 'deleteRow', at: 2, count: 1 }, '=SUM(A1:A2)', 'range shrinks from end (clamp hi)')
assertShift('=SUM(A1:A3)', { kind: 'deleteRow', at: 0, count: 1 }, '=SUM(A1:A2)', 'range shrinks from start (delete first)')
assertShift('=A1:A2', { kind: 'deleteRow', at: 0, count: 2 }, '=#REF!', 'range vanishes (whole band deleted)')
assertShift('=A5', { kind: 'deleteRow', at: 4 }, '=#REF!', 'single cell in deleted band -> #REF!')
assertShift('=A5', { kind: 'deleteRow', at: 0 }, '=A4', 'single cell above deleted band shifts down')
assertShift('=A10', { kind: 'deleteRow', at: 2, count: 2 }, '=A8', 'single cell after band shifts up')
assertShift('=SUM(A1:A10)', { kind: 'deleteRow', at: 2, count: 2 }, '=SUM(A1:A8)', 'range after band shrinks by count')

// Deleting below or to the left of a reference must not affect it
assertShift('=A1:A3', { kind: 'deleteRow', at: 3, count: 1 }, '=A1:A3', 'range untouched (delete below range)')
assertShift('=A1', { kind: 'deleteCol', at: 1 }, '=A1', 'single col ref untouched (delete after it)')
assertShift('=B1:C3', { kind: 'deleteCol', at: 0 }, '=A1:B3', 'col range before insert shifts left on delete')
assertShift('=A1', { kind: 'deleteCol', at: 0 }, '=#REF!', 'single cell in deleted col -> #REF!')

//
// #REF! tokens in input vs output
//
assertShift('=#REF!', { kind: 'insertRow', at: 0 }, '=#REF!', '#REF! in input left alone')
assertShift('=X + #REF!', { kind: 'insertRow', at: 0 }, '=X + #REF!', '#REF! in longer input left alone')
assertShift('=A1 + #REF!', { kind: 'insertRow', at: 0 }, '=A2 + #REF!', '#REF! token not counted as a ref')
assertShift('=A1', { kind: 'deleteRow', at: 0 }, '=#REF!', '#REF! produced by delete')

//
// Quoted-string immunity (rewriting only real refs)
//
assertShift('="A1"', { kind: 'insertRow', at: 0 }, '="A1"', '=\"A1\" string untouched')
assertShift('=IF(A1>0,"A1",A2)', { kind: 'insertRow', at: 0 }, '=IF(A2>0,"A1",A3)', 'IF example: only real refs move')
assertShift('="""A1"""', { kind: 'insertRow', at: 0 }, '="""A1"""', 'escaped quotes string untouched')

//
// Cross-sheet abstention (and why — a prefixed reference addresses a layout this function does
// not know about, so it must not be guessed at; see the ponytail on shiftA1Ref).
//
assertShift('=Sheet2!A1', { kind: 'insertRow', at: 0 }, '=Sheet2!A1', 'Sheet2!A1 untouched (cross-sheet)')
assertShift(
  "=Sheet2!A1+'My Sheet'!B2",
  { kind: 'insertRow', at: 0 },
  "=Sheet2!A1+'My Sheet'!B2",
  "'My Sheet'!B2 prefix untouched too",
)
assertShift('=A1+Sheet2!A1', { kind: 'insertRow', at: 0 }, '=A2+Sheet2!A1', 'current sheet moves, cross-sheet does not')

//
// Multi-count insert / delete
//
assertShift('=A1', { kind: 'insertRow', at: 0, count: 3 }, '=A4', 'multi-count insert row by 3')
assertShift('=A1', { kind: 'insertCol', at: 0, count: 5 }, '=F1', 'multi-count insert col by 5')
assertShift('=A1:A5', { kind: 'deleteRow', at: 1, count: 3 }, '=A1:A2', 'range multi-delete shrinks by 3 rows')
assertShift('=A1 + B10', { kind: 'deleteRow', at: 2, count: 5 }, '=A1 + B5', 'multi-delete shifts survivors by count')

//
// Several refs in one formula
//
assertShift('=A1+B2+C3', { kind: 'insertRow', at: 1 }, '=A1+B3+C4', 'three refs, same insert')
assertShift('=SUM(A1:A3)+SUM(B1:B3)', { kind: 'insertRow', at: 1 }, '=SUM(A1:A4)+SUM(B1:B4)', 'two ranges grow together')
assertShift('=A1&B1', { kind: 'insertCol', at: 0, count: 1 }, '=B1&C1', 'col insert shifts both sides of &')

//
// Structural chars / no-ref passthrough
//
assertShift(
  '=SUM( A1 , B2 )',
  { kind: 'insertRow', at: 0 },
  '=SUM( A2 , B3 )',
  'whitespace preserved, refs shifted',
)
assertShift('=42', { kind: 'insertRow', at: 0 }, '=42', 'no-ref formula unchanged')
assertShift('=A42', { kind: 'insertRow', at: 90 }, '=A42', 'no shift when insert is far past refs')

//
// Edge case: function-like names that _look_ like a ref
//
assertShift('=LOG10(A1)', { kind: 'insertRow', at: 0 }, '=LOG10(A2)', 'LOG10 (...) is a func, A1 inside shifts')
assertShift('=SUMAR(D2:E2)', { kind: 'insertRow', at: 0 }, '=SUMAR(D3:E3)', 'localized name before parens is not a ref')

//
// Direct shiftA1Ref coverage
//
{
  const ref = parseA1Ref('$A$1')
  ok(ref !== null, 'direct parse $A$1 for shiftA1Ref')
  ok(
    shiftA1Ref(ref, { kind: 'insertRow', at: 0 }).start.row === 1,
    'shiftA1Ref $A$1 insertRow',
  )
  ok(shiftA1Ref(ref, { kind: 'insertRow', at: 2 }).start.row === 0, 'shiftA1Ref $A$1 before insert')
  ok(shiftA1Ref(ref, { kind: 'deleteRow', at: 0 }) === null, 'shiftA1Ref deleted cell -> null')
  ok(
    shiftA1Ref(parseA1Ref('Sheet2!A1'), { kind: 'insertRow', at: 0 }).start.row === 0,
    'shiftA1Ref cross-sheet abstains',
  )
  ok(shiftA1Ref(parseA1Ref('A1:A3'), { kind: 'insertRow', at: 1 }).end.row === 3, 'shiftA1Ref range grows')
  ok(shiftA1Ref(parseA1Ref('A1:A2'), { kind: 'deleteRow', at: 0, count: 2 }) === null, 'shiftA1Ref range gone')
}

console.log(`OK (${count} assertions)`)
