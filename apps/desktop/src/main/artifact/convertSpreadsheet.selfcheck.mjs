/**
 * Run: node --import tsx apps/desktop/src/main/artifact/convertSpreadsheet.selfcheck.mjs
 *
 * Fixtures are built in-process (hand-rolled OOXML zip / our own writer) into a mkdtemp dir and
 * removed at the end — no network, no checked-in binaries.
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
// `@fatiao/shared` must load the WORKTREE copy: npm links node_modules/@fatiao/shared
// to a tree outside this worktree, so the runtime import in convertSpreadsheet.ts would
// miss F5's formatter. Same redirect as apps/desktop/src/renderer/src/i18n/i18n.selfcheck.mjs.
const sharedIndex =
  [
    join(here, '../../../../../packages/shared/src/index.ts'),
    join(process.cwd(), 'packages/shared/src/index.ts'),
  ].find((p) => existsSync(p)) ?? ''
const jiti = createJiti(here, sharedIndex ? { alias: { '@fatiao/shared': sharedIndex } } : undefined)
const {
  convertXlsxToCsv,
  convertXlsxToSheets,
  sheetTabToCsv,
  sheetModelNames,
  sheetImportWarning,
  safeSheetFileNamePart,
  csvFileNameForSheet,
  sheetModelCsvExports,
  detectWorksheetOverflow,
} = await jiti.import('./convertSpreadsheet.ts')
const { sheetToXlsx } = await jiti.import('./xlsxOoxml.ts')
const { SHEET_MAX_ROWS: MAX_ROWS, SHEET_MAX_COLS: MAX_COLS } = await jiti.import('./officeHtmlSanitize.ts')
const { default: JSZip } = await import('jszip')

function assert(cond, label) { if (!cond) { console.error('FAIL:', label); process.exit(1) } console.log('PASS:', label) }

const tmpDirs = []
function tmpDir() {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-csv-'))
  tmpDirs.push(dir)
  return dir
}
function cleanup() {
  for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true }) } catch { /* best effort */ } }
}

function colLetter(index) {
  let n = index, s = ''
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1 } while (n >= 0)
  return s
}

async function tmpXlsxFromModel(model) {
  const buf = await sheetToXlsx(model)
  const p = join(tmpDir(), 't.xlsx')
  writeFileSync(p, buf)
  return p
}

