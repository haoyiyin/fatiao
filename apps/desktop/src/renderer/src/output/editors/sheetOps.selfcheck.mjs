/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/sheetOps.selfcheck.mjs
 * Covers: sheetOps structural helpers — pure, no React/DOM — and formula rewriting via shiftFormula.
 */
import assert from 'node:assert/strict'

const { insertRowAt, deleteRowAt, insertColAt, deleteColAt } = await import('./sheetOps.ts')
const { shiftFormula } = await import('./a1Ref.ts')
const { evaluateFormula } = await import('./formulaEval.ts')
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function ok(cond, label) {
  assert.ok(cond, label)
  console.log('PASS', label)
}
function eq(a, b, label) {
  assert.deepStrictEqual(a, b, label)
  console.log('PASS', label)
}

ok(existsSync(join(here, 'sheetOps.ts')), 'sheetOps.ts exists')
{
  const src = readFileSync(join(here, 'sheetOps.ts'), 'utf8')
  ok(!/from\s+'react'/.test(src), 'sheetOps has no React import')
  ok(!/document\s*\./.test(src) && !/window\s*\./.test(src), 'sheetOps has no DOM access')
  ok(/from\s+'.\/a1Ref'/.test(src) && /shiftFormula/.test(src), 'sheetOps imports shiftFormula')
  ok(/export function insertRowAt/.test(src), 'exports insertRowAt')
  ok(/export function deleteRowAt/.test(src), 'exports deleteRowAt')
  ok(/export function insertColAt/.test(src), 'exports insertColAt')
  ok(/export function deleteColAt/.test(src), 'exports deleteColAt')
  ok(/ponytail: adjacency expansion unresolved/.test(src), 'has adjacency ponytail note')
  ok(!/formulas are NOT rewritten/.test(src), 'old stale ponytail removed from sheetOps (new comment replaces it)')
}
{
  const se = readFileSync(join(here, 'SheetEditor.tsx'), 'utf8')
  ok(se.includes("from './sheetOps'"), 'SheetEditor imports from sheetOps')
  ok(!/function insertRowAt/.test(se), 'SheetEditor no longer defines insertRowAt inline')
  ok(!/function deleteRowAt/.test(se), 'SheetEditor no longer defines deleteRowAt inline')
  ok(!/function insertColAt/.test(se), 'SheetEditor no longer defines insertColAt inline')
  ok(!/function deleteColAt/.test(se), 'SheetEditor no longer defines deleteColAt inline')
  ok(/Structural row\/column ops live in sheetOps/.test(se), 'SheetEditor has updated comment about sheetOps')
  ok(!/ponytail: formulas are NOT rewritten/.test(se), 'SheetEditor stale ponytail removed')
  // still uses structural kind
  ok(/commitTab\(nextTab,\s*'structural'\)/.test(se), 'SheetEditor still commits structural ops with kind structural')
}

// helpers
function makeTab(cells, extra = {}) {
  const maxRow = cells.length ? Math.max(...cells.map(c => c.row + 1)) : 0
  const maxCol = cells.length ? Math.max(...cells.map(c => c.col + 1)) : 0
  return { name: 'Sheet1', cells, maxRow: extra.maxRow ?? maxRow, maxCol: extra.maxCol ?? maxCol, ...extra }
}
function hostFrom(tab) {
  const m = new Map()
  for (const c of tab.cells) {
    const key = `${c.col}-${c.row}`
    // store value lookup by row/col via getCell
    m.set(`${c.row},${c.col}`, c)
  }
  return {
    sheetNames: () => ['Sheet1'],
    getCell: (sheet, row, col) => {
      const cell = tab.cells.find(x => x.row === row && x.col === col)
      if (!cell) return undefined
      if (cell.formula !== undefined) return { t: 's', v: `=${cell.formula}` }
      return cell.value
    },
  }
}

