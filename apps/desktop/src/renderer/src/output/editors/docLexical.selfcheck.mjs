/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/docLexical.selfcheck.mjs
 * Uses createHeadlessEditor (@lexical/headless) — no DOM/React/jsdom.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const { createHeadlessEditor } = require('@lexical/headless')
const docLex = await import('./docLexical.ts')
const { DOC_LEXICAL_NODES, docModelToLexicalState, lexicalStateToDocModel, runToTextNode, textNodeToRun } = docLex
const { $getRoot, $isParagraphNode } = require('lexical')
const { $isListNode } = require('@lexical/list')

let pass = 0
function ok(cond, label) { assert.ok(cond, label); pass++; console.log('PASS:', label) }
function eq(a, b, label) { assert.deepStrictEqual(a, b, label); pass++; console.log('PASS:', label) }

function freshEditor() { return createHeadlessEditor({ nodes: DOC_LEXICAL_NODES }) }
async function roundtrip(model) {
  const ed = freshEditor()
  docModelToLexicalState(model, ed)
  await new Promise(r => setTimeout(r, 60))
  return lexicalStateToDocModel(ed.getEditorState())
}

// 1. paragraph + heading round-trip, level 2 and level 9 -> h3
{
  const m = { version: 1, blocks: [
    { kind: 'paragraph', runs: [{ text: 'hello' }] },
    { kind: 'heading', level: 2, runs: [{ text: 'title' }] },
    { kind: 'heading', level: 9, runs: [{ text: 'oob' }] },
  ]}
  const out = await roundtrip(m)
  eq(out.blocks[0], { kind: 'paragraph', runs: [{ text: 'hello' }] }, 'paragraph roundtrip')
  eq(out.blocks[1], { kind: 'heading', level: 2, runs: [{ text: 'title' }] }, 'heading level 2')
  eq(out.blocks[2], { kind: 'heading', level: 3, runs: [{ text: 'oob' }] }, 'heading level 9 clamps to 3')
}

// 2. every run attribute individually + combo with CJK
{
  for (const [run, label] of [
    [{ text: 'b', bold: true }, 'bold'],
    [{ text: 'i', italic: true }, 'italic'],
    [{ text: 'u', underline: true }, 'underline'],
    [{ text: 'c', color: '#ff0000' }, 'color'],
    [{ text: 's', size: 14 }, 'size'],
    [{ text: 'f', fontFamily: 'Arial' }, 'fontFamily'],
  ]) {
    const out = await roundtrip({ version: 1, blocks: [{ kind: 'paragraph', runs: [run] }] })
    const expected = run.color ? { ...run, color: run.color.toUpperCase() } : run
    eq(out.blocks[0].runs[0], expected, `attr ${label}`)
  }
  const combo = { text: '中文 CJK 🎉', bold: true, italic: true, underline: true, color: '#00aaff', size: 18, fontFamily: 'My Font' }
  const outCombo = await roundtrip({ version: 1, blocks: [{ kind: 'paragraph', runs: [combo] }] })
  eq(outCombo.blocks[0].runs[0], { ...combo, color: '#00AAFF' }, 'combo bold+italic+underline+color+size+fontFamily+CJK')
  const ed = freshEditor()
  ed.update(() => { const { $createParagraphNode } = require('lexical'); const root = $getRoot(); const p = $createParagraphNode(); p.append(runToTextNode(combo)); root.append(p) }, { discrete: true })
  await new Promise(r => setTimeout(r, 30))
  ed.getEditorState().read(() => { const p = $getRoot().getFirstChild(); const tn = p.getFirstChild(); const back = textNodeToRun(tn); eq(back, { ...combo, color: '#00AAFF' }, 'run<->TextNode direct') })
}

// 3. adjacent identical runs merge
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'a', bold: true }, { text: 'b', bold: true }] }] }
  const out = await roundtrip(m)
  eq(out.blocks[0].runs.length, 1, 'identical adjacent merges to 1')
  eq(out.blocks[0].runs[0].text, 'ab', 'merged text ab')
  ok(out.blocks[0].runs[0].bold === true, 'merged keeps bold')
}

