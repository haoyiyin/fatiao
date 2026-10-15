/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/sheetModelView.selfcheck.mjs
 * Covers the pure view layer for `{ type:'sheet'; sheet: SheetModel }` artifacts:
 * tab ⇄ grid translation, workbook bookkeeping (names/pick/replace/clamp), and
 * the "never throw on malformed/empty input" contract. No DOM is required —
 * React components are intentionally not exercised here.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

// `@fatiao/shared` must load the WORKTREE copy: npm links node_modules/@fatiao/shared
// to a tree outside this worktree, so the runtime import in sheetModelView.ts would
// miss F5's formatter. Same redirect as apps/desktop/src/renderer/src/i18n/i18n.selfcheck.mjs.
const here = dirname(fileURLToPath(import.meta.url))
const sharedIndex =
  [
    join(here, '../../../../../../../packages/shared/src/index.ts'),
    join(process.cwd(), 'packages/shared/src/index.ts'),
  ].find((p) => existsSync(p)) ?? ''
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared' && sharedIndex) {
      return nextResolve(pathToFileURL(sharedIndex).href, context)
    }
    return nextResolve(specifier, context)
  },
})

const {
  colLetter, cellText, tabToGrid, gridToTab,
  tabNames, pickTab, replaceTab, clampTabIndex,
  previewTabs, SHEET_PREVIEW_ROWS, SHEET_PREVIEW_COLS,
} = await import('./sheetModelView.ts')

let pass = 0
function ok(label, fn) {
  try { fn(); pass++; console.log('PASS', label) }
  catch (e) { console.error('FAIL', label, e.message); process.exitCode = 1 }
}

/* ── fixtures ── */
const tab1 = {
  name: 'Sheet1',
  maxRow: 1,
  maxCol: 1,
  cells: [
    { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'Hello' } },
    { ref: 'B1', row: 0, col: 1, value: { t: 'n', v: 42 } },
    { ref: 'A2', row: 1, col: 0, value: { t: 'b', v: true } },
    { ref: 'B2', row: 1, col: 1, value: { t: 'e', v: '#DIV/0!' } },
  ],
  colWidths: { 0: 20, 1: 12 },
  rowHeights: { 0: 30 },
  merges: [{ r1: 0, c1: 0, r2: 0, c2: 1 }],
  frozenCols: 1,
  frozenRows: 2,
}
const threeTabModel = { version: 1, sheets: [tab1, { name: '数据', cells: [], maxRow: 0, maxCol: 0 }, { name: 'Notes', cells: [], maxRow: 0, maxCol: 0 }] }

/* ── colLetter / cellText ── */
ok('colLetter A/Z/AA/AB', () => {
  assert.equal(colLetter(0), 'A')
  assert.equal(colLetter(25), 'Z')
  assert.equal(colLetter(26), 'AA')
  assert.equal(colLetter(27), 'AB')
  assert.equal(colLetter(-1), 'A') // malformed → no throw
})
ok('cellText mirrors CSV writer', () => {
  assert.equal(cellText({ t: 's', v: 'x' }), 'x')
  assert.equal(cellText({ t: 'n', v: 1.5 }), '1.5')
  assert.equal(cellText({ t: 'b', v: false }), 'FALSE')
  assert.equal(cellText({ t: 'e', v: '#REF!' }), '#REF!')
  assert.equal(cellText({ t: 'e' }), '#ERR')
  assert.equal(cellText(null), '')
})

/* ── tabNames: single + three tabs ── */
ok('tabNames single tab', () => {
  assert.deepEqual(tabNames({ version: 1, sheets: [tab1] }), ['Sheet1'])
})
ok('tabNames three tabs in workbook order', () => {
  assert.deepEqual(tabNames(threeTabModel), ['Sheet1', '数据', 'Notes'])
})
ok('tabNames empty/malformed model does not throw', () => {
  assert.deepEqual(tabNames(null), [])
  assert.deepEqual(tabNames(undefined), [])
  assert.deepEqual(tabNames({ version: 1, sheets: [] }), [])
  assert.deepEqual(tabNames({ version: 1, sheets: null }), [])
  assert.deepEqual(tabNames({}), [])
})