// 1. inserting a row moves cell values and their ref/row
{
  const tab = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
    { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 2 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 's', v: 'x' } },
  ])
  const out = insertRowAt(tab, 1)
  eq(out.cells.find(c => c.value.v === 1)?.row, 0, 'insertRowAt: A1 stays row 0')
  eq(out.cells.find(c => c.value.v === 1)?.ref, 'A1', 'insertRowAt: A1 ref stays A1')
  eq(out.cells.find(c => c.value.v === 2)?.row, 2, 'insertRowAt: A2 shifts to row 2')
  eq(out.cells.find(c => c.value.v === 2)?.ref, 'A3', 'insertRowAt: A2 ref becomes A3')
  eq(out.cells.find(c => c.value.v === 'x')?.row, 0, 'insertRowAt: B1 row unchanged (before insert)')
  eq(out.maxRow, tab.maxRow + 1, 'insertRowAt: maxRow grows by 1')
  assert.notStrictEqual(out, tab, 'insertRowAt is immutable (new object)')
  assert.notStrictEqual(out.cells, tab.cells, 'insertRowAt creates new cells array')
}

// 2. formula below insertion point is rewritten and still computes same logical result
{
  // A1=1, A2=2, B1 =SUM(A1:A2)  -> 3; insert row at 1 (between A1 and A2)
  // After: A1=1 stays, A2 moves to A3=2, B1 formula should become SUM(A1:A3) -> still 3
  const tab = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
    { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 2 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 0 }, formula: 'SUM(A1:A2)' },
  ])
  const hostBefore = hostFrom(tab)
  const before = evaluateFormula('=SUM(A1:A2)', hostBefore)
  ok(before.t === 'n' && before.v === 3, 'pre-insert SUM(A1:A2)=3')
  const out = insertRowAt(tab, 1)
  const b1 = out.cells.find(c => c.col === 1 && c.row === 0)
  ok(b1 && b1.formula === 'SUM(A1:A3)', 'insertRowAt rewrites SUM(A1:A2) -> SUM(A1:A3) when row inserted inside range')
  const hostAfter = hostFrom(out)
  // B1 formula after shift should evaluate to same logical sum (1+2)
  const after = evaluateFormula(`=${b1.formula}`, hostAfter)
  ok(after.t === 'n' && after.v === 3, 'post-insert rewritten formula still evaluates to 3')
}

// 3. $-anchored refs move too
{
  const tab = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 5 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 0 }, formula: '$A$1+1' },
  ])
  const out = insertRowAt(tab, 0)
  const b1 = out.cells.find(c => c.col === 1)
  ok(b1.formula === '$A$2+1', '$A$1 shifts to $A$2 on insertRow at 0 ($ anchors do not freeze across structural edits)')
  // also column anchored
  const tab2 = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 5 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 0 }, formula: '$A1+1' },
  ])
  const out2 = insertColAt(tab2, 0)
  const b1c = out2.cells.find(c => c.row === 0 && c.value.v === 0)
  ok(b1c.formula === '$B1+1', '$A1 shifts to $B1 on insertCol at 0')
}

// 4. deleting a referenced row yields #REF!
{
  const tab = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
    { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 2 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 0 }, formula: 'A2+10' },
  ])
  const out = deleteRowAt(tab, 1)
  ok(out !== null, 'deleteRowAt returns non-null when sheet has >1 row')
  const b1 = out.cells.find(c => c.col === 1)
  ok(b1.formula.includes('#REF!'), 'deleteRowAt rewrites A2 -> #REF! when row 1 deleted')
  // evaluator must not throw on #REF! formula
  let threw = false
  let res
  try { res = evaluateFormula(`=${b1.formula}`, hostFrom(out)) } catch (e) { threw = true }
  ok(!threw, 'formulaEval does not throw on #REF! formula (delete case)')
  ok(res && res.t === 'e', '#REF! formula evaluates to an error (t===e)')
}

// 5. range inside insert point grows
{
  const tab = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
    { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 2 } },
    { ref: 'A3', row: 2, col: 0, value: { t: 'n', v: 3 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 0 }, formula: 'SUM(A1:A3)' },
  ])
  const out = insertRowAt(tab, 1)
  const b1 = out.cells.find(c => c.col === 1)
  ok(b1.formula === 'SUM(A1:A4)', 'range A1:A3 grows to A1:A4 when row inserted strictly inside it')
}

