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

// ----------------------------------------------------------------- editor wiring (source text)

const sheetFile = join(here, 'SheetEditor.tsx')
okEd(existsSync(sheetFile), 'SheetEditor.tsx exists')
const src = readFileSync(sheetFile, 'utf8')

// imports the pure module (no inline reimplementation)
okEd(src.includes("import { isNavKey, nextCell } from './sheetNav'"), 'imports isNavKey/nextCell from ./sheetNav')
okEd(!src.includes('function nextCell'), 'nextCell is not redefined inline in the editor')

// the edit-origin ref exists and onFocus captures the committed raw value
okEd(src.includes('const editOriginRawRef = useRef<string | null>(null)'), 'editOriginRawRef ref declared')
okEd(src.includes('editOriginRawRef.current = raw ?? formulaText ?? cellToString(entry?.cell.value)'), 'onFocus captures committed raw value into editOriginRawRef')

// focusCell is a hook that targets the 1-based data attributes and selects the cell
okEd(src.includes('const focusCell = useCallback((row: number, col: number) => {'), 'focusCell is a useCallback')
okEd(src.includes('grid.querySelector(`input[data-bp-row="${row + 1}"][data-bp-col="${col + 1}"]`)'), 'focusCell queries data-bp-row/data-bp-col (1-based)')
okEd(src.includes('input.focus()'), 'focusCell focuses the target input')
okEd(src.includes('input.select()'), 'focusCell selects the target content')

// navigation keys are wired: isNavKey + preventDefault + nextCell + focusCell, bounds from effectiveRows/cols
{
  const kdStart = src.lastIndexOf('onKeyDown={')
  const kdEnd = src.indexOf('style={{', kdStart)
  const onKeyDownBlock = src.slice(kdStart, kdEnd)
  okEd(kdStart !== -1 && onKeyDownBlock.length > 0, 'cell input has an onKeyDown handler')
  okEd(onKeyDownBlock.includes('if (isNavKey(e.key)) {'), 'onKeyDown routes navigation via isNavKey')
  okEd(onKeyDownBlock.includes('e.preventDefault()'), 'onKeyDown prevents default on nav keys')
  okEd(onKeyDownBlock.includes('const next = nextCell(row, col, { rows: effectiveRows, cols: effectiveCols }, e.key, e.shiftKey)'), 'onKeyDown calls nextCell with effectiveRows/effectiveCols bounds')
  okEd(onKeyDownBlock.includes('focusCell(next.row, next.col)'), 'onKeyDown moves focus via focusCell(next)')
}

// Escape cancels: restores the committed value, does not commit the typed text, clears the buffer.
{
  const escStart = src.lastIndexOf("e.key === 'Escape'")
  const escEnd = src.indexOf('if (isNavKey', escStart)
  const escapeBlock = src.slice(escStart, escEnd)
  okEd(escStart !== -1 && escapeBlock.length > 0, 'Escape branch found in onKeyDown')
  okEd(escapeBlock.includes('const origin = editOriginRawRef.current'), 'Escape reads the committed origin')
  okEd(escapeBlock.includes("updateCell(row, col, origin, 'text')"), 'Escape restores the committed value via updateCell(origin)')
  okEd(!escapeBlock.includes('updateCell(row, col, e.target.value'), 'Escape does NOT commit the typed value (e.target.value)')
  okEd(escapeBlock.includes('delete n[key]'), 'Escape clears the raw edit buffer')
  okEd(escapeBlock.includes('e.preventDefault()'), 'Escape prevents default')
}

// The current edit is committed on blur (so moving focus never loses the keystroke).
okEd(src.includes('updateCell(row, col, nextRaw, \'text\')'), 'onBlur still commits the edit (keystroke preserved on focus move)')

console.log(`OK (${editorCount} editor assertions)`)
