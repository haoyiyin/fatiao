import assert from 'node:assert/strict'
import { exportMenuItemsFor } from './exportMenu.ts'

let n = 0
function menuEq(input, expected, label) {
  const m = exportMenuItemsFor(input)
  assert.deepEqual(m, { mode: 'menu', items: expected }, label)
  n++; console.log('PASS', label)
}
function single(input, label) {
  const m = exportMenuItemsFor(input)
  assert.equal(m.mode, 'single', label)
  n++; console.log('PASS', label)
}
function hidden(input, label) {
  const m = exportMenuItemsFor(input)
  assert.equal(m.mode, 'hidden', label)
  n++; console.log('PASS', label)
}
function ok(cond, label) { assert.ok(cond, label); n++; console.log('PASS', label) }

hidden({ format: 'app' }, 'app → hidden')
single({ format: 'image' }, 'image → single')

// document/word/doc → menu [md, docx] (md first, docx second, not single)
menuEq({ format: 'document' }, ['md', 'docx'], 'document → [md, docx]')
menuEq({ format: 'word' }, ['md', 'docx'], 'word → [md, docx]')
menuEq({ format: 'doc' }, ['md', 'docx'], 'doc → [md, docx]')

// spreadsheet/sheet → menu [csv, xlsx]
menuEq({ format: 'spreadsheet' }, ['csv', 'xlsx'], 'spreadsheet → [csv, xlsx]')
menuEq({ format: 'sheet' }, ['csv', 'xlsx'], 'sheet → [csv, xlsx]')

// deck → [pdf, pptx] (pdf first)
menuEq({ format: 'deck' }, ['pdf', 'pptx'], 'deck → [pdf, pptx]')

// html (all variants) → [pdf, pptx] — no html item
menuEq({ format: 'html' }, ['pdf', 'pptx'], 'html pure → [pdf, pptx]')
menuEq({ format: 'html', sourcePath: 'a.html' }, ['pdf', 'pptx'], 'html(.html) → [pdf, pptx]')
menuEq({ format: 'html', sourcePath: 'a.pptx' }, ['pdf', 'pptx'], 'html(pptx-lineage) → [pdf, pptx]')
menuEq({ format: 'html', sourcePath: 'a.docx' }, ['pdf', 'pptx'], 'html(docx-lineage) → [pdf, pptx]')
menuEq({ format: 'html', sourcePath: 'a.doc' }, ['pdf', 'pptx'], 'html(.doc-lineage) → [pdf, pptx]')

// file fallback same as main
menuEq({ format: 'file', sourcePath: 'a.pptx' }, ['pdf', 'pptx'], 'file(pptx) → [pdf, pptx]')
menuEq({ format: 'file', sourcePath: 'a.docx' }, ['md', 'docx'], 'file(docx) → [md, docx]')
menuEq({ format: 'file', sourcePath: 'a.doc' }, ['md', 'docx'], 'file(.doc) → [md, docx]')
menuEq({ format: 'file', sourcePath: 'a.xlsx' }, ['csv', 'xlsx'], 'file(xlsx) → [csv, xlsx]')
menuEq({ format: 'file', sourcePath: 'a.csv' }, ['csv', 'xlsx'], 'file(csv) → [csv, xlsx]')
single({ format: 'file', sourcePath: 'a.zip' }, 'file(zip) → single')
single({ format: 'file' }, 'file(no ext) → single')
single({ format: 'file', sourcePath: 'a.pdf' }, 'file(pdf) → single')

// html never appears in any menu
{
  const cases = [
    { format: 'document' }, { format: 'word' }, { format: 'spreadsheet' },
    { format: 'sheet' }, { format: 'deck' },
    { format: 'html' }, { format: 'html', sourcePath: 'a.pptx' }, { format: 'html', sourcePath: 'a.docx' },
    { format: 'file', sourcePath: 'a.pptx' }, { format: 'file', sourcePath: 'a.docx' }, { format: 'file', sourcePath: 'a.xlsx' },
  ]
  for (const c of cases) {
    const m = exportMenuItemsFor(c)
    if (m.mode === 'menu') ok(!m.items.includes('html'), `no html in menu for ${JSON.stringify(c)}`)
  }
}

// document is menu md then docx not single
{
  const m = exportMenuItemsFor({ format: 'document' })
  ok(m.mode === 'menu' && m.items[0] === 'md' && m.items[1] === 'docx', 'document is menu md then docx not single')
}
// spreadsheet is menu csv then xlsx not single
{
  const m = exportMenuItemsFor({ format: 'spreadsheet' })
  ok(m.mode === 'menu' && m.items[0] === 'csv' && m.items[1] === 'xlsx', 'spreadsheet is menu csv then xlsx not single')
}
// deck pdf then pptx
{
  const m = exportMenuItemsFor({ format: 'deck' })
  ok(m.mode === 'menu' && m.items[0] === 'pdf' && m.items[1] === 'pptx', 'deck pdf then pptx')
}

console.log(`\nALL PASS (${n} assertions)`)