/* ── tabToGrid ── */
ok('tabToGrid dense shape + value text', () => {
  const g = tabToGrid(tab1)
  assert.deepEqual(g, [['Hello', '42'], ['TRUE', '#DIV/0!']])
})
ok('tabToGrid empty tab → one editable cell', () => {
  assert.deepEqual(tabToGrid({ name: 'E', cells: [], maxRow: 0, maxCol: 0 }), [['']])
})
ok('tabToGrid null/undefined does not throw', () => {
  assert.deepEqual(tabToGrid(null), [['']])
  assert.deepEqual(tabToGrid(undefined), [['']])
})
ok('tabToGrid widens to actual cell extent when stored bounds lag', () => {
  const g = tabToGrid({ name: 'W', cells: [{ ref: 'C3', row: 2, col: 2, value: { t: 's', v: 'x' } }], maxRow: 0, maxCol: 0 })
  assert.equal(g.length, 3)
  assert.equal(g[0].length, 3)
  assert.equal(g[2][2], 'x')
})
ok('tabToGrid skips out-of-range / malformed cells without throwing', () => {
  const g = tabToGrid({
    name: 'B',
    cells: [
      { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'ok' } },
      { ref: 'X', row: -1, col: 0, value: { t: 's', v: 'neg' } },
      { ref: 'X', row: 0.5, col: 0, value: { t: 's', v: 'frac' } },
      { ref: 'X', row: 99, col: 99, value: { t: 's', v: 'far' } },
      null,
    ],
    maxRow: 0,
    maxCol: 0,
  })
  // 99/99 widens the grid, so 'ok' must be at (0,0) and 'pass over' must be skipped
  assert.equal(g[0][0], 'ok')
  assert.equal(g.length, 100)
})

/* ── round-trip: tab ⇄ grid ── */
ok('round-trip keeps grid text and dimensions', () => {
  const g0 = tabToGrid(tab1)
  const back = gridToTab(tab1, g0)
  const g1 = tabToGrid(back)
  assert.deepEqual(g1, g0)
  assert.equal(back.maxRow, tab1.maxRow)
  assert.equal(back.maxCol, tab1.maxCol)
})
ok('round-trip preserves merges / colWidths / rowHeights / frozen*', () => {
  const back = gridToTab(tab1, tabToGrid(tab1))
  assert.deepEqual(back.merges, tab1.merges)
  assert.deepEqual(back.colWidths, tab1.colWidths)
  assert.deepEqual(back.rowHeights, tab1.rowHeights)
  assert.equal(back.frozenCols, tab1.frozenCols)
  assert.equal(back.frozenRows, tab1.frozenRows)
  assert.equal(back.name, 'Sheet1')
})
ok('gridToTab preserves an untracked edit field even when absent (no undefined keys added)', () => {
  const bare = { name: 'Bare', cells: [], maxRow: 0, maxCol: 0 }
  const back = gridToTab(bare, [['a']])
  assert.ok(!('merges' in back))
  assert.ok(!('colWidths' in back))
  assert.ok(!('frozenRows' in back))
  assert.ok(!('frozenCols' in back))
})
ok('gridToTab keeps untouched numeric cell as a number (identity preserved)', () => {
  const back = gridToTab(tab1, tabToGrid(tab1))
  const b1 = back.cells.find((c) => c.row === 0 && c.col === 1)
  assert.deepEqual(b1.value, { t: 'n', v: 42 })
})
ok('gridToTab converts a genuinely edited cell to a string cell', () => {
  const g = tabToGrid(tab1)
  g[0][1] = 'edited'
  const back = gridToTab(tab1, g)
  const b1 = back.cells.find((c) => c.row === 0 && c.col === 1)
  assert.deepEqual(b1.value, { t: 's', v: 'edited' })
  assert.equal(b1.ref, 'B1')
})
ok('gridToTab grows dimensions from the grid and synthesises sparse cells', () => {
  const back = gridToTab({ name: 'G', cells: [], maxRow: 0, maxCol: 0 }, [['a', ''], ['', 'd']])
  assert.equal(back.maxRow, 1)
  assert.equal(back.maxCol, 1)
  assert.equal(back.cells.length, 2)
  assert.deepEqual(back.cells.map((c) => c.ref).sort(), ['A1', 'B2'])
})
ok('gridToTab null tab does not throw', () => {
  const back = gridToTab(null, [['x']])
  assert.equal(back.name, 'Sheet1')
  assert.equal(back.cells[0].value.v, 'x')
})
ok('gridToTab empty grid still yields valid bounds', () => {
  const back = gridToTab({ name: 'Z', cells: [], maxRow: 0, maxCol: 0 }, [])
  assert.equal(back.maxRow, 0)
  assert.equal(back.maxCol, 0)
  assert.deepEqual(back.cells, [])
})

