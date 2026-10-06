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

// document/word/doc → menu [md, docx, pdf] (md first, docx second, pdf appended, not single)
menuEq({ format: 'document' }, ['md', 'docx', 'pdf'], 'document → [md, docx, pdf]')
menuEq({ format: 'word' }, ['md', 'docx', 'pdf'], 'word → [md, docx, pdf]')
menuEq({ format: 'doc' }, ['md', 'docx', 'pdf'], 'doc → [md, docx, pdf]')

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

// 2026-10-01: the engine-PDF set widened to all six Office families — the menu now offers PDF for a
// document/sheet card whose recorded source is .doc/.xls too (main takes the engine road for those).
menuEq({ format: 'document', sourcePath: 'a.doc' }, ['pdf', 'md', 'docx'], 'document(.doc-lineage) → [pdf, md, docx]')
menuEq({ format: 'sheet', sourcePath: 'a.xls' }, ['pdf', 'csv', 'xlsx'], 'sheet(.xls-lineage) → [pdf, csv, xlsx]')
menuEq({ format: 'document', sourcePath: 'a.docx' }, ['pdf', 'md', 'docx'], 'document(.docx-lineage) → [pdf, md, docx]')
menuEq({ format: 'sheet', sourcePath: 'a.xlsx' }, ['pdf', 'csv', 'xlsx'], 'sheet(.xlsx-lineage) → [pdf, csv, xlsx]')
menuEq({ format: 'document', sourcePath: 'a.md' }, ['md', 'docx', 'pdf'], 'document(.md) → [md, docx, pdf] (no engine PDF)')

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

// sheet (full-workbook model: MANY worksheets kept) → menu [csv, xlsx] regardless of
// tab count. The per-worksheet CSV selector is deliberately NOT a menu item: `ExportMenuInput`
// carries no sheet count. The shell labels the csv entry with the editor's ACTIVE worksheet
// ("导出当前表（<表名>）") and passes that `sheetName` through `artifact:export`; xlsx writes
// every worksheet and needs no selection.
menuEq({ format: 'sheet' }, ['csv', 'xlsx'], 'sheet (multi-sheet workbook) → [csv, xlsx]')
{
  const m = exportMenuItemsFor({ format: 'sheet' })
  ok(m.mode === 'menu' && m.items.length === 2 && m.items[0] === 'csv',
    'sheet menu still leads with csv (one CSV per active worksheet)')
  ok(m.mode === 'menu' && m.items[1] === 'xlsx',
    'sheet menu still offers xlsx (writes every worksheet, no selection needed)')
  ok(m.mode === 'menu' && !m.items.some((k) => k === 'sheet' || k === 'csv-all'),
    'no synthetic "all worksheets" menu item was added')
}

console.log(`\nALL PASS (${n} assertions)`)