// 6. colWidths / rowHeights follow
{
  const tab = makeTab(
    [
      { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'a' } },
      { ref: 'C1', row: 0, col: 2, value: { t: 's', v: 'c' } },
      { ref: 'A2', row: 1, col: 0, value: { t: 's', v: 'b' } },
    ],
    { colWidths: { 0: 10, 1: 20, 2: 30 }, rowHeights: { 0: 15, 1: 25 } }
  )
  const outC = insertColAt(tab, 1)
  eq(outC.colWidths, { 0: 10, 2: 20, 3: 30 }, 'insertColAt shifts colWidths')
  const outR = insertRowAt(tab, 1)
  eq(outR.rowHeights, { 0: 15, 2: 25 }, 'insertRowAt shifts rowHeights')
  const outDelC = deleteColAt(tab, 1)
  eq(outDelC.colWidths, { 0: 10, 1: 30 }, 'deleteColAt shifts colWidths and drops deleted col')
  const outDelR = deleteRowAt(tab, 0)
  eq(outDelR.rowHeights, { 0: 25 }, 'deleteRowAt shifts rowHeights and drops deleted row')
}

// 7. delete col with formula -> #REF!
{
  const tab = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 2 } },
    { ref: 'C1', row: 0, col: 2, value: { t: 'n', v: 0 }, formula: 'B1*2' },
  ])
  const out = deleteColAt(tab, 1)
  ok(out.cells.find(c => c.col === 1).formula.includes('#REF!'), 'deleteColAt rewrites B1 -> #REF!')
}

// 8. adjacency case pinned: SUM(A1:A3) insert at row 3 (0-based, immediately below range) does NOT extend
{
  const f = 'SUM(A1:A3)'
  const shifted = shiftFormula(f, { kind: 'insertRow', at: 3 })
  eq(shifted, 'SUM(A1:A3)', 'ponytail: adjacency insert just below range leaves range unchanged (SUM(A1:A3) at 3)')
  // also verify sheetOps agrees via insertRowAt
  const tab = makeTab([
    { ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } },
    { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 2 } },
    { ref: 'A3', row: 2, col: 0, value: { t: 'n', v: 3 } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 0 }, formula: 'SUM(A1:A3)' },
  ])
  const out = insertRowAt(tab, 3)
  eq(out.cells.find(c => c.col === 1).formula, 'SUM(A1:A3)', 'sheetOps adjacency: insert at 3 does not grow A1:A3')
}

// 9. quoted string literals and cross-sheet refs untouched
{
  eq(shiftFormula('"A1"', { kind: 'insertRow', at: 0 }), '"A1"', 'string literal "A1" not rewritten')
  eq(shiftFormula('Sheet2!A1', { kind: 'insertRow', at: 0 }), 'Sheet2!A1', 'cross-sheet ref not rewritten')
}

// 10. maxRow/maxCol bookkeeping
{
  const tab = makeTab([{ ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } }])
  eq(insertRowAt(tab, 0).maxRow, tab.maxRow + 1, 'maxRow increments on insertRow')
  eq(insertColAt(tab, 0).maxCol, tab.maxCol + 1, 'maxCol increments on insertCol')
  ok(deleteRowAt(tab, 0) === null, 'deleteRowAt returns null when would leave empty sheet')
  ok(deleteColAt(tab, 0) === null, 'deleteColAt returns null when would leave empty sheet')
}