// 4. adjacent differing runs do NOT merge
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'a', bold: true }, { text: 'b', italic: true }] }] }
  const out = await roundtrip(m)
  eq(out.blocks[0].runs.length, 2, 'differing runs stay 2')
  eq(out.blocks[0].runs[0].text, 'a', 'first a')
  eq(out.blocks[0].runs[1].text, 'b', 'second b')
}

// 5. empty runs -> {kind:'paragraph', runs:[]} roundtrip
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [] }] }
  const out = await roundtrip(m)
  eq(out.blocks[0], { kind: 'paragraph', runs: [] }, 'empty runs paragraph')
  const m2 = { version: 1, blocks: [{ kind: 'heading', level: 1, runs: [] }] }
  const out2 = await roundtrip(m2)
  eq(out2.blocks[0], { kind: 'heading', level: 1, runs: [] }, 'empty heading runs')
}

// 6. colour normalisation lowercase -> uppercase
{
  const m = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'x', color: '#abc123' }] }] }
  const out = await roundtrip(m)
  eq(out.blocks[0].runs[0].color, '#ABC123', 'lowercase color -> uppercase')
}

// 7. table is now first-class (was degraded in slice 2 — that assertion is intentionally removed)
{
  const m = { version: 1, blocks: [
    { kind: 'table', rows: [[[{ text: 'cell' }]]] },
    { kind: 'table', rows: [] },
  ]}
  let out
  let threw = false
  try { out = await roundtrip(m) } catch (e) { threw = true; console.log('FAIL: threw', e.message) }
  ok(!threw, 'table does not throw')
  ok(out.blocks[0].kind === 'table', '1x1 table roundtrips as table (not degraded)')
  eq(out.blocks[0].rows, [[[{ text: 'cell' }]]], '1x1 table cell preserved')
  ok(out.blocks[1].kind === 'table', 'empty table roundtrips as table')
  eq(out.blocks[1].rows, [], 'empty table rows [] preserved')
  // old degrade assertions (kind==='paragraph') removed — tables are no longer flattened
}

// 8. full ~6 blocks mixing all supported shapes
{
  const m = {
    version: 1,
    blocks: [
      { kind: 'paragraph', runs: [{ text: 'p1' }] },
      { kind: 'heading', level: 1, runs: [{ text: 'h1', bold: true }] },
      { kind: 'paragraph', runs: [{ text: 'a', italic: true }, { text: 'b', italic: true, color: '#ff0000' }, { text: 'c' }] },
      { kind: 'heading', level: 3, runs: [{ text: 'h3', fontFamily: 'Georgia', size: 20 }] },
      { kind: 'paragraph', runs: [] },
      { kind: 'paragraph', runs: [{ text: 'mix', bold: true, italic: true, underline: true, color: '#123abc', size: 12, fontFamily: 'Arial' }, { text: ' 中文' }] },
    ],
  }
  const out = await roundtrip(m)
  eq(out, { version: 1, blocks: [
    { kind: 'paragraph', runs: [{ text: 'p1' }] },
    { kind: 'heading', level: 1, runs: [{ text: 'h1', bold: true }] },
    { kind: 'paragraph', runs: [{ text: 'a', italic: true }, { text: 'b', italic: true, color: '#FF0000' }, { text: 'c' }] },
    { kind: 'heading', level: 3, runs: [{ text: 'h3', size: 20, fontFamily: 'Georgia', color: undefined } ].map(r => Object.fromEntries(Object.entries(r).filter(([,v])=>v!==undefined))) },
    { kind: 'paragraph', runs: [] },
    { kind: 'paragraph', runs: [{ text: 'mix', bold: true, italic: true, underline: true, color: '#123ABC', size: 12, fontFamily: 'Arial' }, { text: ' 中文' }] },
  ] }, 'full 6-block roundtrip (with color upper)')
  ok(out.blocks.length === 6, '6 blocks preserved')
}

