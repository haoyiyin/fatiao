/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/sheetNav.selfcheck.mjs
 * Covers: sheetNav.ts (pure navigation arithmetic) + SheetEditor.tsx (key wiring + Escape-cancel).
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isNavKey, nextCell } from './sheetNav.ts'

const here = dirname(fileURLToPath(import.meta.url))

let moduleCount = 0
let editorCount = 0

function okMod(cond, label) {
  assert.ok(cond, label)
  moduleCount++
  console.log('PASS:', label)
}

function okEd(cond, label) {
  assert.ok(cond, label)
  editorCount++
  console.log('PASS:', label)
}

function eq(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, label)
  moduleCount++
  console.log('PASS:', label)
}

function B(rows, cols) {
  return { rows, cols }
}

// Climb a sequence of [key, shift] presses from a start cell, recording every position.
function climb(start, bounds, presses) {
  let pos = start
  const out = [{ ...pos }]
  for (const [key, shift] of presses) {
    pos = nextCell(pos.row, pos.col, bounds, key, shift)
    out.push({ ...pos })
  }
  return out
}

// ----------------------------------------------------------------- module (pure arithmetic)

// isNavKey recognizes exactly the six navigation keys
okMod(isNavKey('Tab'), 'isNavKey: Tab')
okMod(isNavKey('Enter'), 'isNavKey: Enter')
okMod(isNavKey('ArrowUp'), 'isNavKey: ArrowUp')
okMod(isNavKey('ArrowDown'), 'isNavKey: ArrowDown')
okMod(isNavKey('ArrowLeft'), 'isNavKey: ArrowLeft')
okMod(isNavKey('ArrowRight'), 'isNavKey: ArrowRight')
okMod(!isNavKey('Escape'), 'isNavKey: rejects Escape')
okMod(!isNavKey('a'), 'isNavKey: rejects ordinary key')
okMod(!isNavKey(''), 'isNavKey: rejects empty string')

// Tab at the last column of a row wraps to the next row's first column
eq(nextCell(0, 2, B(3, 3), 'Tab'), { row: 1, col: 0 }, 'Tab at last column wraps to next row first column')
eq(nextCell(1, 2, B(3, 3), 'Tab'), { row: 2, col: 0 }, 'Tab at last column (middle row) wraps down')
eq(nextCell(0, 2, B(2, 3), 'Tab'), { row: 1, col: 0 }, 'Tab at last column in non-square grid')

// Tab at the very last cell stays put (clamped, no wrap past the end)
eq(nextCell(2, 2, B(3, 3), 'Tab'), { row: 2, col: 2 }, 'Tab at last cell stays put')

// Shift+Tab at the first column wraps back to the previous row's last column
eq(nextCell(1, 0, B(3, 3), 'Tab', true), { row: 0, col: 2 }, 'Shift+Tab at first column wraps back')
eq(nextCell(2, 0, B(3, 3), 'Tab', true), { row: 1, col: 2 }, 'Shift+Tab at first column (bottom row) wraps back')
eq(nextCell(0, 0, B(3, 3), 'Tab', true), { row: 0, col: 0 }, 'Shift+Tab at first cell stays put')

// Enter moves down, clamped at the last row
eq(nextCell(0, 1, B(3, 3), 'Enter'), { row: 1, col: 1 }, 'Enter moves down one row')
eq(nextCell(2, 1, B(3, 3), 'Enter'), { row: 2, col: 1 }, 'Enter at last row clamps')

// arrows move one cell, clamped at each boundary
eq(nextCell(1, 1, B(3, 3), 'ArrowDown'), { row: 2, col: 1 }, 'ArrowDown moves down')
eq(nextCell(1, 1, B(3, 3), 'ArrowUp'), { row: 0, col: 1 }, 'ArrowUp moves up')
eq(nextCell(1, 1, B(3, 3), 'ArrowRight'), { row: 1, col: 2 }, 'ArrowRight moves right')
eq(nextCell(1, 1, B(3, 3), 'ArrowLeft'), { row: 1, col: 0 }, 'ArrowLeft moves left')
eq(nextCell(0, 1, B(3, 3), 'ArrowUp'), { row: 0, col: 1 }, 'ArrowUp at top boundary clamps')
eq(nextCell(2, 1, B(3, 3), 'ArrowDown'), { row: 2, col: 1 }, 'ArrowDown at bottom boundary clamps')
eq(nextCell(1, 0, B(3, 3), 'ArrowLeft'), { row: 1, col: 0 }, 'ArrowLeft at left boundary clamps')
eq(nextCell(1, 2, B(3, 3), 'ArrowRight'), { row: 1, col: 2 }, 'ArrowRight at right boundary clamps')

// Full Tab climb across a 3x3 grid: exact sequence, ending clamped at the last cell.
{
  const seq = climb({ row: 0, col: 0 }, B(3, 3), [
    ['Tab', false], ['Tab', false], ['Tab', false], ['Tab', false],
    ['Tab', false], ['Tab', false], ['Tab', false], ['Tab', false], ['Tab', false],
  ])
  assert.deepStrictEqual(seq, [
    { row: 0, col: 0 }, { row: 0, col: 1 }, { row: 0, col: 2 },
    { row: 1, col: 0 }, { row: 1, col: 1 }, { row: 1, col: 2 },
    { row: 2, col: 0 }, { row: 2, col: 1 }, { row: 2, col: 2 },
    { row: 2, col: 2 },
  ], 'Tab climb sequence')
  moduleCount++
  console.log('PASS:', 'Tab climb sequence')
}

// Full Shift+Tab climb backwards across the same grid, ending clamped at the first cell.
{
  const seq = climb({ row: 2, col: 2 }, B(3, 3), [
    ['Tab', true], ['Tab', true], ['Tab', true], ['Tab', true],
    ['Tab', true], ['Tab', true], ['Tab', true], ['Tab', true], ['Tab', true],
  ])
  assert.deepStrictEqual(seq, [
    { row: 2, col: 2 }, { row: 2, col: 1 }, { row: 2, col: 0 },
    { row: 1, col: 2 }, { row: 1, col: 1 }, { row: 1, col: 0 },
    { row: 0, col: 2 }, { row: 0, col: 1 }, { row: 0, col: 0 },
    { row: 0, col: 0 },
  ], 'Shift+Tab climb sequence')
  moduleCount++
  console.log('PASS:', 'Shift+Tab climb sequence')
}

// Enter climb down a column, clamped at the last row.
{
  const seq = climb({ row: 0, col: 0 }, B(3, 3), [
    ['Enter', false], ['Enter', false], ['Enter', false],
  ])
  assert.deepStrictEqual(seq, [
    { row: 0, col: 0 }, { row: 1, col: 0 }, { row: 2, col: 0 }, { row: 2, col: 0 },
  ], 'Enter climb sequence clamps at last row')
  moduleCount++
  console.log('PASS:', 'Enter climb sequence clamps at last row')
}

// Degenerate bounds clamp to a single cell.
eq(nextCell(0, 0, B(0, 0), 'Tab'), { row: 0, col: 0 }, 'zero bounds clamp to a single cell')
eq(nextCell(0, 0, B(1, 1), 'Enter'), { row: 0, col: 0 }, '1x1 grid Enter stays')

console.log(`OK (${moduleCount} module assertions)`)

// (retired) SheetEditor wiring assertions removed with the grid editor;
// the pure sheetNav module assertions above are what CsvEditor relies on.