// 11. ref/row/col re-keying, immutability, deletion drops, maxRow/maxCol against REAL module
// properties claimed by deleted SheetEditor sims — now asserted via sheetOps.ts
{
  const base = { name: 'S', maxRow: 2, maxCol: 2, cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 'n', v: 1 } }, { ref: 'B2', row: 1, col: 1, value: { t: 'n', v: 2 } }] }
  // (a) insertRowAt re-keying A1->A2, B2->B3
  {
    const snap = JSON.parse(JSON.stringify(base))
    const out = insertRowAt(base, 0)
    eq(out.cells.find(c => c.value.v === 1).ref, 'A2', 'real insertRowAt shifts A1 -> A2')
    eq(out.cells.find(c => c.value.v === 1).row, 1, 'real insertRowAt A1 row 0 -> 1')
    eq(out.cells.find(c => c.value.v === 2).ref, 'B3', 'real insertRowAt shifts B2 -> B3')
    // (b) immutability: new objects, input not mutated
    assert.notStrictEqual(out, base, 'real insertRowAt is immutable (new tab)')
    assert.notStrictEqual(out.cells, base.cells, 'real insertRowAt creates new cells array')
    assert.deepStrictEqual(base, snap, 'real insertRowAt does not mutate input tab')
    // (d) maxRow
    eq(out.maxRow, base.maxRow + 1, 'real insertRowAt maxRow +1')
  }
  // (a) insertColAt re-keying A1->B1, B2->C2
  {
    const snap = JSON.parse(JSON.stringify(base))
    const out = insertColAt(base, 0)
    eq(out.cells.find(c => c.value.v === 1).ref, 'B1', 'real insertColAt shifts A1 -> B1')
    eq(out.cells.find(c => c.value.v === 1).col, 1, 'real insertColAt A1 col 0 -> 1')
    eq(out.cells.find(c => c.value.v === 2).ref, 'C2', 'real insertColAt shifts B2 -> C2')
    assert.notStrictEqual(out, base, 'real insertColAt is immutable')
    assert.deepStrictEqual(base, snap, 'real insertColAt does not mutate input')
    eq(out.maxCol, base.maxCol + 1, 'real insertColAt maxCol +1')
  }
  // (a,c) deleteRowAt drops deleted line and shifts rest up
  {
    const snap = JSON.parse(JSON.stringify(base))
    const out = deleteRowAt(base, 0)
    ok(out !== null, 'real deleteRowAt at 0 returns non-null')
    eq(out.cells.length, 1, 'real deleteRowAt drops cells in deleted row')
    eq(out.cells[0].ref, 'B1', 'real deleteRowAt shifts B2 -> B1')
    eq(out.cells[0].row, 0, 'real deleteRowAt B2 row 1 -> 0')
    ok(!out.cells.some(c => c.value.v === 1), 'real deleteRowAt drops the cell that lived in deleted row')
    assert.notStrictEqual(out, base, 'real deleteRowAt is immutable')
    assert.deepStrictEqual(base, snap, 'real deleteRowAt does not mutate input')
    eq(out.maxRow, Math.max(1, base.maxRow - 1), 'real deleteRowAt maxRow -1')
  }
  // (a,c) deleteColAt drops deleted line and shifts rest left
  {
    const snap = JSON.parse(JSON.stringify(base))
    const out = deleteColAt(base, 0)
    ok(out !== null, 'real deleteColAt at 0 returns non-null')
    eq(out.cells.length, 1, 'real deleteColAt drops cells in deleted col')
    eq(out.cells[0].ref, 'A2', 'real deleteColAt shifts B2 -> A2')
    eq(out.cells[0].col, 0, 'real deleteColAt B2 col 1 -> 0')
    ok(!out.cells.some(c => c.value.v === 1), 'real deleteColAt drops the cell that lived in deleted col')
    assert.notStrictEqual(out, base, 'real deleteColAt is immutable')
    assert.deepStrictEqual(base, snap, 'real deleteColAt does not mutate input')
    eq(out.maxCol, Math.max(1, base.maxCol - 1), 'real deleteColAt maxCol -1')
  }
}

// 12. formulaEval does not throw on #REF! shapes
{
  for (const src of ['=#REF!', '=1+#REF!', '=SUM(#REF!)', '=A1+#REF!', '=#REF!:A1']) {
    let threw = false
    try { evaluateFormula(src, { sheetNames: () => ['Sheet1'], getCell: () => undefined }) } catch { threw = true }
    ok(!threw, `evaluateFormula("${src}") does not throw`)
  }
}

console.log('All sheetOps.selfcheck assertions passed')