// 9. font-family CJK fallback is literal, not undefined, correctly ordered
{
  const probe = { text: 'x', fontFamily: 'Calibri' }
  const ed2 = freshEditor()
  ed2.update(() => { const { $createParagraphNode } = require('lexical'); const root = $getRoot(); const p = $createParagraphNode(); p.append(runToTextNode(probe)); root.append(p) }, { discrete: true })
  await new Promise(r => setTimeout(r, 30))
  ed2.getEditorState().read(() => {
    const p = $getRoot().getFirstChild()
    const tn = p.getFirstChild()
    const style = tn.getStyle()
    ok(style.includes('Microsoft YaHei'), 'font style contains literal Microsoft YaHei')
    ok(style.includes('PingFang SC'), 'font style contains literal PingFang SC')
    ok(!style.includes('undefined'), 'font style does not contain undefined')
    ok(style.includes('sans-serif'), 'font style contains sans-serif')
    const qi = style.indexOf('"Calibri"')
    const yi = style.indexOf('Microsoft YaHei')
    const pi = style.indexOf('PingFang SC')
    const si = style.lastIndexOf('sans-serif')
    ok(qi !== -1 && yi !== -1 && pi !== -1 && si !== -1, 'font style has all parts for ordering')
    ok(qi < yi && yi < pi && pi < si, 'quoted user family before CJK families and chain ends with sans-serif')
    const m = style.match(/font-family:[^;]*/)
    ok(m !== null && m[0].trim().endsWith('sans-serif'), 'font-family chain ends with sans-serif')
  })
}

// 10. flat bullet list (3 items) round-trips
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'a' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'b' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'c' }] },
  ]}
  const out = await roundtrip(m)
  eq(out, m, 'flat bullet list 3 items roundtrip')
  // lexical root has one list with 3 items (bullet)
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const kids = $getRoot().getChildren()
    ok(kids.length === 1 && $isListNode(kids[0]), 'flat bullet: single list node at root')
    ok(kids[0].getListType() === 'bullet', 'flat bullet: listType bullet')
    ok(kids[0].getChildren().length === 3, 'flat bullet: 3 list items')
  })
}

// 11. numbered list round-trips (ordered:true)
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'one' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'two' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'three' }] },
  ]}
  const out = await roundtrip(m)
  eq(out, m, 'numbered list 3 items roundtrip')
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const list = $getRoot().getFirstChild()
    ok($isListNode(list) && list.getListType() === 'number', 'numbered list: listType number')
  })
}

// 12. nested list (level 0,1,2) round-trips with exact levels
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'top' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'mid' }] },
    { kind: 'listItem', ordered: false, level: 2, runs: [{ text: 'deep' }] },
  ]}
  const out = await roundtrip(m)
  eq(out, m, 'nested 0,1,2 bullet list roundtrip')
  // also mixed nesting depth to ensure level values survive
  const m2 = { version: 1, blocks: [
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'a' }] },
    { kind: 'listItem', ordered: true, level: 1, runs: [{ text: 'b' }] },
    { kind: 'listItem', ordered: false, level: 2, runs: [{ text: 'c' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'd' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'e' }] },
  ]}
  const out2 = await roundtrip(m2)
  eq(out2, m2, 'nested mixed ordered roundtrip 0..2')
}

// 13. mixed document: paragraph → bullet list → heading → numbered list
{
  const m = { version: 1, blocks: [
    { kind: 'paragraph', runs: [{ text: 'intro' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'bi1' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'bi2' }] },
    { kind: 'heading', level: 2, runs: [{ text: 'section' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'ni1' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'ni2' }] },
  ]}
  const out = await roundtrip(m)
  eq(out, m, 'mixed doc: para -> bullet -> heading -> numbered')
  // lexical root order check: para, list(bullet), heading, list(number)
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const kids = $getRoot().getChildren()
    ok(kids.length === 4, 'mixed doc: 4 root children')
    ok($isParagraphNode(kids[0]), 'mixed doc: first is paragraph')
    ok($isListNode(kids[1]) && kids[1].getListType() === 'bullet', 'mixed doc: second is bullet list')
    ok(kids[2].getType() === 'heading', 'mixed doc: third is heading')
    ok($isListNode(kids[3]) && kids[3].getListType() === 'number', 'mixed doc: fourth is numbered list')
  })
}

// 14. same-level switch from bullet to numbered starts new list and both come back
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'b1' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'b2' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'n1' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'n2' }] },
  ]}
  const out = await roundtrip(m)
  eq(out, m, 'same-level bullet->numbered preserves ordered per item')
  // lexical must be two sibling lists
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const kids = $getRoot().getChildren()
    ok(kids.length === 2, 'switch ordered: two root lists')
    ok($isListNode(kids[0]) && kids[0].getListType() === 'bullet', 'switch ordered: first is bullet')
    ok($isListNode(kids[1]) && kids[1].getListType() === 'number', 'switch ordered: second is number')
    ok(kids[0].getChildren().length === 2, 'switch ordered: bullet has 2 items')
    ok(kids[1].getChildren().length === 2, 'switch ordered: numbered has 2 items')
  })
}

