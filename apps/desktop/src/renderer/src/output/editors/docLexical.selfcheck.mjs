/**
 * Run: node --import tsx apps/desktop/src/renderer/src/output/editors/docLexical.selfcheck.mjs
 * Uses createHeadlessEditor (@lexical/headless) — no DOM/React/jsdom.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
// Use CJS requires so docLexical.ts (loaded via tsx) and headless share the same lexical instance
// (tsx import of 'lexical' resolves to CJS when imported from a file via require path — verified)
const { createHeadlessEditor } = require('@lexical/headless')
const docLex = await import('./docLexical.ts')
const { DOC_LEXICAL_NODES, docModelToLexicalState, lexicalStateToDocModel, runToTextNode, textNodeToRun } = docLex
const { $getRoot } = require('lexical')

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
function runInEditor(fn) {
  const ed = freshEditor()
  ed.update(() => fn(require('lexical'), require('@lexical/rich-text')), { discrete: true })
  return ed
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
  // single-attr cases
  for (const [run, label] of [
    [{ text: 'b', bold: true }, 'bold'],
    [{ text: 'i', italic: true }, 'italic'],
    [{ text: 'u', underline: true }, 'underline'],
    [{ text: 'c', color: '#ff0000' }, 'color'],
    [{ text: 's', size: 14 }, 'size'],
    [{ text: 'f', fontFamily: 'Arial' }, 'fontFamily'],
  ]) {
    const out = await roundtrip({ version: 1, blocks: [{ kind: 'paragraph', runs: [run] }] })
    // color normalizes to uppercase
    const expected = run.color ? { ...run, color: run.color.toUpperCase() } : run
    eq(out.blocks[0].runs[0], expected, `attr ${label}`)
  }
  // combo with CJK text
  const combo = { text: '中文 CJK 🎉', bold: true, italic: true, underline: true, color: '#00aaff', size: 18, fontFamily: 'My Font' }
  const outCombo = await roundtrip({ version: 1, blocks: [{ kind: 'paragraph', runs: [combo] }] })
  eq(outCombo.blocks[0].runs[0], { ...combo, color: '#00AAFF' }, 'combo bold+italic+underline+color+size+fontFamily+CJK')

  // direct runToTextNode/textNodeToRun roundtrip via headless editor read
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
  // heading with empty runs also keeps shape (as heading with empty runs) — but via paragraph+heading path it should produce heading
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

// 7. listItem / table degrade without throw
{
  const m = { version: 1, blocks: [
    { kind: 'listItem', ordered: true, level: 0, runs: [{ text: 'li' }] },
    { kind: 'table', rows: [[[{ text: 'cell' }]]] },
    { kind: 'table', rows: [] },
  ]}
  let out
  let threw = false
  try { out = await roundtrip(m) } catch (e) { threw = true; console.log('FAIL: threw', e.message) }
  ok(!threw, 'listItem/table do not throw')
  ok(out.blocks[0].kind === 'paragraph', 'listItem degrades to paragraph')
  ok(out.blocks[1].kind === 'paragraph', 'table degrades to paragraph')
  ok(out.blocks[1].runs[0].text === 'cell', 'table first cell text preserved')
  ok(out.blocks[2].kind === 'paragraph', 'empty table degrades to paragraph')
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
  // above: adjust expected for fontFamily/size extraction — verify count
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

console.log(`\nAll ${pass} assertions passed`)