/* ── pickTab ── */
ok('pickTab by index', () => {
  assert.equal(pickTab(threeTabModel, 1).name, '数据')
})
ok('pickTab by name', () => {
  assert.equal(pickTab(threeTabModel, 'Notes').name, 'Notes')
})
ok('pickTab miss → undefined, never throws', () => {
  assert.equal(pickTab(threeTabModel, 'nope'), undefined)
  assert.equal(pickTab(threeTabModel, 99), undefined)
  assert.equal(pickTab(threeTabModel, -1), undefined)
  assert.equal(pickTab(threeTabModel, 1.5), undefined)
  assert.equal(pickTab(null, 0), undefined)
  assert.equal(pickTab(undefined, 'x'), undefined)
  assert.equal(pickTab({ version: 1, sheets: [] }, 0), undefined)
  assert.equal(pickTab(threeTabModel, null), undefined)
})

/* ── replaceTab ── */
ok('replaceTab swaps only the target tab and keeps styles/version', () => {
  const model = { version: 1, sheets: [tab1, { name: 'B', cells: [], maxRow: 0, maxCol: 0 }], styles: { fonts: [{ bold: true }] } }
  const next = replaceTab(model, 1, { name: 'B2', cells: [], maxRow: 0, maxCol: 0 })
  assert.equal(next.sheets[1].name, 'B2')
  assert.equal(next.sheets[0].name, 'Sheet1')
  assert.deepEqual(next.styles, model.styles)
  assert.notEqual(next.sheets, model.sheets) // new array, input untouched
  assert.equal(model.sheets[1].name, 'B')
})
ok('replaceTab out-of-range returns an equivalent model, never throws', () => {
  const model = { version: 1, sheets: [tab1] }
  const a = replaceTab(model, 5, tab1)
  assert.equal(a.sheets.length, 1)
  assert.equal(a.sheets[0].name, 'Sheet1')
  const b = replaceTab(null, 0, tab1)
  assert.deepEqual(b, { version: 1, sheets: [] })
  const c = replaceTab(model, -3, tab1)
  assert.equal(c.sheets.length, 1)
})

/* ── clampTabIndex ── */
ok('clampTabIndex', () => {
  assert.equal(clampTabIndex(0, 3), 0)
  assert.equal(clampTabIndex(2, 3), 2)
  assert.equal(clampTabIndex(9, 3), 2)
  assert.equal(clampTabIndex(-4, 3), 0)
  assert.equal(clampTabIndex(NaN, 3), 0)
  assert.equal(clampTabIndex(1, 0), 0)
  assert.equal(clampTabIndex(undefined, 2), 0)
})