// 15. runs inside list items keep formatting (bold + colour)
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'bold', bold: true }, { text: ' plain' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'coloured', color: '#FF0000' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'nested bold', bold: true, color: '#00AAFF' }] },
  ]}
  const out = await roundtrip(m)
  eq(out, m, 'runs inside list items keep bold+colour')
}

// 16. level jump 0 -> 2 is clamped to 0 -> 1 (only one deeper allowed)
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'a' }] },
    { kind: 'listItem', ordered: false, level: 2, runs: [{ text: 'b' }] },
    { kind: 'listItem', ordered: false, level: 2, runs: [{ text: 'c' }] },
  ]}
  const out = await roundtrip(m)
  eq(out.blocks[0].level, 0, 'jump 0->2: first stays 0')
  eq(out.blocks[1].level, 1, 'jump 0->2: second clamped to 1')
  eq(out.blocks[2].level, 2, 'jump 0->2: third goes to 2 (prev 1 -> +1 allowed)')
}

// 17. level down: 0,1,2 -> 1 restores correctly
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'a' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'b' }] },
    { kind: 'listItem', ordered: false, level: 2, runs: [{ text: 'c' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'd' }] },
  ]}
  const out = await roundtrip(m)
  eq(out.blocks[3].level, 1, 'level down 2->1 restores 1')
  eq(out, m, 'level down full roundtrip')
  // 0,1 -> 0 also
  const m2 = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'a' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'b' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'c' }] },
  ]}
  const out2 = await roundtrip(m2)
  eq(out2, m2, 'level down 1->0 roundtrip')
}

// 18. level jump 0 -> 5 is still clamped to 1
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'a' }] },
    { kind: 'listItem', ordered: false, level: 5, runs: [{ text: 'b' }] },
  ]}
  const out = await roundtrip(m)
  eq(out.blocks[1].level, 1, 'jump 0->5 clamped to 1')
}

// 19. compatibility: negative and fractional levels clamped to integer >=0
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: -3, runs: [{ text: 'neg' }] },
    { kind: 'listItem', ordered: true, level: 1.9, runs: [{ text: 'frac' }] },
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'zero' }] },
  ]}
  const out = await roundtrip(m)
  ok(out.blocks[0].level >= 0 && Number.isInteger(out.blocks[0].level), 'negative level -> integer >=0')
  eq(out.blocks[0].level, 0, 'negative -3 -> 0')
  eq(out.blocks[1].level, 1, 'fractional 1.9 floors to 1')
  ok(out.blocks[0].ordered === false && out.blocks[1].ordered === true, 'ordered strict boolean survives')
  ok(out.blocks.every(b => b.level >= 0 && Number.isInteger(b.level)), 'all levels are integers >=0')
}

// 20. ordered strict boolean: truthy non-boolean does not become ordered
{
  // docModel built with ordered=1 (truthy but not === true) should become bullet in lexical
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: 1, level: 0, runs: [{ text: 'truthy' }] },
  ]}
  const out = await roundtrip(m)
  ok(out.blocks[0].ordered === false, 'ordered=1 coerces to false (only ===true is ordered)')
}

// 21. paragraph/list isolation: heading between lists resets nesting
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'a' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'b' }] },
    { kind: 'heading', level: 2, runs: [{ text: 'break' }] },
    { kind: 'listItem', ordered: false, level: 1, runs: [{ text: 'c' }] },
  ]}
  const out = await roundtrip(m)
  // after heading, level 1 with no preceding level 0 in that run is clamped to 0
  eq(out.blocks[3].level, 0, 'level after heading with no prior context clamps to 0')
  eq(out.blocks[3].ordered, false, 'ordered survives after heading break')
}

