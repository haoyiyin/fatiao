/**
 * Run: node apps/desktop/src/main/artifact/parseSheet.selfcheck.mjs
 *       or: cd /c/Users/example/fatiao && node C:/Users/example/fatiao-preview-fix/apps/desktop/src/main/artifact/parseSheet.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { parseSheet } = await jiti.import('./parseSheet.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

function tmpFile(name, buf) {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-ps-'))
  const p = join(dir, name)
  writeFileSync(p, buf)
  return p
}

async function buildXlsx({ withChart = false, withSharedStrings = null, rows } = {}) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  // [Content_Types].xml
  let ct = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`
  if (withChart) {
    ct = ct.replace('</Types>', `<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/><Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>`)
  }
  if (withSharedStrings) {
    // already covered by Default xml, but add override for clarity
  }
  zip.file('[Content_Types].xml', ct)
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="测试表" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)

  if (withSharedStrings) {
    // withSharedStrings: string[] raw si inner fragments e.g. ['<t>foo</t>', '<r><t>a</t></r><r><t>b</t></r>']
    const siXml = withSharedStrings.map(s => `<si>${s}</si>`).join('')
    zip.file('xl/sharedStrings.xml', `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${withSharedStrings.length}" uniqueCount="${withSharedStrings.length}">${siXml}</sst>`)
    // sheet with t=s
    const rowXml = rows.map((r, ri) => {
      const cells = r.map((c, ci) => {
        const ref = String.fromCharCode(65 + ci) + (ri + 1)
        if (c.t === 's') return `<c r="${ref}" t="s"><v>${c.v}</v></c>`
        if (c.t === 'n') return `<c r="${ref}" t="n"><v>${c.v}</v></c>`
        if (c.t === 'b') return `<c r="${ref}" t="b"><v>${c.v ? 1 : 0}</v></c>`
        if (c.t === 'e') return `<c r="${ref}" t="e"/>`
        return `<c r="${ref}"><v>${c.v}</v></c>`
      }).join('')
      return `<row r="${ri + 1}">${cells}</row>`
    }).join('')
    zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`)
  } else if (rows) {
    const rowXml = rows.map((r, ri) => {
      const cells = r.map((c, ci) => {
        const ref = String.fromCharCode(65 + ci) + (ri + 1)
        if (c.t === 'inlineStr') return `<c r="${ref}" t="inlineStr"><is><t>${c.v}</t></is></c>`
        if (c.t === 's') return `<c r="${ref}" t="s"><v>${c.v}</v></c>`
        if (c.t === 'n') return `<c r="${ref}"><v>${c.v}</v></c>`
        return `<c r="${ref}"><v>${c.v}</v></c>`
      }).join('')
      return `<row r="${ri + 1}">${cells}</row>`
    }).join('')
    // if withChart, add drawing reference
    let wsXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>${rowXml}</sheetData>`
    if (withChart) wsXml += `<drawing r:id="rId1"/>`
    wsXml += `</worksheet>`
    zip.file('xl/worksheets/sheet1.xml', wsXml)
  } else {
    // default 2col x3 rows with Chinese
    const rowXml = `<row r="1"><c r="A1" t="inlineStr"><is><t>姓名</t></is></c><c r="B1" t="inlineStr"><is><t>分数</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>张三</t></is></c><c r="B2"><v>90</v></c></row><row r="3"><c r="A3" t="inlineStr"><is><t>李四</t></is></c><c r="B3"><v>85</v></c></row>`
    let wsXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData>${rowXml}</sheetData>`
    if (withChart) wsXml += `<drawing r:id="rId1"/>`
    wsXml += `</worksheet>`
    zip.file('xl/worksheets/sheet1.xml', wsXml)
  }

  if (withChart) {
    zip.file('xl/worksheets/_rels/sheet1.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing1.xml"/></Relationships>`)
    // use default-namespace wsDr + oneCellAnchor + graphicFrame/c:chart like real file (triggers ExcelJS anchors bug)
    zip.file('xl/drawings/drawing1.xml', `<wsDr xmlns="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><oneCellAnchor><from><col>0</col><colOff>0</colOff><row>5</row><rowOff>0</rowOff></from><ext cx="4680000" cy="2520000"/><graphicFrame><nvGraphicFramePr><cNvPr id="1" name="Chart 1"/><cNvGraphicFramePr/></nvGraphicFramePr><xfrm/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId1"/></a:graphicData></a:graphic></graphicFrame><clientData/></oneCellAnchor></wsDr>`)
    zip.file('xl/drawings/_rels/drawing1.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart1.xml"/></Relationships>`)
    zip.file('xl/charts/chart1.xml', `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:plotArea><c:barChart><c:barDir val="col"/></c:barChart></c:plotArea></c:chart></c:chartSpace>`)
  }

  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  return buf
}

// 1. normal xlsx 2col x3 rows Chinese
{
  const buf = await buildXlsx()
  const p = tmpFile('normal.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '1 normal not null')
  assert(m.sheets.length === 1 && m.sheets[0].name === '测试表', '1 sheet name')
  assert(m.sheets[0].cells.length === 6, '1 6 cells')
  const get = (ref) => m.sheets[0].cells.find(c => c.ref === ref)
  assert(get('A1')?.value.t === 's' && get('A1')?.value.v === '姓名', '1 A1 姓名')
  assert(get('B1')?.value.v === '分数', '1 B1 分数')
  assert(get('A2')?.value.v === '张三', '1 A2 张三')
  assert(get('B2')?.value.t === 'n' && get('B2')?.value.v === 90, '1 B2 90')
  assert(get('A3')?.value.v === '李四', '1 A3 李四')
  assert(get('B3')?.value.v === 85, '1 B3 85')
}

// 2. chart drawing — ExcelJS should fail with anchors, parseSheet should succeed
{
  const buf = await buildXlsx({ withChart: true })
  const p = tmpFile('chart.xlsx', buf)
  // prove ExcelJS crashes
  let excelErr = null
  try {
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.readFile(p)
  } catch (e) {
    excelErr = e
  }
  // Some exceljs versions swallow and return but our file should trigger
  // Check message contains anchors if error exists; otherwise note
  if (excelErr) {
    const msg = String(excelErr.message ?? excelErr)
    console.log('  evidence: ExcelJS error:', msg.slice(0, 400))
    assert(/anchors/i.test(msg), '2 ExcelJS throws anchors error')
  } else {
    console.log('  note: ExcelJS did not throw (version tolerates chart); still check parseSheet succeeds')
    // still assert parseSheet works; don't fail on exceljs tolerance
    console.log('PASS: 2 ExcelJS evidence skipped (tolerant build) — parseSheet still tested')
  }
  const m = await parseSheet(p)
  assert(m !== null, '2 parseSheet chart not null')
  assert(m.sheets[0].cells.length === 6, '2 parseSheet chart 6 cells')
  assert(m.sheets[0].cells.some(c => c.value.t === 's' && c.value.v === '张三'), '2 parseSheet chart has 张三')
}

// 3. real file
{
  const real = 'C:\\Users\\example\\AppData\\Roaming\\Fatiao\\sessions\\20260909102014\\Fatiao_自我介绍_配套数据.xlsx'
  if (!existsSync(real)) {
    console.log('SKIP: 3 real file not found')
  } else {
    const m = await parseSheet(real)
    assert(m !== null, '3 real not null')
    assert(m.sheets.length > 0, '3 sheets non-empty')
    const s0 = m.sheets[0]
    assert(s0.maxRow > 0 && s0.maxCol > 0, `3 maxRow ${s0.maxRow} maxCol ${s0.maxCol} >0`)
    assert(m.sheets.some(s => s.cells.some(c => c.value.t === 's')), '3 has s cell')
    console.log(`  real: sheets=[${m.sheets.map(s=>s.name).join(', ')}] s0 maxRow=${s0.maxRow} maxCol=${s0.maxCol} cells=${s0.cells.length}`)
  }
}

// 4. garbage / corrupt -> null not throw
{
  const p1 = tmpFile('garbage.bin', Buffer.from('not a zip at all'))
  const r1 = await parseSheet(p1)
  assert(r1 === null, '4 garbage -> null')
  const p2 = tmpFile('corrupt.zip', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]))
  const r2 = await parseSheet(p2)
  assert(r2 === null, '4 corrupt zip -> null')
  // missing file? readFileSync will throw -> should return null
  const r3 = await parseSheet('C:\\no\\such\\file.xlsx')
  assert(r3 === null, '4 missing file -> null')
}

// 5. sharedStrings with rich text <si><r><t>a</t></r><r><t>b</t></r></si>
{
  const buf = await buildXlsx({
    withSharedStrings: ['<t>hello</t>', '<r><t>a</t></r><r><t>b</t></r>', '<t>hello</t>'],
    rows: [
      [{ t: 's', v: 0 }, { t: 's', v: 1 }],
      [{ t: 's', v: 2 }, { t: 'n', v: 42 }],
    ],
  })
  const p = tmpFile('sst.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '5 sst not null')
  const byRef = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c.value]))
  assert(byRef['A1']?.v === 'hello', '5 A1 hello')
  assert(byRef['B1']?.v === 'ab', '5 B1 ab (rich text concatenated)')
  assert(byRef['A2']?.v === 'hello', '5 A2 hello dup')
  assert(byRef['B2']?.v === 42, '5 B2 42')
}

// 6. self-closing <c/> must not swallow next cell (reviewer bug #1)
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" s="1"/><c r="B1"><v>5</v></c></row></sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = tmpFile('selfclose.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '6 selfclose not null')
  const byRef = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c.value]))
  assert(byRef['A1'] === undefined, '6 A1 empty (self-closing style-only skipped)')
  assert(byRef['B1']?.t === 'n' && byRef['B1'].v === 5, '6 B1 is 5 (not swallowed)')
}

// helpers for formula fixtures: build raw sheet xml
async function buildRawXlsx(sheetDataInner) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetDataInner}</sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  return tmpFile('formula-' + Math.random().toString(36).slice(2) + '.xlsx', buf)
}

// 7. plain formula cell yields formula + cached value
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM(A1:A3)</f><v>6</v></c></row>`)
  const m = await parseSheet(p)
  assert(m !== null, '7 plain formula not null')
  const c = m.sheets[0].cells.find(x => x.ref === 'A1')
  assert(c?.formula === 'SUM(A1:A3)', '7 A1 formula SUM(A1:A3)')
  assert(c?.value.t === 'n' && c?.value.v === 6, '7 A1 cached value 6')
}

// 8. <f> positioned before <v> and after <v> both parse
{
  const p1 = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM(A1:A3)</f><v>6</v></c></row>`)
  const m1 = await parseSheet(p1)
  assert(m1.sheets[0].cells.find(c=>c.ref==='A1')?.formula === 'SUM(A1:A3)', '8 f before v')
  const p2 = await buildRawXlsx(`<row r="1"><c r="A1"><v>6</v><f>SUM(A1:A3)</f></c></row>`)
  const m2 = await parseSheet(p2)
  assert(m2.sheets[0].cells.find(c=>c.ref==='A1')?.formula === 'SUM(A1:A3)', '8 f after v')
}

// 9. entity-escaped formula text decoded
{
  // decoded should be SUM('My Sheet'!A1:B2)&"<x>"
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM('My Sheet'!A1:B2)&amp;&quot;&lt;x&gt;&quot;</f><v>0</v></c></row>`)
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x=>x.ref==='A1')
  assert(c?.formula === `SUM('My Sheet'!A1:B2)&"<x>"`, '9 entity decoded')
}

// 10. t="shared" empty-body yields no formula but keeps value
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><f t="shared" si="0" ref="A1:A3">SUM(A1:A3)</f><v>6</v></c><c r="A2"><f t="shared" si="0"/><v>6</v></c><c r="A3"><f t="shared" si="0"></f><v>6</v></c></row>`)
  const m = await parseSheet(p)
  const a1 = m.sheets[0].cells.find(c=>c.ref==='A1')
  const a2 = m.sheets[0].cells.find(c=>c.ref==='A2')
  const a3 = m.sheets[0].cells.find(c=>c.ref==='A3')
  assert(a1?.formula === 'SUM(A1:A3)', '10 shared master keeps formula')
  assert(a2?.formula === undefined, '10 shared empty self-closing no formula')
  assert(a2?.value.t === 'n' && a2?.value.v === 6, '10 shared empty keeps cached value')
  assert(a3?.formula === undefined, '10 shared empty paired no formula')
}

// 11. normal cell with no <f> unchanged (regression)
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><v>42</v></c></row>`)
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x=>x.ref==='A1')
  assert(c?.formula === undefined, '11 no-f no formula')
  assert(c?.value.t === 'n' && c?.value.v === 42, '11 no-f value 42')
}

// 12. t="str" cached formula string still parses + formula preserved
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1" t="str"><f>CONCAT(A1,B1)</f><v>hello</v></c></row>`)
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x=>x.ref==='A1')
  assert(c?.value.t === 's' && c?.value.v === 'hello', '12 t=str value hello')
  assert(c?.formula === 'CONCAT(A1,B1)', '12 t=str formula preserved')
}

// 13. formula-only (no <v>) must emit with placeholder s:""
{
  const p = await buildRawXlsx(`<row r="3"><c r="A3"><f>SUM(A1:A2)</f></c></row>`)
  const m = await parseSheet(p)
  assert(m !== null, '13 no-v formula not null')
  const c = m.sheets[0].cells.find(x => x.ref === 'A3')
  assert(c !== undefined, '13 no-v formula exists')
  assert(c?.formula === 'SUM(A1:A2)', '13 no-v formula SUM(A1:A2)')
  assert(c?.value.t === 's' && c?.value.v === '', '13 no-v placeholder s:""')
}

// 14. same no-v formula with <f> after <v> — cached value wins
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><v>3</v><f>SUM(A1:A2)</f></c></row>`)
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x => x.ref === 'A1')
  assert(c?.formula === 'SUM(A1:A2)', '14 f after v formula')
  assert(c?.value.t === 'n' && c?.value.v === 3, '14 f after v cached value 3 wins')
  // also verify f-before-v with no-v placeholder not regressed
  const p2 = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM(A1:A2)</f><v>3</v></c></row>`)
  const m2 = await parseSheet(p2)
  const c2 = m2.sheets[0].cells.find(x => x.ref === 'A1')
  assert(c2?.formula === 'SUM(A1:A2)' && c2?.value.t === 'n' && c2?.value.v === 3, '14 f before v cached value wins')
}

// 15. self-closing <c/> with no formula and no value still skipped
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"/><c r="B1"><v>5</v></c></row>`)
  const m = await parseSheet(p)
  assert(m !== null, '15 self-closing skip not null')
  const byRef = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c]))
  assert(byRef['A1'] === undefined, '15 A1 self-closing skipped')
  assert(byRef['B1']?.value.v === 5, '15 B1 still 5')
}

// 16. t="shared" empty-body formula with no <v> still skipped (documented ceiling)
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><f t="shared" si="0"/></c></row>`)
  const m = await parseSheet(p)
  assert(m !== null, '16 shared empty no-v not null')
  assert(m.sheets[0].cells.length === 0, '16 shared empty no-v skipped (no placeholder)')
  const p2 = await buildRawXlsx(`<row r="1"><c r="A1"><f t="shared" si="0"></f></c></row>`)
  const m2 = await parseSheet(p2)
  assert(m2.sheets[0].cells.length === 0, '16 shared empty paired no-v skipped')
}

// 17. colWidths / rowHeights roundtrip + clamps/caps
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="12.5" customWidth="1"/><col min="3" max="4" width="20" customWidth="1"/><col min="70" max="70" width="10" customWidth="1"/><col min="2" max="2" width="abc" customWidth="1"/></cols><sheetData><row r="1" ht="30" customHeight="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c></row><row r="3" ht="15" customHeight="1"><c r="A3" t="inlineStr"><is><t>b</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>c</t></is></c></row></sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = tmpFile('widths.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '17 widths not null')
  const cw = m.sheets[0].colWidths
  assert(cw && cw[0] === 12.5 && cw[2] === 20 && cw[3] === 20, `17 colWidths ${JSON.stringify(cw)} === {0:12.5,2:20,3:20}`)
  assert(cw[1] === undefined, '17 malformed width ignored')
  assert(cw[69] === undefined, '17 out-of-range col 70 dropped (cap 64)')
  const rh = m.sheets[0].rowHeights
  assert(rh && rh[0] === 30 && rh[2] === 15, `17 rowHeights ${JSON.stringify(rh)}`)
  assert(rh[1] === undefined, '17 row without ht not in map')
}

// 18. row ht clamp and col width clamp on read
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="999" customWidth="1"/><col min="2" max="2" width="0" customWidth="1"/></cols><sheetData><row r="1" ht="999" customHeight="1"><c r="A1"><v>1</v></c></row><row r="2" ht="0" customHeight="1"><c r="A2"><v>2</v></c></row></sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = tmpFile('clamp.xlsx', buf)
  const m = await parseSheet(p)
  const cw = m.sheets[0].colWidths
  assert(cw && cw[0] === 255, '18 width clamped to 255')
  assert(cw[1] === undefined, '18 width 0 ignored')
  const rh = m.sheets[0].rowHeights
  assert(rh && rh[0] === 409, '18 height clamped to 409')
  assert(rh[1] === undefined, '18 height 0 ignored')
}

console.log('parseSheet.selfcheck: all passed')