/* ── write-back simulation: the exact call sequence CsvEditor.pushGrid uses ── */
ok('editing tab 2 writes only tab 2 (every other worksheet untouched)', () => {
  const cur = pickTab(threeTabModel, 1)          // idx = 1 → '数据'
  const grid = tabToGrid(cur); grid[0][0] = '首格'
  const next = replaceTab(threeTabModel, 1, gridToTab(cur, grid))
  assert.deepEqual(tabNames(next), ['Sheet1', '数据', 'Notes'])
  assert.equal(tabToGrid(pickTab(next, 1))[0][0], '首格')
  assert.deepEqual(next.sheets[0], threeTabModel.sheets[0]) // tab 0 identity untouched
  assert.deepEqual(next.sheets[2], threeTabModel.sheets[2]) // tab 2 identity untouched
})
ok('editing tab 0 keeps tab 0 metadata (merges/colWidths/rowHeights/frozen*)', () => {
  const cur = pickTab(threeTabModel, 0)
  const grid = tabToGrid(cur); grid[1][1] = 'changed'
  const next = replaceTab(threeTabModel, 0, gridToTab(cur, grid))
  const t0 = next.sheets[0]
  assert.deepEqual(t0.merges, tab1.merges)
  assert.deepEqual(t0.colWidths, tab1.colWidths)
  assert.deepEqual(t0.rowHeights, tab1.rowHeights)
  assert.equal(t0.frozenRows, tab1.frozenRows)
  assert.equal(t0.frozenCols, tab1.frozenCols)
  assert.deepEqual(tabToGrid(t0), [['Hello', '42'], ['TRUE', 'changed']])
})
ok('an out-of-range index after a shrink cannot corrupt the workbook', () => {
  const shrunk = { version: 1, sheets: [tab1] }
  const next = replaceTab(shrunk, 2, gridToTab(tab1, [['x']])) // stale idx from a longer workbook
  assert.equal(next.sheets.length, 1)
  assert.deepEqual(tabNames(next), ['Sheet1'])
  assert.equal(tabToGrid(next.sheets[0])[0][0], 'Hello') // unchanged, no phantom tab
})

/* ── mutation guard: dropping the grid→tab projection must fail this ── */
ok('mutation: editing a cell must actually change the tab text', () => {
  const g = tabToGrid(tab1)
  assert.equal(g[0][0], 'Hello')
  g[0][0] = 'World'
  const back = gridToTab(tab1, g)
  assert.equal(tabToGrid(back)[0][0], 'World')
})

/* ── 只读预览视图模型（ArtifactView 消费） ── */
ok('preview: all worksheets are listed, in order', () => {
  const model = { version: 1, sheets: [tab1, { ...tab1, name: 'Two' }, { ...tab1, name: 'Three' }] }
  assert.deepEqual(previewTabs(model).map((t) => t.name), ['Sheet1', 'Two', 'Three'])
})
ok('preview: nothing is flagged clipped when under the caps', () => {
  assert.equal(previewTabs({ version: 1, sheets: [tab1] }).every((t) => t.clipped === false), true)
})
ok('preview: over-row worksheets are clipped and said so', () => {
  const tall = { name: 'T', maxRow: 200, maxCol: 0, cells: Array.from({ length: 201 }, (_, r) => ({ ref: `A${r + 1}`, row: r, col: 0, value: { t: 's', v: `r${r}` } })) }
  const [t] = previewTabs({ version: 1, sheets: [tall] })
  assert.equal(t.rows.length, SHEET_PREVIEW_ROWS)
  assert.equal(t.clipped, true)
})
ok('preview: over-col worksheets are clipped and said so', () => {
  const wide = { name: 'W', maxRow: 0, maxCol: 99, cells: Array.from({ length: 100 }, (_, c) => ({ ref: `A1`, row: 0, col: c, value: { t: 's', v: `c${c}` } })) }
  const [t] = previewTabs({ version: 1, sheets: [wide] })
  assert.equal(t.rows[0].length, SHEET_PREVIEW_COLS)
  assert.equal(t.clipped, true)
})
ok('preview: empty / malformed model yields [] (never throws)', () => {
  assert.deepEqual(previewTabs(null), [])
  assert.deepEqual(previewTabs({ version: 1, sheets: [] }), [])
  assert.deepEqual(previewTabs({ version: 1, sheets: 'nope' }), [])
})
ok('preview: malformed tab does not throw', () => {
  const out = previewTabs({ version: 1, sheets: [null] })
  assert.equal(out.length, 1)
  assert.equal(out[0].name, '')
})

console.log(`\n${pass} pass${process.exitCode ? ', FAILURES' : ''}`)