// 22. 2x2 plain text table round-trips
{
  const m = { version: 1, blocks: [{ kind: 'table', rows: [
    [[{ text: 'a' }], [{ text: 'b' }]],
    [[{ text: 'c' }], [{ text: 'd' }]],
  ]}] }
  const out = await roundtrip(m)
  eq(out, m, '2x2 plain table roundtrip')
  // lexical shape: TableNode -> 2 TableRowNodes each with 2 TableCellNodes each containing one paragraph
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const kids = $getRoot().getChildren()
    ok(kids.length === 1, '2x2 table: one root child')
    const { $isTableNode } = require('@lexical/table')
    const { $isTableRowNode } = require('@lexical/table')
    const { $isTableCellNode } = require('@lexical/table')
    ok($isTableNode(kids[0]), '2x2 table: root child is TableNode')
    const rows = kids[0].getChildren()
    ok(rows.length === 2, '2x2 table: 2 rows')
    ok($isTableRowNode(rows[0]) && $isTableRowNode(rows[1]), '2x2 rows are TableRowNodes')
    for (const row of rows) {
      const cells = row.getChildren()
      ok(cells.length === 2, '2x2: each row has 2 cells')
      for (const cell of cells) {
        ok($isTableCellNode(cell), 'cell is TableCellNode')
        const paras = cell.getChildren().filter(c => $isParagraphNode(c))
        ok(paras.length === 1, 'cell contains exactly one paragraph')
      }
    }
  })
}

// 23. formatted runs inside cells (bold + colour) survive
{
  const m = { version: 1, blocks: [{ kind: 'table', rows: [
    [[{ text: 'bold', bold: true }, { text: ' plain' }], [{ text: 'col', color: '#FF0000' }]],
    [[{ text: 'both', bold: true, color: '#00AAFF', size: 14, fontFamily: 'Arial' }], [{ text: 'x', italic: true, underline: true }]],
  ]}] }
  const out = await roundtrip(m)
  eq(out, m, 'formatted runs inside cells survive (bold+colour+size+font)')
}

// 24. 1xN and Nx1 tables round-trip
{
  const m1 = { version: 1, blocks: [{ kind: 'table', rows: [
    [[{ text: 'a' }], [{ text: 'b' }], [{ text: 'c' }], [{ text: 'd' }]],
  ]}] }
  eq(await roundtrip(m1), m1, '1x4 table roundtrip')
  const m2 = { version: 1, blocks: [{ kind: 'table', rows: [
    [[{ text: 'a' }]],
    [[{ text: 'b' }]],
    [[{ text: 'c' }]],
    [[{ text: 'd' }]],
  ]}] }
  eq(await roundtrip(m2), m2, '4x1 table roundtrip')
}

// 25. empty cell keeps position and comes back as [] (not [{text:''}])
{
  const m = { version: 1, blocks: [{ kind: 'table', rows: [
    [[{ text: 'a' }], []],
    [[], [{ text: 'd' }]],
  ]}] }
  const out = await roundtrip(m)
  eq(out, m, 'empty cells keep position and stay []')
  ok(Array.isArray(out.blocks[0].rows[0][1]) && out.blocks[0].rows[0][1].length === 0, 'empty cell [0][1] is []')
  ok(Array.isArray(out.blocks[0].rows[1][0]) && out.blocks[0].rows[1][0].length === 0, 'empty cell [1][0] is []')
  // ensure no empty-string runs leaked
  for (const row of out.blocks[0].rows) for (const cell of row) for (const r of cell) ok(r.text !== '' || !!r.bold || !!r.italic || !!r.underline || !!r.color || r.size !== undefined || !!r.fontFamily, 'no empty-string run without attrs in empty-adjacent cells')
  // lexical: empty cell still has one (empty) paragraph so table is structurally valid
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const table = $getRoot().getFirstChild()
    const row0 = table.getChildren()[0]
    const cell01 = row0.getChildren()[1]
    ok(cell01.getChildren().length === 1 && $isParagraphNode(cell01.getChildren()[0]), 'empty cell still has one paragraph')
    ok(cell01.getChildren()[0].getChildren().length === 0, 'empty cell paragraph has no text nodes')
  })
}

