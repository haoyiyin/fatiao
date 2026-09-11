/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/sheetTabs.selfcheck.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const mod = await import('./sheetTabs.ts')
const { addSheet, renameSheet, deleteSheet, reorderSheet, getActiveSheet, getSheetNames, sheetDirtyState } = mod

let n = 0
function ok(cond, label) { assert.ok(cond, label); n++; console.log('PASS', label) }
function eq(a, b, label) { assert.deepStrictEqual(a, b, label); n++; console.log('PASS', label) }

// ── module shape guard ───────────────────────────────────────────────
ok(existsSync(join(here, 'sheetTabs.ts')), 'sheetTabs.ts exists')
{
  const src = readFileSync(join(here, 'sheetTabs.ts'), 'utf8')
  ok(!/from\s+'react'/.test(src), 'no React import')
  ok(!/document\s*\./.test(src) && !/window\s*\./.test(src), 'no DOM access')
  ok(/styles is workbook-wide/.test(src), 'has styles workbook-wide comment')
  ok(/Deleting a sheet drops/.test(src), 'has deletion docs')
  ok(!src.split('\n').some(l => l.trimStart().startsWith('Deleting')), 'no bare Deleting without //')
}

// ── helpers ──────────────────────────────────────────────────────────
function tab(name, cells = [], extra = {}) {
  return { name, cells, maxRow: 0, maxCol: 0, ...extra }
}
function model(sheets, styles) {
  const m = { version: 1, sheets }
  if (styles) m.styles = styles
  return m
}
function cell(ref, row, col, value, extra) {
  return { ref, row, col, value, ...extra }
}

// ── add: name uniqueness against existing including filled Sheet2 ─────
{
  const m = model([tab('Sheet1'), tab('Sheet2')])
  const out = addSheet(m)
  eq(out.sheets.map((s) => s.name), ['Sheet1', 'Sheet2', 'Sheet3'], 'add after Sheet1,Sheet2 -> Sheet3')
  ok(out !== m, 'add is immutable (new object)')
  ok(out.sheets !== m.sheets, 'add creates new sheets array')
  eq(m.sheets.map((s) => s.name), ['Sheet1', 'Sheet2'], 'add leaves original untouched')
}
{
  const m = model([tab('Sheet1'), tab('Sheet3')])
  const out = addSheet(m)
  eq(out.sheets[out.sheets.length - 1].name, 'Sheet2', 'add reuses gap Sheet2 when Sheets are 1 and 3')
}
{
  const m = model([tab('Sheet1')])
  const out = addSheet(m, 'Custom')
  eq(out.sheets[1].name, 'Custom', 'add with preferredName Custom')
}
{
  const m = model([tab('Sheet1'), tab('Custom')])
  const out = addSheet(m, 'Custom')
  eq(out.sheets[2].name, 'Sheet2', 'add preferredName duplicate -> falls back to Sheet2')
}
{
  const st = { fonts: [{ bold: true }] }
  const m = model([tab('Sheet1')], st)
  const out = addSheet(m)
  eq(out.styles, st, 'add preserves styles reference')
}

// ── rename: empty/duplicate rules ────────────────────────────────────
{
  const m = model([tab('Sheet1'), tab('Sheet2')])
  eq(renameSheet(m, 0, ''), m, 'rename empty -> same reference')
  eq(renameSheet(m, 0, '   '), m, 'rename whitespace-only -> same reference')
  eq(renameSheet(m, 0, null), m, 'rename null -> same reference')
}
{
  const m = model([tab('Sheet1'), tab('Sheet2')])
  eq(renameSheet(m, 1, 'Sheet1'), m, 'rename duplicate -> same reference')
}
{
  const m = model([tab('Sheet1'), tab('Sheet2')])
  const out = renameSheet(m, 0, '  New Name  ')
  eq(out.sheets[0].name, 'New Name', 'rename trims and applies')
  eq(out.sheets[1].name, 'Sheet2', 'rename leaves other sheets untouched')
  ok(out !== m, 'rename is immutable')
  eq(m.sheets[0].name, 'Sheet1', 'rename leaves original name untouched')
}
{
  const m = model([tab('Sheet1'), tab('Sheet2')])
  eq(renameSheet(m, 0, 'Sheet1'), m, 'rename to same name -> same reference (no-op)')
  eq(renameSheet(m, 99, 'X'), m, 'rename out of bounds -> same reference')
  eq(renameSheet(m, 0.5, 'X'), m, 'rename non-integer index -> same reference')
}

// ── delete: last-sheet refusal, order preserved, styles untouched ─────
{
  const m = model([tab('Sheet1')])
  eq(deleteSheet(m, 0), m, 'delete last sheet -> same reference')
}
{
  const m = model([tab('A'), tab('B'), tab('C')])
  const st = { fonts: [] }
  m.styles = st
  const out = deleteSheet(m, 1)
  eq(out.sheets.map((s) => s.name), ['A', 'C'], 'delete middle preserves order of others')
  eq(out.styles, st, 'delete preserves styles reference')
  ok(out !== m, 'delete is immutable')
  eq(m.sheets.map((s) => s.name), ['A', 'B', 'C'], 'delete leaves original order untouched')
}
{
  const m = model([tab('A'), tab('B'), tab('C')])
  eq(deleteSheet(m, 5), m, 'delete out of bounds -> same reference')
  eq(deleteSheet(m, 1.2), m, 'delete non-integer -> same reference')
}
{
  const src = readFileSync(join(here, 'sheetTabs.ts'), 'utf8')
  ok(/styles.*workbook/i.test(src), 'source mentions styles workbook behavior')
}