// ── Hand-rolled OOXML: a real 3-worksheet workbook (no writer involved) ─────────
// Sheet1 "概览": inline strings + a number + a cached formula.
// Sheet2 "明细": sharedStrings cells only.
// Sheet3 "空表": empty sheetData.
async function buildThreeSheetXlsx() {
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="概览" sheetId="1" r:id="rId1"/><sheet name="明细" sheetId="2" r:id="rId2"/><sheet name="空表" sheetId="3" r:id="rId3"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/sharedStrings.xml', `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3"><si><t>项目</t></si><si><t>金额</t></si><si><t>差旅</t></si></sst>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>月份</t></is></c><c r="B1" t="inlineStr"><is><t>收入</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>一月</t></is></c><c r="B2"><v>1200</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>合计</t></is></c><c r="B3"><f>SUM(B2:B2)</f><v>1200</v></c></row></sheetData></worksheet>`)
  zip.file('xl/worksheets/sheet2.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>88.5</v></c></row></sheetData></worksheet>`)
  zip.file('xl/worksheets/sheet3.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = join(tmpDir(), 'three-sheets.xlsx')
  writeFileSync(p, buf)
  return p
}

try {
  // 1. convertXlsxToCsv keeps its old "first sheet only" contract
  {
    const model = { version:1, sheets:[
      { name:'Sheet1', cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'H1'}},{ref:'B1',row:0,col:1,value:{t:'s',v:'H2'}},{ref:'A2',row:1,col:0,value:{t:'s',v:'a'}},{ref:'B2',row:1,col:1,value:{t:'s',v:'b'}}], maxRow:1, maxCol:1 },
      { name:'Extra', cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'drop'}}], maxRow:0, maxCol:0 },
      { name:'Third', cells:[], maxRow:0, maxCol:0 },
    ]}
    const p = await tmpXlsxFromModel(model)
    const r = await convertXlsxToCsv(p)
    assert(r.ok, '1 ok')
    assert(r.content.includes('H1,H2') || r.content.includes('H1'), '1 csv header')
    assert(r.content.includes('a,b'), '1 csv row')
    assert(r.droppedSheets.length===2 && r.droppedSheets.includes('Extra') && r.droppedSheets.includes('Third'), '1 droppedSheets 2')
    assert(r.warnings.some(w=>w.includes('Extra')), '1 warnings mention Extra')
    assert(!r.content.includes('drop'), '1 extra sheet not emitted')
  }

  // 2. malformed -> ok false not throw
  {
    const r = await convertXlsxToCsv('C:/no/such/file.xlsx')
    assert(r.ok===false, '2 malformed ok false')
    assert(r.reason, '2 reason')
    const r2 = await convertXlsxToCsv('C:/Users/example/fatiao/apps/desktop/src/main/artifact/parseDoc.ts')
    assert(r2.ok===false, '2 non-zip not throw')
  }

  // 3. csv quoting: comma and quote
  {
    const model = { version:1, sheets:[{ name:'S', cells:[
      {ref:'A1',row:0,col:0,value:{t:'s',v:'a,b'}},
      {ref:'B1',row:0,col:1,value:{t:'s',v:'c\"d'}},
      {ref:'A2',row:1,col:0,value:{t:'n',v:42}},
    ], maxRow:1, maxCol:1 }] }
    const p = await tmpXlsxFromModel(model)
    const r = await convertXlsxToCsv(p)
    assert(r.content.includes('"a,b"'), '3 comma quoted')
    assert(r.content.includes('"c""d"') || r.content.includes('c""d'), '3 quote escaped')
  }

  // 4. mutation: remove second sheet -> droppedSheets should change (empty vs 1)
  {
    const model = { version:1, sheets:[{ name:'S', cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'x'}}], maxRow:0, maxCol:0 }] }
    const p = await tmpXlsxFromModel(model)
    const r = await convertXlsxToCsv(p)
    assert(r.droppedSheets.length===0, '4 no extra -> droppedSheets empty')
    assert(r.ok, '4 single sheet ok')
  }

  // 5. empty sheet -> empty csv not throw
  {
    const model = { version:1, sheets:[{ name:'S', cells:[], maxRow:0, maxCol:0 }] }
    const p = await tmpXlsxFromModel(model)
    const r = await convertXlsxToCsv(p)
    assert(r.ok, '5 empty sheet ok')
    assert(r.content==='', '5 empty csv')
  }

  // ── 6. THE FULL-WORKBOOK CASE: three-sheet xlsx → three tabs, names/cells/dims intact ──
  {
    const p = await buildThreeSheetXlsx()
    const r = await convertXlsxToSheets(p)
    assert(r.ok === true, '6 convertXlsxToSheets ok')
    assert(r.model !== null, '6 model not null')
    assert(r.model.sheets.length === 3, `6 three tabs kept (got ${r.model.sheets.length})`)
    assert(JSON.stringify(r.sheetNames) === JSON.stringify(['概览','明细','空表']), `6 names+order (got ${JSON.stringify(r.sheetNames)})`)
    // no silent drops: nothing is reported as dropped, and the multi-tab warning names them
    assert(!r.warnings.some(w => w.includes('跳过')), '6 no sheet reported as dropped')
    assert(r.warnings.some(w => w.includes('3 张工作表') && w.includes('概览') && w.includes('明细') && w.includes('空表')), `6 warning names all sheets (got ${JSON.stringify(r.warnings)})`)
    assert(r.warnings.some(w => w.includes('空工作表') && w.includes('空表')), '6 empty tab called out by name')

    const [overview, detail, empty] = r.model.sheets
    // tab 1: inline strings + number + cached formula
    assert(overview.name === '概览', '6 tab1 name')
    assert(overview.maxRow === 2 && overview.maxCol === 1, `6 tab1 dims 2/1 (got ${overview.maxRow}/${overview.maxCol})`)
    const o = Object.fromEntries(overview.cells.map(c => [c.ref, c]))
    assert(o.A1.value.t === 's' && o.A1.value.v === '月份', '6 tab1 A1 月份')
    assert(o.B2.value.t === 'n' && o.B2.value.v === 1200, '6 tab1 B2 1200')
    assert(o.B3.formula === '=SUM(B2:B2)' && o.B3.value.v === 1200, '6 tab1 B3 cached formula kept')
    // tab 2: sharedStrings-only sheet — proves tabs are parsed independently of sheet 1
    assert(detail.name === '明细', '6 tab2 name')
    assert(detail.maxRow === 1 && detail.maxCol === 1, `6 tab2 dims 1/1 (got ${detail.maxRow}/${detail.maxCol})`)
    const d = Object.fromEntries(detail.cells.map(c => [c.ref, c]))
    assert(d.A1.value.v === '项目' && d.B1.value.v === '金额', '6 tab2 shared strings decoded')
    assert(d.A2.value.v === '差旅' && d.B2.value.v === 88.5, '6 tab2 row2')
    // tab 3: empty but present
    assert(empty.name === '空表' && empty.cells.length === 0, '6 tab3 present and empty')
    // CSV text of a non-first tab is reachable (this is what per-sheet export hands out)
    assert(sheetTabToCsv(detail).includes('项目,金额'), '6 tab2 renders its own csv')
  }

  // 7. per-sheet CSV export: one file per tab, <artifact>-<sheet>.csv, names sanitized
  {
    const p = await buildThreeSheetXlsx()
    const r = await convertXlsxToSheets(p)
    const exports = sheetModelCsvExports(r.model, { artifactName: '预算 2026.xlsx' })
    assert(exports.items.length === 3, `7 three exports (got ${exports.items.length})`)
    assert(exports.items[0].fileName === '预算 2026-概览.csv', `7 filename 1 (got ${exports.items[0].fileName})`)
    assert(exports.items[1].fileName === '预算 2026-明细.csv', '7 filename 2')
    assert(exports.items[2].fileName === '预算 2026-空表.csv', '7 filename 3')
    assert(exports.items[0].csv.split('\n')[0] === '月份,收入', '7 sheet1 csv header')
    assert(exports.items[1].csv.split('\n')[1] === '差旅,88.5', '7 sheet2 csv row')
    assert(exports.items[2].csv === '', '7 empty tab -> empty csv (not a crash)')
    // subset export by API-level sheetName
    const one = sheetModelCsvExports(r.model, { artifactName: 'book.xlsx', sheetName: '明细' })
    assert(one.items.length === 1 && one.items[0].sheetName === '明细', '7 sheetName selects exactly one tab')
    assert(one.items[0].fileName === 'book-明细.csv', '7 selected filename')
    // unknown sheet: never silently falls back to the first sheet
    const miss = sheetModelCsvExports(r.model, { artifactName: 'book.xlsx', sheetName: 'nope' })
    assert(miss.items.length === 0, '7 unknown sheet -> no items')
    assert(miss.reason && miss.reason.includes('nope') && miss.reason.includes('概览'), `7 unknown sheet reason lists available (got ${miss.reason})`)
    assert(miss.warnings.length === 1, '7 unknown sheet warns')
  }

  // 8. filename sanitization: path separators / reserved chars / trailing dots, no empty name
  {
    assert(safeSheetFileNamePart('a/b\\c:d*e?f"g<h>i|j') === 'a_b_c_d_e_f_g_h_i_j', `8 illegal chars sanitized (got ${safeSheetFileNamePart('a/b\\c:d*e?f"g<h>i|j')})`)
    assert(safeSheetFileNamePart('   ') === 'Sheet', '8 blank -> fallback')
    assert(safeSheetFileNamePart('..') === 'Sheet', '8 dots-only -> fallback')
    assert(safeSheetFileNamePart('name.') === 'name', '8 trailing dot stripped')
    assert(safeSheetFileNamePart('x'.repeat(200)).length === 80, '8 capped at 80 chars')
    assert(csvFileNameForSheet(undefined, 'S1') === 'table-S1.csv', '8 no artifact name -> table- prefix')
    assert(csvFileNameForSheet('报表.CSV', 'S1') === '报表-S1.csv', '8 artifact .csv suffix dropped')
  }

  // 9. single-sheet workbook: no multi-tab warning, still 1 export
  {
    const model = { version:1, sheets:[{ name:'Only', cells:[{ref:'A1',row:0,col:0,value:{t:'n',v:7}}], maxRow:0, maxCol:0 }] }
    const p = await tmpXlsxFromModel(model)
    const r = await convertXlsxToSheets(p)
    assert(r.ok && r.model.sheets.length === 1, '9 single sheet kept')
    assert(r.warnings.length === 0, `9 single sheet -> no warning (got ${JSON.stringify(r.warnings)})`)
    assert(sheetModelNames(r.model)[0] === 'Only', '9 sheetModelNames')
    assert(sheetModelCsvExports(r.model, { artifactName: 'x.xlsx' }).items[0].fileName === 'x-Only.csv', '9 single export name')
  }

  // 10. degradation: unparsable file -> ok false, no throw, model null
  {
    const bad = join(tmpDir(), 'notes.txt')
    writeFileSync(bad, 'not a zip')
    const r = await convertXlsxToSheets(bad)
    assert(r.ok === false && r.model === null, '10 unparsable -> ok false / model null')
    assert(r.reason && r.warnings.length === 1, '10 unparsable reports a reason')
    assert(sheetImportWarning([]).length === 0 && sheetImportWarning(['a']).length === 0, '10 single/empty -> no multi-tab warning')
    assert(sheetImportWarning(['a','b'])[0].includes('2 张工作表'), '10 two tabs -> warning')
  }

  // 11. F-SHEET-CAP row side: a worksheet with more rows than the cap must warn, never stay silent.
  // Fixture is generated in-process (raw OOXML, cap+123 rows) — no machine-local path.
  {
    const overRows = MAX_ROWS + 123
    const rowsXml = Array.from({ length: overRows }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join('')
    const zip = new JSZip()
    zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)
    zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
    zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet" sheetId="1" r:id="rId1"/></sheets></workbook>`)
    zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
    zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:A${overRows}"/><sheetData>${rowsXml}</sheetData></worksheet>`)
    const p = join(tmpDir(), 'rowsover.xlsx')
    writeFileSync(p, await zip.generateAsync({ type: 'nodebuffer' }))
    const r = await convertXlsxToSheets(p)
    assert(r.ok === true, '11 rowsover ok')
    assert(r.model !== null && r.model.sheets.length === 1, '11 rowsover one sheet')
    assert(r.model.sheets[0].cells.length === MAX_ROWS, `11 rowsover cells capped at ${MAX_ROWS} (got ${r.model.sheets[0].cells.length})`)
    assert(
      r.warnings.some(w => w.includes('截断') && w.includes(String(overRows)) && w.includes(String(MAX_ROWS))),
      `11 rowsover emits truncation warning (got ${JSON.stringify(r.warnings)})`,
    )
  }

  // 12. F-SHEET-CAP column side: a raw worksheet wider than the cap must warn about columns.
  {
    const width = MAX_COLS + 44
    const cellsXml = Array.from({ length: width }, (_, c) => `<c r="${colLetter(c)}1"><v>${c}</v></c>`).join('')
    const zip = new JSZip()
    zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`)
    zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
    zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Wide" sheetId="1" r:id="rId1"/></sheets></workbook>`)
    zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
    zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${colLetter(width - 1)}1"/><sheetData><row r="1">${cellsXml}</row></sheetData></worksheet>`)
    const p = join(tmpDir(), 'wide.xlsx')
    writeFileSync(p, await zip.generateAsync({ type: 'nodebuffer' }))
    const r = await convertXlsxToSheets(p)
    assert(r.ok === true, '12 wide ok')
    assert(r.model.sheets[0].cells.length === MAX_COLS, `12 wide cells capped at ${MAX_COLS} (got ${r.model.sheets[0].cells.length})`)
    assert(r.warnings.some(w => w.includes('截断') && w.includes('列')), `12 wide emits column-truncation warning (got ${JSON.stringify(r.warnings)})`)
    assert(!r.warnings.some(w => w.includes('截断') && w.includes('行')), '12 wide: no row-truncation warning')
  }

  // 13. detectWorksheetOverflow contract (no warnings for within-cap shapes).
  {
    const small = '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>'
    assert(detectWorksheetOverflow(small).rows === 1 && detectWorksheetOverflow(small).cols === 1, '13 small sheet within cap')
    const over = MAX_ROWS + 5
    const bigXml = '<worksheet><sheetData>' + Array.from({ length: over }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${i}</v></c></row>`).join('') + '</sheetData></worksheet>'
    assert(detectWorksheetOverflow(bigXml).rows === over, `13 overflow rows counted (got ${detectWorksheetOverflow(bigXml).rows})`)
    assert(detectWorksheetOverflow(bigXml).cols === 1, '13 overflow cols counted')
    assert(detectWorksheetOverflow('<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>').rows === 1, '13 missing-r fallback counts rows')
    assert(detectWorksheetOverflow('<worksheet/>').rows === 0, '13 no rows -> 0')
  }

  console.log('convertSpreadsheet.selfcheck PASS')
} finally {
  cleanup()
}
