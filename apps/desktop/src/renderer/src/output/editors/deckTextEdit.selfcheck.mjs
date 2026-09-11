/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/deckTextEdit.selfcheck.mjs
 * Covers: deckTextEdit.ts — pure deck in-place text-edit helpers (no React/DOM):
 *   splitEditedText / syncTextLines / applyTextEditToBlock / applyEditedTextToBlock.
 */
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const file = join(here, 'deckTextEdit.ts')
const editorFile = join(here, 'DeckEditor.tsx')

const { splitEditedText, syncTextLines, applyTextEditToBlock, applyEditedTextToBlock } = await import('./deckTextEdit.ts')

let pass = 0
function ok(cond, label) {
  assert.ok(cond, label)
  pass += 1
  console.log('PASS', label)
}
function eq(a, b, label) {
  assert.deepStrictEqual(a, b, label)
  pass += 1
  console.log('PASS', label)
}
function same(a, b, label) {
  assert.strictEqual(a, b, label)
  pass += 1
  console.log('PASS', label)
}

function makeTextBlock(text, extra = {}) {
  return { x: 10, y: 10, w: 50, h: 20, lines: [text], kind: 'text', ...extra }
}

// ---- source guards: pure module, correct exports, ceilings written down ----
{
  ok(existsSync(file), 'deckTextEdit.ts exists')
  const src = readFileSync(file, 'utf8')
  ok(!/from\s+'react'/.test(src) && !/require\(['"]react/.test(src), 'deckTextEdit has no React import')
  ok(!/document\s*\./.test(src) && !/window\s*\./.test(src), 'deckTextEdit has no DOM access')
  ok(/export function splitEditedText/.test(src), 'exports splitEditedText')
  ok(/export function syncTextLines/.test(src), 'exports syncTextLines')
  ok(/export function applyTextEditToBlock/.test(src), 'exports applyTextEditToBlock')
  ok(/export function applyEditedTextToBlock/.test(src), 'exports applyEditedTextToBlock')
  ok(/ponytail: ceiling is plain-text edit collapses per-run formatting/.test(src), 'writes down the no-rich-runs ceiling')
  ok(/ponytail: ceiling is no drag\/resize and no shape add\/remove/.test(src), 'writes down the L2 end-of-scope ceiling (no drag/resize/shape add-remove)')
}

// ---- DeckEditor wiring ----
{
  ok(existsSync(editorFile), 'DeckEditor.tsx exists')
  const src = readFileSync(editorFile, 'utf8')
  ok(/from\s+'\.\/deckTextEdit'/.test(src), 'DeckEditor imports from ./deckTextEdit')
  ok(/export\s*\{\s*syncTextLines,\s*applyTextEditToBlock\s*\}/.test(src), 'DeckEditor re-exports syncTextLines + applyTextEditToBlock (selfcheck compat)')
  ok(!/export function applyTextEditToBlock/.test(src), 'DeckEditor no longer defines applyTextEditToBlock inline')
  ok(!/export function syncTextLines/.test(src), 'DeckEditor no longer defines syncTextLines inline')
}

// ---- 1. multi-line text maps to the expected lines/paragraphs ----
{
  eq(splitEditedText('one\ntwo\nthree'), ['one', 'two', 'three'], 'splitEditedText maps 3 lines to 3 entries')
  eq(splitEditedText('one'), ['one'], 'splitEditedText maps a single line to one entry')
  eq(splitEditedText('one\r\ntwo\rthree'), ['one', 'two', 'three'], 'splitEditedText normalizes CRLF and lone CR to LF')
  eq(splitEditedText('a\n'), ['a', ''], 'splitEditedText trailing newline is an explicit empty final line')

  const b = makeTextBlock('old')
  const nb = applyEditedTextToBlock(b, 'first\nsecond')
  eq(nb.lines, ['first', 'second'], 'applyEditedTextToBlock maps multi-line text to two lines')
  eq(nb.paras.map((p) => p.runs.map((r) => r.text).join('')), ['first', 'second'], 'applyEditedTextToBlock maps multi-line text to two paragraphs')
  same(nb.paras.length, nb.lines.length, 'applyEditedTextToBlock paragraph count equals line count')

  const st = syncTextLines(['hello', ''])
  eq(st.lines, ['hello', ''], 'syncTextLines keeps lines verbatim')
  eq(st.paras, [{ runs: [{ text: 'hello' }] }, { runs: [{ text: '' }] }], 'syncTextLines maps each line (incl empty) to one plain-run paragraph')
}

// ---- 2. empty text clears the block's text without removing the block ----
{
  const fill = { kind: 'solid', color: '#FF0000' }
  const b = makeTextBlock('hello', { fill })
  const nb = applyEditedTextToBlock(b, '')
  eq(nb.lines, [], 'empty text clears lines to []')
  eq(nb.paras, [], 'empty text clears paras to []')
  ok(nb.fill && nb.fill.kind === 'solid' && nb.fill.color === '#FF0000', 'empty text keeps the block (fill still present, not removed)')
  ok(nb !== b, 'empty text still returns a new block object (no mutation)')
  eq(b.lines, ['hello'], 'input block text untouched by the empty edit')
}

// ---- 3. every non-text field of the block is preserved by identity ----
{
  const fill = { kind: 'gradient', color: '#112233', color2: '#445566', angle: 45 }
  const line = { color: '#000000', width: 2, dash: 'solid' }
  const effects = ['shadow', 'glow']
  const b = {
    x: 12.5, y: 3.25, w: 40, h: 18,
    lines: ['old'],
    paras: [{ runs: [{ text: 'old', bold: true }] }],
    color: '#00FF00', size: 18, kind: 'text',
    mediaRef: 'abc.png', alt: 'alt text',
    fill, line, geom: 'roundRect', rot: 15, flipH: true, flipV: false,
    hasEffects: true, unsupportedEffects: effects,
  }
  const nb = applyTextEditToBlock(b, ['new'])
  same(nb.x, b.x, 'x preserved by identity')
  same(nb.y, b.y, 'y preserved by identity')
  same(nb.w, b.w, 'w preserved by identity')
  same(nb.h, b.h, 'h preserved by identity')
  same(nb.color, b.color, 'color preserved by identity')
  same(nb.size, b.size, 'size preserved by identity')
  same(nb.kind, b.kind, 'kind preserved by identity')
  same(nb.mediaRef, b.mediaRef, 'mediaRef preserved by identity')
  same(nb.alt, b.alt, 'alt preserved by identity')
  same(nb.geom, b.geom, 'geom preserved by identity')
  same(nb.rot, b.rot, 'rot preserved by identity')
  same(nb.flipH, b.flipH, 'flipH preserved by identity')
  same(nb.flipV, b.flipV, 'flipV preserved by identity')
  same(nb.hasEffects, b.hasEffects, 'hasEffects preserved by identity')
  same(nb.fill, fill, 'fill object preserved by reference identity')
  same(nb.line, line, 'line object preserved by reference identity')
  same(nb.unsupportedEffects, effects, 'unsupportedEffects array preserved by reference identity')
  eq(nb.lines, ['new'], 'only lines/paras changed')
}

// ---- 3b. table/chart blocks keep their content object by identity ----
{
  const table = { rows: 2, cols: 2, cells: [['a', null], [null, 'b']] }
  const bt = { x: 1, y: 2, w: 30, h: 20, lines: [], kind: 'table', table }
  const nbt = applyTextEditToBlock(bt, ['caption'])
  same(nbt.table, table, 'table object preserved by reference identity')

  const cb = { x: 1, y: 2, w: 30, h: 20, lines: [], kind: 'chart', chartLabel: 'Sales 2024' }
  const ncb = applyTextEditToBlock(cb, ['new label'])
  same(ncb.chartLabel, 'Sales 2024', 'chartLabel preserved by identity')
}

// ---- 4. a block with paras keeps the paragraph count consistent with the new text ----
{
  const b = makeTextBlock('a', {
    paras: [
      { runs: [{ text: 'one', bold: true }] },
      { runs: [{ text: 'two', italic: true }] },
      { runs: [{ text: 'three' }] },
    ],
  })
  const nb = applyTextEditToBlock(b, ['x', 'y'])
  same(nb.paras.length, 2, 'paras count shrinks to match new line count (3 -> 2)')
  same(nb.lines.length, 2, 'lines count matches new line count')
  eq(nb.paras[0].runs, [{ text: 'x' }], 'paragraph 0 collapses to a single plain run')
  eq(nb.paras[1].runs, [{ text: 'y' }], 'paragraph 1 collapses to a single plain run')
  ok(!('bold' in nb.paras[0].runs[0]) && !('italic' in nb.paras[1].runs[0]), 'no rich-run flags survive an edit')

  const nb2 = applyTextEditToBlock(b, ['p', 'q', 'r', 's'])
  same(nb2.paras.length, 4, 'paras count grows to match new line count (3 -> 4)')
  same(nb2.lines.length, 4, 'lines count grows to match new line count')
}

// ---- 5. immutability: new block returned, input never mutated ----
{
  const b = makeTextBlock('original', { fill: { kind: 'solid', color: '#000000' } })
  const snap = JSON.parse(JSON.stringify(b))
  const nb = applyTextEditToBlock(b, ['changed'])
  ok(nb !== b, 'applyTextEditToBlock returns a new block (not the input)')
  eq(b, snap, 'applyTextEditToBlock does not mutate the input block')
  ok(b.fill !== undefined && b.fill.color === '#000000', 'input fill untouched after edit')
}

console.log(`deckTextEdit.selfcheck: all ${pass} assertions passed`)
