/**
 * exportMenu selfcheck — run:
 *   node --import tsx apps/desktop/src/renderer/src/output/editors/exportMenu.selfcheck.mjs
 *
 * Covers the export-menu matrix for the artifact editor shell (user round-9
 * requirements C & D):
 *   C. Word (docx/word) and spreadsheet (xlsx/sheet/spreadsheet) menus contain
 *      NO PDF item.
 *   D. Pure web artifacts (format 'html', no office source) contain NEITHER
 *      Word (docx) NOR PPTX; office-lineage html KEEPS its native re-export.
 */
import assert from 'node:assert/strict'
import { exportMenuItemsFor } from './exportMenu.ts'

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

function menuEq(input, expected, label) {
  const m = exportMenuItemsFor(input)
  assert.deepEqual(m, { mode: 'menu', items: expected }, label)
  n++
  console.log('PASS', label)
}

function single(input, label) {
  const m = exportMenuItemsFor(input)
  assert.equal(m.mode, 'single', label)
  n++
  console.log('PASS', label)
}

function hidden(input, label) {
  const m = exportMenuItemsFor(input)
  assert.equal(m.mode, 'hidden', label)
  n++
  console.log('PASS', label)
}

// ── non-exportable ──
hidden({ format: 'app' }, 'app → no export control')
single({ format: 'image' }, 'image → single (direct save)')

// ── single native download (no sub-menu) ──
single({ format: 'word' }, 'word → single (docx download, no PDF)')
single({ format: 'document' }, 'document → single')
single({ format: 'spreadsheet' }, 'spreadsheet → single (xlsx download, no PDF)')
single({ format: 'sheet' }, 'sheet → single (xlsx download, no PDF)')
single({ format: 'doc' }, 'doc → single (docx download, no PDF)')
single({ format: 'pdf' }, 'pdf → single')
single({ format: 'office' }, 'office → single')
single({ format: 'file', sourcePath: 'a.zip' }, 'file(zip) → single')
single({ format: 'file', sourcePath: 'a.doc' }, 'file(.doc legacy) → single native download')
single({ format: 'file', sourcePath: 'a.xlsx' }, 'file(xlsx) → single (spreadsheet: no PDF)')

// ── menu (dropdown) ──
menuEq({ format: 'deck' }, ['pptx', 'pdf'], 'deck → [pptx, pdf]')
menuEq({ format: 'file', sourcePath: 'a.pptx' }, ['pptx', 'pdf'], 'file(pptx) → [pptx, pdf]')

// ── requirement C: Word menus have no PDF ──
single({ format: 'file', sourcePath: 'a.docx' }, 'file(docx) → single (collapsed from [docx], no PDF)')
menuEq({ format: 'html', sourcePath: 'a.docx' }, ['html', 'docx'], 'html(docx-lineage) → [html, docx] (no PDF, Word kept)')
menuEq({ format: 'html', sourcePath: 'a.doc' }, ['html', 'docx'], 'html(.doc-lineage) → [html, docx] (no PDF, Word kept)')

// ── requirement D: pure web html has no Word/PPTX ──
menuEq({ format: 'html' }, ['html', 'pdf'], 'pure html → [html, pdf] (no Word/PPTX)')
menuEq({ format: 'html', sourcePath: 'a.html' }, ['html', 'pdf'], 'html(.html) → [html, pdf] (no Word/PPTX)')

// ── office-lineage html keeps its native re-export ──
menuEq({ format: 'html', sourcePath: 'a.pptx' }, ['html', 'pdf', 'pptx'], 'html(pptx-lineage) → keeps PPTX + PDF')
menuEq({ format: 'html', sourcePath: 'a.ppt' }, ['html', 'pdf', 'pptx'], 'html(.ppt-lineage) → keeps PPTX + PDF')

// ── negative invariants across the whole matrix ──
{
  const wordForms = [
    { format: 'word' },
    { format: 'doc' },
    { format: 'file', sourcePath: 'x.docx' },
    { format: 'html', sourcePath: 'x.docx' },
  ]
  for (const f of wordForms) {
    const m = exportMenuItemsFor(f)
    if (m.mode === 'menu') ok(!m.items.includes('pdf'), `no PDF in Word form ${JSON.stringify(f)}`)
    else ok(m.mode === 'single', `Word form ${JSON.stringify(f)} is single-download (no PDF)`)
  }
  const sheetForms = [
    { format: 'spreadsheet' },
    { format: 'sheet' },
    { format: 'file', sourcePath: 'x.xlsx' },
  ]
  for (const f of sheetForms) {
    const m = exportMenuItemsFor(f)
    if (m.mode === 'menu') ok(!m.items.includes('pdf'), `no PDF in sheet form ${JSON.stringify(f)}`)
    else ok(m.mode === 'single', `sheet form ${JSON.stringify(f)} is single-download (no PDF)`)
  }
  const pureHtmlForms = [{ format: 'html' }, { format: 'html', sourcePath: 'x.html' }]
  for (const f of pureHtmlForms) {
    const m = exportMenuItemsFor(f)
    ok(m.mode === 'menu' && !m.items.includes('docx') && !m.items.includes('pptx'),
      `pure html ${JSON.stringify(f)} has no Word/PPTX`)
  }
}

console.log(`\nALL PASS (${n} assertions)`)
