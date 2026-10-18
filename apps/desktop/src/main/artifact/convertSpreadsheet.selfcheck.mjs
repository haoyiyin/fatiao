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
const { parseSheet } = await jiti.import('./parseSheet.ts')
const { SheetModelSchema } = await jiti.import('./officeModel.ts')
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

// ── QA fixtures (Lane B) ────────────────────────────────────────────────────────────────────────
// The wave's fixtures live outside the repo (read-only). When they are absent (CI / clean clone)
// the SAME shapes are built in-process, so these gates never silently skip.
const QA_FX = '/home/user/ff-e2e/qa14/fx'
function qaFixture(name) {
  const p = join(QA_FX, name)
  return existsSync(p) ? p : null
}

function writeTmp(name, buf) {
  const p = join(tmpDir(), name)
  writeFileSync(p, buf)
  return p
}

async function writeRawXlsx(parts) {
  const zip = new JSZip()
  for (const [k, v] of Object.entries(parts)) zip.file(k, v)
  return writeTmp('raw.xlsx', await zip.generateAsync({ type: 'nodebuffer' }))
}

const REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'
const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const REL_T = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

/** Minimal single-sheet raw workbook around a supplied <sheetData> body. */
async function writeOneSheetXlsx(sheetDataXml, extra = {}) {
  const parts = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_T}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${MAIN_NS}" xmlns:r="${REL_T}"><sheets><sheet name="Sheet" sheetId="1" r:id="rId1"/></sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_T}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN_NS}"><sheetData>${sheetDataXml}</sheetData></worksheet>`,
    ...extra,
  }
  return writeRawXlsx(parts)
}

/** formulas-cached.xlsx shape: formulas WITH their cached results (number / string / error). */
const FORMULA_CASES = [
  ['B2', 'n', '1+2+3', '6'],
  ['B3', 'n', 'AVERAGE(2,4,6)', '4'],
  ['B4', 'str', 'IF(1&gt;0,&quot;yes&quot;,&quot;no&quot;)', 'yes'],
  ['B5', 'n', 'COUNTA(A1:A20)', '17'],
  ['B6', 'str', 'CONCATENATE(&quot;a&quot;,&quot;b&quot;)', 'ab'],
  ['B7', 'n', 'ROUND(3.14159,2)', '3.14'],
]
async function formulasCachedFixture() {
  const real = qaFixture('formulas-cached.xlsx')
  if (real) return real
  const rows = FORMULA_CASES.map(([ref, t, f, v]) => `<row r="${parseInt(ref.slice(1), 10)}"><c r="${ref}" t="${t}"><f>${f}</f><v>${v}</v></c></row>`).join('')
  return writeOneSheetXlsx(rows)
}

/** layout.xlsx shape: hidden col D + hidden row 6 + a commented A5 on the 2nd sheet + a veryHidden tab. */
async function layoutFixture() {
  const real = qaFixture('layout.xlsx')
  if (real) return real
  return writeRawXlsx({
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet4.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/comments/comment1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.comments+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_T}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${MAIN_NS}" xmlns:r="${REL_T}"><sheets><sheet name="Layout" sheetId="1" state="visible" r:id="rId1"/><sheet name="ColFreeze" sheetId="2" state="visible" r:id="rId2"/><sheet name="Protected" sheetId="3" state="visible" r:id="rId3"/><sheet name="VeryHidden" sheetId="4" state="veryHidden" r:id="rId4"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${REL_NS}"><Relationship Id="rId1" Type="${REL_T}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL_T}/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="${REL_T}/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="${REL_T}/worksheet" Target="worksheets/sheet4.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN_NS}"><cols><col width="30" customWidth="1" min="1" max="1"/><col hidden="1" width="13" customWidth="1" min="4" max="4"/></cols><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Merged title (A1:C1)</t></is></c><c r="D1" t="inlineStr"><is><t>hidden column value</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>A2</t></is></c><c r="B2" t="inlineStr"><is><t>B2</t></is></c><c r="C2" t="inlineStr"><is><t>C2</t></is></c></row><row r="6" hidden="1"><c r="A6" t="inlineStr"><is><t>hidden row value</t></is></c></row><row r="7"><c r="A7" t="inlineStr"><is><t>after hidden row</t></is></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells></worksheet>`,
    'xl/worksheets/sheet2.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN_NS}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c></row><row r="5"><c r="A5" t="inlineStr"><is><t>comment target</t></is></c></row></sheetData></worksheet>`,
    'xl/worksheets/sheet3.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN_NS}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>protected cell value</t></is></c></row></sheetData></worksheet>`,
    'xl/worksheets/sheet4.xml': `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${MAIN_NS}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>very hidden content</t></is></c></row></sheetData></worksheet>`,
    'xl/worksheets/_rels/sheet2.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${REL_NS}"><Relationship Type="${REL_T}/comments" Target="/xl/comments/comment1.xml" Id="comments"/></Relationships>`,
    'xl/comments/comment1.xml': `<?xml version="1.0" encoding="UTF-8"?><comments xmlns="${MAIN_NS}"><authors><author>QA14</author></authors><commentList><comment ref="A5" authorId="0" shapeId="0"><text><t>QA14 comment text</t></text></comment></commentList></comments>`,
  })
}