// 26. ragged rows are padded to rectangle on export; padded cells are []
{
  const m = { version: 1, blocks: [{ kind: 'table', rows: [
    [[{ text: 'a' }], [{ text: 'b' }], [{ text: 'c' }]],
    [[{ text: 'd' }]],
    [[{ text: 'e' }], [{ text: 'f' }]],
  ]}] }
  const out = await roundtrip(m)
  // Lexical tables are rectangular -> export pads ragged rows to maxCols with []
  const expected = { version: 1, blocks: [{ kind: 'table', rows: [
    [[{ text: 'a' }], [{ text: 'b' }], [{ text: 'c' }]],
    [[{ text: 'd' }], [], []],
    [[{ text: 'e' }], [{ text: 'f' }], []],
  ]}] }
  eq(out, expected, 'ragged rows padded to rectangle with []')
  // re-import of padded form does not grow text (padded cells are empty, not "")
  const out2 = await roundtrip(out)
  eq(out2, expected, 'padded ragged table stable on second roundtrip')
}

// 27. empty table (rows:[]) round-trips without throwing and stays table
{
  const m = { version: 1, blocks: [{ kind: 'table', rows: [] }] }
  let threw = false
  let out
  try { out = await roundtrip(m) } catch (e) { threw = true; console.log('FAIL empty table threw', e.message) }
  ok(!threw, 'empty table does not throw')
  eq(out, m, 'empty table rows:[] roundtrip')
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const { $isTableNode } = require('@lexical/table')
    const kids = $getRoot().getChildren()
    ok(kids.length === 1 && $isTableNode(kids[0]), 'empty table: TableNode at root')
    ok(kids[0].getChildren().length === 0, 'empty table: zero rows')
  })
}

// 28. mixed document: paragraph -> table -> heading -> list -> table (order preserved)
{
  const m = { version: 1, blocks: [
    { kind: 'paragraph', runs: [{ text: 'intro' }] },
    { kind: 'table', rows: [[[{ text: 't1' }], [{ text: 't2' }]]] },
    { kind: 'heading', level: 2, runs: [{ text: 'sec' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'li1' }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'li2' }] },
    { kind: 'table', rows: [[[{ text: 'b1' }]], [[{ text: 'b2' }]]] },
  ]}
  const out = await roundtrip(m)
  eq(out, m, 'mixed para->table->heading->list->table roundtrip order preserved')
  const ed = freshEditor()
  docModelToLexicalState(m, ed)
  await new Promise(r => setTimeout(r, 60))
  ed.getEditorState().read(() => {
    const kids = $getRoot().getChildren()
    ok(kids.length === 5, 'mixed doc: 5 root children (list collapses 2 items into 1 list)')
    const { $isTableNode } = require('@lexical/table')
    ok($isParagraphNode(kids[0]), 'mixed doc: first is paragraph')
    ok($isTableNode(kids[1]), 'mixed doc: second is TableNode')
    ok(kids[2].getType() === 'heading', 'mixed doc: third is heading')
    ok($isListNode(kids[3]), 'mixed doc: fourth is ListNode')
    ok($isTableNode(kids[4]), 'mixed doc: fifth is TableNode')
  })
}

// 29. cell with multiple paragraphs: ceiling is "concatenate with \n"
{
  const { $createParagraphNode, $createTextNode } = require('lexical')
  const { $createTableCellNode, $createTableNode, $createTableRowNode } = require('@lexical/table')
  const ed = freshEditor()
  ed.update(() => {
    const root = $getRoot()
    const table = $createTableNode()
    const row = $createTableRowNode()
    const cell = $createTableCellNode()
    const p1 = $createParagraphNode()
    p1.append($createTextNode('first'))
    const p2 = $createParagraphNode()
    p2.append($createTextNode('second'))
    cell.append(p1, p2)
    row.append(cell)
    table.append(row)
    root.append(table)
  }, { discrete: true })
  await new Promise(r => setTimeout(r, 60))
  const out = lexicalStateToDocModel(ed.getEditorState())
  ok(out.blocks[0].kind === 'table', 'multi-para cell exports as table')
  // ceiling is newline-joined; plain runs may split at the boundary into two adjacent plain runs — assert joined text
  const joined = out.blocks[0].rows[0][0].map(r => r.text).join('')
  eq(joined, 'first\nsecond', 'multi-para cell joined text is first\\nsecond')
  // also assert no attrs leaked (both sides plain) — single or split plain runs both acceptable
  ok(out.blocks[0].rows[0][0].every(r => !r.bold && !r.italic && !r.underline && !r.color && r.size===undefined && !r.fontFamily), 'multi-para plain cell runs stay plain')
}

console.log(`\nAll ${pass} assertions passed`)