// ── reorder: first->last and last->first, is permutation ──────────────
{
  const m = model([tab('A'), tab('B'), tab('C'), tab('D')])
  const fw = reorderSheet(m, 0, 3)
  eq(fw.sheets.map((s) => s.name), ['B', 'C', 'D', 'A'], 'reorder first->last')
  ok(fw !== m, 'reorder first->last immutable')
  eq(new Set(fw.sheets.map((s) => s.name)), new Set(['A', 'B', 'C', 'D']), 'reorder first->last is permutation')
}
{
  const m = model([tab('A'), tab('B'), tab('C'), tab('D')])
  const bw = reorderSheet(m, 3, 0)
  eq(bw.sheets.map((s) => s.name), ['D', 'A', 'B', 'C'], 'reorder last->first')
  eq(new Set(bw.sheets.map((s) => s.name)), new Set(['A', 'B', 'C', 'D']), 'reorder last->first is permutation')
}
{
  const m = model([tab('A'), tab('B')])
  eq(reorderSheet(m, 0, 0), m, 'reorder same index -> same reference')
  eq(reorderSheet(m, 9, 0), m, 'reorder out of bounds -> same reference')
  eq(reorderSheet(m, 0, 9), m, 'reorder to out of bounds -> same reference')
}

// ── getSheetNames: sanitized for strip ────────────────────────────────
{
  const m = model([tab('A'), tab(''), tab('A')])
  const names = getSheetNames(m)
  eq(names[0], 'A', 'getSheetNames first A')
  ok(names[1].startsWith('Sheet'), 'getSheetNames blank becomes Sheet<N>')
  eq(names[2], 'A (2)', 'getSheetNames duplicate A gets suffix')
}

// ── getActiveSheet ───────────────────────────────────────────────────
{
  const m = model([tab('A'), tab('B'), tab('C')])
  eq(getActiveSheet(m, 1)?.name, 'B', 'getActiveSheet index 1 -> B')
  eq(getActiveSheet(m, 99)?.name, 'A', 'getActiveSheet out of bounds -> first')
  eq(getActiveSheet(m, null)?.name, 'A', 'getActiveSheet null -> first')
  eq(getActiveSheet(null, 0), undefined, 'getActiveSheet bad model -> undefined')
}

// ── dirty detection ──────────────────────────────────────────────────
{
  const m = model([tab('A', [cell('A1', 0, 0, { t: 's', v: 'hi' })]), tab('B', [cell('A1', 0, 0, { t: 'n', v: 1 })])])
  const saved = model([tab('A', [cell('A1', 0, 0, { t: 's', v: 'hi' })]), tab('B', [cell('A1', 0, 0, { t: 'n', v: 1 })])])
  eq(sheetDirtyState(m, saved), [false, false], 'identical models -> all false')
}
{
  const saved = model([tab('A', [cell('A1', 0, 0, { t: 's', v: 'hi' })]), tab('B', [cell('A1', 0, 0, { t: 'n', v: 1 })])])
  const cur = model([tab('A', [cell('A1', 0, 0, { t: 's', v: 'changed' })]), tab('B', [cell('A1', 0, 0, { t: 'n', v: 1 })])])
  eq(sheetDirtyState(cur, saved), [true, false], 'one sheet cell changed -> only that index true')
}
{
  const saved = model([tab('A', []), tab('B', [])])
  const cur = model([tab('A', [cell('A1', 0, 0, { t: 's', v: 'new' })]), tab('B', [])])
  eq(sheetDirtyState(cur, saved), [true, false], 'cell added to one sheet does not mark other')
}
{
  const cur = model([tab('A', []), tab('B', [])])
  eq(sheetDirtyState(cur, null), [true, true], 'sheetDirtyState null saved -> all true')
}
{
  const st = { fills: [] }
  const saved = model([tab('A', [])], st)
  const cur = model([tab('A', [])], { fills: [{ pattern: 'solid' }] })
  eq(sheetDirtyState(cur, saved), [false], 'styles ignored in dirty compare')
}

// ── immutability of every operation ──────────────────────────────────
{
  const m = model([tab('A', [cell('A1', 0, 0, { t: 's', v: 'x' })]), tab('B', [])])
  const snap = JSON.stringify(m)
  addSheet(m)
  renameSheet(m, 0, 'X')
  deleteSheet(m, 0)
  reorderSheet(m, 0, 1)
  sheetDirtyState(m, model([tab('A', [])]))
  getActiveSheet(m, 0)
  getSheetNames(m)
  eq(JSON.stringify(m), snap, 'all ops leave original model JSON untouched')
  // rename deep-clones renamed tab only
  const out = renameSheet(m, 0, 'Z')
  ok(out.sheets[1] === m.sheets[1], 'rename preserves untouched tab reference identity')
  // delete does not deep clone survivors
  const del = deleteSheet(m, 1)
  ok(del.sheets[0] === m.sheets[0], 'delete preserves survivor reference identity')
}

// ── total (never throw on odd input) ─────────────────────────────────
{
  // should not throw
  addSheet(null)
  addSheet(undefined)
  addSheet(42)
  renameSheet(null, 0, 'x')
  deleteSheet(null, 0)
  reorderSheet(null, 0, 1)
  getActiveSheet(null, 0)
  getSheetNames(null)
  sheetDirtyState(null, null)
  sheetDirtyState(model([tab('A', [])]), null)
  ok(true, 'total: odd inputs did not throw')
}

console.log(`\nAll ${n} assertions passed.`)