/** ctrl.xlsx shape: XML-illegal control chars + a DDE injection formula (with an empty cached value). */
async function ctrlFixture() {
  const real = qaFixture('ctrl.xlsx')
  if (real) return real
  return writeOneSheetXlsx(
    '<row r="1"><c r="A1" t="inlineStr"><is><t>ctrl&#1;&#2;chars</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>null&#0;byte</t></is></c></row>' +
      '<row r="3"><c r="A3" t="inlineStr"><is><t>del&#127;char</t></is></c></row>' +
      '<row r="4"><c r="A4" t="inlineStr"><is><t>formula-injection</t></is></c><c r="B4"><f>cmd|"/c calc"!A0</f><v></v></c></row>' +
      '<row r="5"><c r="A5" t="inlineStr"><is><t>csv-quote</t></is></c><c r="B5" t="inlineStr"><is><t>a"b</t></is></c></row>',
  )
}

function cellMap(tab) {
  return Object.fromEntries((tab?.cells ?? []).map((c) => [c.ref, c]))
}

async function partString(buf, name) {
  const zip = await JSZip.loadAsync(buf)
  const f = zip.file(name)
  return f ? f.async('string') : null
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

  // ══ Lane B (xlsx fidelity & safety) ═══════════════════════════════════════════════════════════

  // 14. B1 formula cells keep their CACHED value on export: <f> AND <v> in one cell, typed by value
  // (number = no t attr, string = t="str", bool = t="b", error = t="e"), fullCalcOnLoad still on.
  // Before the fix the writer emitted <f> only, so every formula cell re-imported as ''.
  {
    const p = await formulasCachedFixture()
    const m1 = await parseSheet(p)
    const before = cellMap(m1.sheets[0])
    assert(before.B2?.formula === '=1+2+3' && before.B2?.value?.v === 6, `14 source B2 formula+value (got ${JSON.stringify(before.B2)})`)
    assert(before.B4?.value?.v === 'yes' && before.B6?.value?.v === 'ab', '14 source string results parsed')
    assert(before.B7?.value?.v === 3.14, '14 source B7 3.14')

    const buf = await sheetToXlsx(m1)
    const xml = await partString(buf, 'xl/worksheets/sheet1.xml')
    assert(xml.includes('<f>1+2+3</f><v>6</v>'), '14 writer: number formula cell carries <f>+<v>')
    assert(/t="str"[^>]*><f>IF[^<]*<\/f><v>yes<\/v>/.test(xml), '14 writer: string result uses t="str" + <v>')
    assert(/t="str"[^>]*><f>CONCATENATE[^<]*<\/f><v>ab<\/v>/.test(xml), '14 writer: second string result')
    const wbXml = (await partString(buf, 'xl/workbook.xml')) ?? ''
    assert(wbXml.includes('fullCalcOnLoad="1"'), '14 writer keeps fullCalcOnLoad')

    const m2 = await parseSheet(writeTmp('formulas-rt.xlsx', buf))
    const after = cellMap(m2.sheets[0])
    const got = ['B2', 'B3', 'B4', 'B5', 'B6', 'B7'].map((r) => after[r]?.value?.v)
    assert(
      JSON.stringify(got) === JSON.stringify([6, 4, 'yes', 17, 'ab', 3.14]),
      `14 export→reimport B2..B7 = 6/4/yes/17/ab/3.14 (got ${JSON.stringify(got)})`,
    )
    assert(after.B2?.formula === '=1+2+3' && after.B5?.formula === '=COUNTA(A1:A20)', '14 formulas survive next to their cached values')
  }

  // 15. B2 hidden rows/cols: <row hidden> / <col hidden> → SheetTab.hiddenRows/hiddenCols (0-based),
  // written back and re-imported.
  {
    const m1 = await parseSheet(await layoutFixture())
    const s1 = m1.sheets[0]
    assert(JSON.stringify(s1.hiddenCols) === JSON.stringify([3]), `15 hiddenCols=[3] (got ${JSON.stringify(s1.hiddenCols)})`)
    assert(JSON.stringify(s1.hiddenRows) === JSON.stringify([5]), `15 hiddenRows=[5] (got ${JSON.stringify(s1.hiddenRows)})`)
    assert(s1.colWidths?.[3] === 13, `15 hidden col keeps its width (got ${s1.colWidths?.[3]})`)
    assert(s1.hiddenRows === undefined || s1.hiddenCols.length === 1, '15 hidden col list is deduped')

    assert(m1.sheets[3].hiddenState === 'veryHidden' && m1.sheets[3].hidden === true, `15 veryHidden level parsed (got ${JSON.stringify(m1.sheets[3].hiddenState)})`)
    assert(m1.sheets[0].hiddenState === undefined, '15 visible sheet has no hiddenState')
    // schema 也是数据面：漏声明 = 写盘再读回时被剥掉（#134）
    const m1s = SheetModelSchema.parse(m1)
    assert(m1s.sheets[3].hiddenState === 'veryHidden', '15 hiddenState survives SheetModelSchema')
    assert(JSON.stringify(m1s.sheets[0].hiddenCols) === '[3]' && JSON.stringify(m1s.sheets[0].hiddenRows) === '[5]', '15 hidden rows/cols survive SheetModelSchema')

    const buf = await sheetToXlsx(m1s)
    const xml = await partString(buf, 'xl/worksheets/sheet1.xml')
    assert(/<col min="4" max="4"[^>]*hidden="1"/.test(xml), '15 writer: hidden column carries hidden="1"')
    assert(/<row r="6"[^>]*hidden="1"/.test(xml), '15 writer: hidden row carries hidden="1"')
    const m2 = await parseSheet(writeTmp('layout-rt.xlsx', buf))
    assert(JSON.stringify(m2.sheets[0].hiddenCols) === '[3]' && JSON.stringify(m2.sheets[0].hiddenRows) === '[5]', `15 round-trip keeps hidden row/col (got ${JSON.stringify(m2.sheets[0].hiddenCols)}/${JSON.stringify(m2.sheets[0].hiddenRows)})`)
    assert(m2.sheets[3].hiddenState === 'veryHidden', `15 round-trip keeps veryHidden (got ${JSON.stringify(m2.sheets[3].hiddenState)})`)
    const wb = await partString(buf, 'xl/workbook.xml')
    assert(/state="veryHidden"/.test(wb), '15 writer emits state="veryHidden"')
  }

  // 16. B5 classic comments: xl/comments*.xml → SheetCell.comment, written back as a comments part
  // (+ the sheet rels and content-type override that make it discoverable).
  {
    const m1 = await parseSheet(await layoutFixture())
    const a5 = m1.sheets[1].cells.find((c) => c.ref === 'A5')
    assert(a5?.comment?.text === 'QA14 comment text', `16 comment text (got ${JSON.stringify(a5?.comment)})`)
    assert(a5?.comment?.author === 'QA14', `16 comment author (got ${JSON.stringify(a5?.comment?.author)})`)
    assert(m1.sheets[0].cells.every((c) => c.comment === undefined), '16 comments stay on their own sheet')

    const buf = await sheetToXlsx(m1)
    const rels = (await partString(buf, 'xl/worksheets/_rels/sheet2.xml.rels')) ?? ''
    assert(rels.includes('/relationships/comments'), '16 writer: sheet rels point at the comments part')
    const ct = (await partString(buf, '[Content_Types].xml')) ?? ''
    assert(/ContentType="application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.comments\+xml"/.test(ct), '16 writer: comments content-type override')
    const commentsPart = await partString(buf, 'xl/comments2.xml')
    assert(commentsPart != null && commentsPart.includes('QA14 comment text'), '16 writer: comments part carries the text')

    const m2 = await parseSheet(writeTmp('layout-comments-rt.xlsx', buf))
    const a5b = m2.sheets[1].cells.find((c) => c.ref === 'A5')
    assert(a5b?.comment?.text === 'QA14 comment text', `16 round-trip keeps the comment (got ${JSON.stringify(a5b?.comment)})`)
  }

  // 17. B6 formula-injection neutralisation: a DDE formula is flagged on import and written as INERT
  // TEXT (inlineStr, apostrophe prefix) instead of a live formula — and never re-arms on a second pass.
  {
    const m1 = await parseSheet(await ctrlFixture())
    const b4 = cellMap(m1.sheets[0]).B4
    assert(b4?.dangerous === true, `17 B4 flagged dangerous (got ${JSON.stringify(b4)})`)
    assert(b4?.formula?.startsWith('=cmd|') === true, `17 formula preserved on import (got ${JSON.stringify(b4?.formula)})`)

    // schema 也是数据面：漏声明 = 写盘时 dangerous 已被剥掉，注入防线静默失效（#134）
    const m1s = SheetModelSchema.parse(m1)
    assert(cellMap(m1s.sheets[0]).B4?.dangerous === true, '17 dangerous survives SheetModelSchema')

    const buf = await sheetToXlsx(m1s)
    const xml = await partString(buf, 'xl/worksheets/sheet1.xml')
    const cell = /<c r="B4"[^>]*>[\s\S]*?<\/c>/.exec(xml)?.[0] ?? ''
    assert(cell.includes('t="inlineStr"'), `17 writer: B4 is inlineStr text (got ${cell})`)
    assert(!cell.includes('<f>'), `17 writer: B4 carries no <f> (got ${cell})`)
    assert(!xml.includes('<f>'), '17 no live formula anywhere in the exported part')

    const m2 = await parseSheet(writeTmp('ctrl-rt.xlsx', buf))
    const b4b = cellMap(m2.sheets[0]).B4
    assert(b4b?.formula === undefined, `17 re-import has no formula (got ${JSON.stringify(b4b)})`)
    assert(b4b?.value?.t === 's' && String(b4b?.value?.v).startsWith("'=cmd|"), `17 re-import is text starting with an apostrophe (got ${JSON.stringify(b4b?.value)})`)

    const buf2 = await sheetToXlsx(m2)
    const m3 = await parseSheet(writeTmp('ctrl-rt2.xlsx', buf2))
    const b4c = cellMap(m3.sheets[0]).B4
    assert(b4c?.value?.v === b4b?.value?.v && b4c?.formula === undefined, `17 second pass is stable, no double prefix (got ${JSON.stringify(b4c?.value)})`)
  }

  // 18. B7 control-char scrubbing: XML-1.0-illegal C0 code points never reach the model, and a second
  // export→reimport cannot shorten the text again. Legal DEL / tab / LF / CR are NOT stripped.
  {
    const m1 = await parseSheet(await ctrlFixture())
    const a1 = cellMap(m1.sheets[0]).A1
    assert(a1?.value?.v === 'ctrlchars', `18 A1 has no \\u0001/\\u0002 (got ${JSON.stringify(a1?.value?.v)})`)
    assert(a1?.value?.v === undefined || !a1.value.v.includes('\u0001'), '18 A1 free of U+0001')
    const a2 = cellMap(m1.sheets[0]).A2
    assert(a2?.value?.v === undefined || !a2.value.v.includes('\u0001'), '18 null-byte cell free of U+0001')
    const a3 = cellMap(m1.sheets[0]).A3
    const a3Cp = Array.from(a3?.value?.v ?? '').map((ch) => ch.codePointAt(0).toString(16)).join(',')
    assert(a3?.value?.v?.includes('\u007f') === true, `18 legal DEL survives parsing (got codepoints ${a3Cp})`)

    const m2 = await parseSheet(writeTmp('ctrl-chars-rt.xlsx', await sheetToXlsx(m1)))
    const a1b = cellMap(m2.sheets[0]).A1
    assert(a1b?.value?.v === a1?.value?.v, `18 text stable across export→reimport (got ${JSON.stringify(a1b?.value?.v)})`)
    const m3 = await parseSheet(writeTmp('ctrl-chars-rt2.xlsx', await sheetToXlsx(m2)))
    assert(cellMap(m3.sheets[0]).A1?.value?.v === a1?.value?.v, '18 no second shrink on the next round')
  }

  console.log('convertSpreadsheet.selfcheck PASS')
} finally {
  cleanup()
}
