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
        if (c.t === 'e') return c.v ? `<c r="${ref}" t="e"><v>${c.v}</v></c>` : `<c r="${ref}" t="e"/>`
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
        if (c.t === 'e') return c.v ? `<c r="${ref}" t="e"><v>${c.v}</v></c>` : `<c r="${ref}" t="e"/>`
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

// Builds an xlsx with a caller-supplied xl/styles.xml (or none at all when stylesXml === null).
async function buildStyledXlsx(sheetDataInner, stylesXml) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`)
  if (stylesXml !== null) zip.file('xl/styles.xml', stylesXml)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetDataInner}</sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  return tmpFile('styled-' + Math.random().toString(36).slice(2) + '.xlsx', buf)
}

const STYLES_NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
// A realistic minimal styles part: one built-in date fmt (14), one custom fmt (164), bold/red 24pt Arial font,
// solid yellow fill, a full 4-edge border, and a fully-applied xf at index 1.
const FULL_STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet ${STYLES_NS}>
<numFmts count="1"><numFmt numFmtId="164" formatCode="0.00%\"/></numFmts>
<fonts count="2"><font><sz val="11"/><color theme="1"/><name val="Calibri"/></font><font><b/><i/><u/><strike/><sz val="24"/><color rgb="FFC00000"/><name val="Arial"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FF000000"/></left><right style="medium"><color rgb="FFFF0000"/></right><top style="thick"><color rgb="FF00FF00"/></top><bottom style="dashed"><color rgb="FF0000FF"/></bottom></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="3">
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
<xf numFmtId="14" fontId="1" fillId="2" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1" textRotation="45" indent="2"/></xf>
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>
</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>`

// 7. plain formula cell yields formula + cached value
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM(A1:A3)</f><v>6</v></c></row>`)
  const m = await parseSheet(p)
  assert(m !== null, '7 plain formula not null')
  const c = m.sheets[0].cells.find(x => x.ref === 'A1')
  assert(c?.formula === '=SUM(A1:A3)', '7 A1 formula =SUM(A1:A3)')
  assert(c?.value.t === 'n' && c?.value.v === 6, '7 A1 cached value 6')
}

// 8. <f> positioned before <v> and after <v> both parse
{
  const p1 = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM(A1:A3)</f><v>6</v></c></row>`)
  const m1 = await parseSheet(p1)
  assert(m1.sheets[0].cells.find(c=>c.ref==='A1')?.formula === '=SUM(A1:A3)', '8 f before v')
  const p2 = await buildRawXlsx(`<row r="1"><c r="A1"><v>6</v><f>SUM(A1:A3)</f></c></row>`)
  const m2 = await parseSheet(p2)
  assert(m2.sheets[0].cells.find(c=>c.ref==='A1')?.formula === '=SUM(A1:A3)', '8 f after v')
}

// 9. entity-escaped formula text decoded
{
  // decoded should be SUM('My Sheet'!A1:B2)&"<x>"
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM('My Sheet'!A1:B2)&amp;&quot;&lt;x&gt;&quot;</f><v>0</v></c></row>`)
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x=>x.ref==='A1')
  assert(c?.formula === `=SUM('My Sheet'!A1:B2)&"<x>"`, '9 entity decoded')
}

// 10. t="shared" empty-body yields no formula but keeps value
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><f t="shared" si="0" ref="A1:A3">SUM(A1:A3)</f><v>6</v></c><c r="A2"><f t="shared" si="0"/><v>6</v></c><c r="A3"><f t="shared" si="0"></f><v>6</v></c></row>`)
  const m = await parseSheet(p)
  const a1 = m.sheets[0].cells.find(c=>c.ref==='A1')
  const a2 = m.sheets[0].cells.find(c=>c.ref==='A2')
  const a3 = m.sheets[0].cells.find(c=>c.ref==='A3')
  assert(a1?.formula === '=SUM(A1:A3)', '10 shared master keeps formula')
  assert(a1?.formulaType === 'shared' && a1?.formulaRef === 'A1:A3', '10 shared master metadata')
  assert(a2?.formulaType === 'shared' && a2?.formulaRef === 'A1:A3', '10 shared follower metadata from master ref')
  assert(a2?.formula === undefined, '10 shared empty self-closing no formula')
  assert(a2?.value.t === 'n' && a2?.value.v === 6, '10 shared empty keeps cached value')
  assert(a3?.formula === undefined, '10 shared empty paired no formula')
}

// 10b. array formula range metadata survives parsing
{
  const p = await buildRawXlsx(`<row r="2"><c r="A2"><f t="array" ref="A2:A3">A1:A3*2</f><v>2</v></c></row>`)
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x => x.ref === 'A2')
  assert(c?.formula === '=A1:A3*2' && c.formulaType === 'array' && c.formulaRef === 'A2:A3', '10b array formula metadata')
}

// 10c. sheetProtection only marks explicit sheet="1".
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><v>1</v></c></row>`)
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(readFileSync(p))
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string')
  zip.file('xl/worksheets/sheet1.xml', xml.replace('<sheetData>', '<sheetProtection selectLockedCells="0" selectUnlockedCells="0" sheet="1"/><sheetData>'))
  const protectedPath = tmpFile('protected.xlsx', Buffer.from(await zip.generateAsync({ type: 'nodebuffer' })))
  const parsed = await parseSheet(protectedPath)
  assert(parsed.sheets[0].protected === true, '10c sheetProtection parsed')
  const unprotected = await parseSheet(p)
  assert(unprotected.sheets[0].protected === undefined, '10c absent protection remains undefined')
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
  assert(c?.formula === '=CONCAT(A1,B1)', '12 t=str formula preserved')
}

// 13. formula-only (no <v>) must emit with placeholder s:""
{
  const p = await buildRawXlsx(`<row r="3"><c r="A3"><f>SUM(A1:A2)</f></c></row>`)
  const m = await parseSheet(p)
  assert(m !== null, '13 no-v formula not null')
  const c = m.sheets[0].cells.find(x => x.ref === 'A3')
  assert(c !== undefined, '13 no-v formula exists')
  assert(c?.formula === '=SUM(A1:A2)', '13 no-v formula =SUM(A1:A2)')
  assert(c?.value.t === 's' && c?.value.v === '', '13 no-v placeholder s:""')
}

// 14. same no-v formula with <f> after <v> — cached value wins
{
  const p = await buildRawXlsx(`<row r="1"><c r="A1"><v>3</v><f>SUM(A1:A2)</f></c></row>`)
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x => x.ref === 'A1')
  assert(c?.formula === '=SUM(A1:A2)', '14 f after v formula')
  assert(c?.value.t === 'n' && c?.value.v === 3, '14 f after v cached value 3 wins')
  // also verify f-before-v with no-v placeholder not regressed
  const p2 = await buildRawXlsx(`<row r="1"><c r="A1"><f>SUM(A1:A2)</f><v>3</v></c></row>`)
  const m2 = await parseSheet(p2)
  const c2 = m2.sheets[0].cells.find(x => x.ref === 'A1')
  assert(c2?.formula === '=SUM(A1:A2)' && c2?.value.t === 'n' && c2?.value.v === 3, '14 f before v cached value wins')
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
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="12.5" customWidth="1"/><col min="3" max="4" width="20" customWidth="1"/><col min="70" max="70" width="10" customWidth="1"/><col min="256" max="256" width="9" customWidth="1"/><col min="257" max="257" width="8" customWidth="1"/><col min="301" max="301" width="7" customWidth="1"/><col min="2" max="2" width="abc" customWidth="1"/></cols><sheetData><row r="1" ht="30" customHeight="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="BS1" t="inlineStr"><is><t>c70</t></is></c><c r="IV1" t="inlineStr"><is><t>c255</t></is></c><c r="IW1" t="inlineStr"><is><t>c256</t></is></c><c r="IX1" t="inlineStr"><is><t>c257</t></is></c></row><row r="3" ht="15" customHeight="1"><c r="A3" t="inlineStr"><is><t>b</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>c</t></is></c></row><row r="10000" ht="20" customHeight="1"><c r="A10000" t="inlineStr"><is><t>r9999</t></is></c></row><row r="10001" ht="25" customHeight="1"><c r="A10001" t="inlineStr"><is><t>r10000</t></is></c></row></sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = tmpFile('widths.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '17 widths not null')
  const cw = m.sheets[0].colWidths
  assert(cw && cw[0] === 12.5 && cw[2] === 20 && cw[3] === 20, `17 colWidths ${JSON.stringify(cw)} === {0:12.5,2:20,3:20}`)
  assert(cw[1] === undefined, '17 malformed width ignored')
  // SHEET_MAX_COLS=256: idx 69 (col 70) and idx 255 (=IV, last allowed) kept; idx 256/300 dropped.
  // Exact collection: {0:12.5, 2:20, 3:20, 69:10, 255:9} and nothing else.
  assert(cw[69] === 10, `17 col index 69 (= column 70) inside SHEET_MAX_COLS=256 kept with width 10, got ${JSON.stringify(cw[69])}`)
  assert(cw[255] === 9, `17 col index 255 (=IV, last allowed under SHEET_MAX_COLS=256) kept with width 9, got ${JSON.stringify(cw[255])}`)
  assert(cw[256] === undefined, '17 col index 256 (=IW) beyond SHEET_MAX_COLS=256 dropped')
  assert(cw[300] === undefined, '17 col index 300 beyond SHEET_MAX_COLS=256 dropped')
  assert(Object.keys(cw).length === 5, `17 exactly 5 in-cap widths kept, got ${JSON.stringify(cw)}`)
  const rh = m.sheets[0].rowHeights
  assert(rh && rh[0] === 30 && rh[2] === 15, `17 rowHeights ${JSON.stringify(rh)}`)
  assert(rh[1] === undefined, '17 row without ht not in map')
  // SHEET_MAX_ROWS=10000: idx 9999 (r=10000) kept; idx 10000 (r=10001) dropped. Exact: {0:30, 2:15, 9999:20}.
  assert(rh[9999] === 20, `17 row index 9999 (last allowed under SHEET_MAX_ROWS=10000) kept with height 20, got ${JSON.stringify(rh[9999])}`)
  assert(rh[10000] === undefined, '17 row index 10000 beyond SHEET_MAX_ROWS=10000 dropped (ht ignored)')
  assert(Object.keys(rh).length === 3, `17 exactly 3 in-cap heights kept, got ${JSON.stringify(rh)}`)
  // cell axis: col idx 70/255 and row idx 9999 kept with their values; col idx 256/257 and row idx 10000 dropped.
  const byRef = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c.value.v]))
  assert(byRef['BS1'] === 'c70', `17 cell at col index 70 (BS) inside SHEET_MAX_COLS=256 kept, got ${JSON.stringify(byRef['BS1'])}`)
  assert(byRef['IV1'] === 'c255', `17 cell at col index 255 (IV, last allowed) kept, got ${JSON.stringify(byRef['IV1'])}`)
  assert(byRef['IW1'] === undefined, '17 cell at col index 256 (IW) beyond SHEET_MAX_COLS=256 dropped')
  assert(byRef['IX1'] === undefined, '17 cell at col index 257 (IX) beyond SHEET_MAX_COLS=256 dropped')
  assert(byRef['A10000'] === 'r9999', `17 cell at row index 9999 (r=10000, last allowed) kept, got ${JSON.stringify(byRef['A10000'])}`)
  assert(byRef['A10001'] === undefined, '17 cell at row index 10000 (r=10001) beyond SHEET_MAX_ROWS=10000 dropped')
  assert(m.sheets[0].maxCol === 255 && m.sheets[0].maxRow === 9999, `17 maxCol/maxRow capped at 255/9999, got ${m.sheets[0].maxCol}/${m.sheets[0].maxRow}`)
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

// 19. styled fixture: font / fill / border / number format all resolve through cellXfs
{
  const p = await buildStyledXlsx(
    `<row r="1"><c r="A1" s="1"><v>45000</v></c><c r="B1" s="2"><v>0.5</v></c><c r="C1"><v>7</v></c></row>`,
    FULL_STYLES,
  )
  const m = await parseSheet(p)
  assert(m !== null, '19 styled not null')
  const byRef = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c]))
  const st = byRef['A1']?.style
  assert(st !== undefined, '19 A1 has style')
  // resolved font
  assert(st.font?.bold === true, '19 bold')
  assert(st.font?.italic === true, '19 italic')
  assert(st.font?.underline === true, '19 underline')
  assert(st.font?.strike === true, '19 strike')
  assert(st.font?.size === 24, '19 size 24')
  assert(st.font?.name === 'Arial', '19 font name Arial')
  assert(st.font?.color === '#C00000', `19 font color ${st.font?.color} === #C00000`)
  // resolved fill (solid fgColor; bgColor indexed=64 unresolvable -> absent)
  assert(st.fill?.pattern === 'solid', '19 fill pattern solid')
  assert(st.fill?.fgColor === '#FFFF00', `19 fill fgColor ${st.fill?.fgColor} === #FFFF00`)
  assert(st.fill?.bgColor === undefined, '19 indexed bgColor unresolved')
  // resolved border (all four edges)
  assert(st.border?.left?.style === 'thin' && st.border?.left?.color === '#000000', '19 border left thin #000000')
  assert(st.border?.right?.style === 'medium' && st.border?.right?.color === '#FF0000', '19 border right medium #FF0000')
  assert(st.border?.top?.style === 'thick' && st.border?.top?.color === '#00FF00', '19 border top thick #00FF00')
  assert(st.border?.bottom?.style === 'dashed' && st.border?.bottom?.color === '#0000FF', '19 border bottom dashed #0000FF')
  // built-in number format 14 (date) resolved without a <numFmt> entry in the file
  assert(st.numFmt === 'mm-dd-yy', `19 builtin numFmt 14 -> ${st.numFmt}`)
  // alignment
  assert(st.alignment?.horizontal === 'center', '19 alignment horizontal center')
  assert(st.alignment?.vertical === 'center', '19 alignment vertical center')
  assert(st.alignment?.wrapText === true, '19 alignment wrapText')
  assert(st.alignment?.textRotation === 45, '19 alignment textRotation 45')
  // custom numFmt (164) from <numFmts>
  assert(byRef['B1']?.style?.numFmt === '0.00%', `19 custom numFmt 164 -> ${byRef['B1']?.style?.numFmt}`)
}

// 20. index round-trip: raw index tuple preserved verbatim for the write slice
{
  const p = await buildStyledXlsx(`<row r="1"><c r="A1" s="1"><v>1</v></c></row>`, FULL_STYLES)
  const m = await parseSheet(p)
  const st = m.sheets[0].cells[0].style
  assert(st.xf === 1, `20 xf index ${st.xf} === 1`)
  assert(st.numFmtId === 14, '20 numFmtId 14 preserved')
  assert(st.fontId === 1, '20 fontId 1 preserved')
  assert(st.fillId === 2, '20 fillId 2 preserved')
  assert(st.borderId === 1, '20 borderId 1 preserved')
  // workbook-level styles retained, and the raw cellXfs/fonts/fills/borders arrays are addressable by that tuple
  const S = m.styles
  assert(S !== undefined, '20 model.styles present')
  assert(S.cellXfs.length === 3 && S.fonts.length === 2 && S.fills.length === 3 && S.borders.length === 2, '20 styles arrays sized')
  assert(S.fonts[st.fontId].name === 'Arial', '20 S.fonts[fontId] round-trips to same font')
  assert(S.fills[st.fillId].fgColor === '#FFFF00', '20 S.fills[fillId] round-trips to same fill')
  assert(S.borders[st.borderId].top.style === 'thick', '20 S.borders[borderId] round-trips to same border')
  assert(S.cellXfs[st.xf].applyFont === true && S.cellXfs[st.xf].applyBorder === true, '20 S.cellXfs[xf] keeps applyX flags')
  // reserved fills 0/1 kept even though the file also defines them
  assert(S.fills[0].pattern === 'none' && S.fills[1].pattern === 'gray125', '20 reserved fills 0/1 present')
}

// 21. degradation: no xl/styles.xml part at all
{
  const p = await buildStyledXlsx(`<row r="1"><c r="A1" s="1"><v>1</v></c></row>`, null)
  const m = await parseSheet(p)
  assert(m !== null, '21 no styles part: model still parses')
  assert(m.styles === undefined, '21 no styles part: model.styles absent')
  assert(m.sheets[0].cells[0].style === undefined, '21 no styles part: cell unstyled')
  assert(m.sheets[0].cells[0].value.v === 1, '21 no styles part: value intact')
}

// 22. degradation: empty styles part (<styleSheet/> with no children)
{
  const p = await buildStyledXlsx(`<row r="1"><c r="A1" s="1"><v>2</v></c></row>`, `<styleSheet ${STYLES_NS}/>`)
  const m = await parseSheet(p)
  assert(m !== null, '22 empty styles: model still parses')
  assert(m.styles === undefined, '22 empty styles: model.styles absent')
  assert(m.sheets[0].cells[0].style === undefined, '22 empty styles: cell unstyled')
  assert(m.sheets[0].cells[0].value.v === 2, '22 empty styles: value intact')
}

// 23. degradation: cell with no `s` attribute keeps no style (even when the workbook is styled)
{
  const p = await buildStyledXlsx(`<row r="1"><c r="A1"><v>3</v></c><c r="B1" s="0"><v>4</v></c></row>`, FULL_STYLES)
  const m = await parseSheet(p)
  const byRef = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c]))
  assert(byRef['A1'].style === undefined, '23 no s attr: style undefined')
  assert(byRef['A1'].value.v === 3, '23 no s attr: value intact')
  assert(byRef['B1'].style === undefined, '23 s=0 (xf with nothing applied): style undefined')
  assert(m.styles !== undefined, '23 no s attr: workbook styles still captured')
}

// 24. degradation: out-of-range / malformed `s`
{
  const p = await buildStyledXlsx(
    `<row r="1"><c r="A1" s="99"><v>5</v></c><c r="B1" s="-1"><v>6</v></c><c r="C1" s="abc"><v>7</v></c></row>`,
    FULL_STYLES,
  )
  const m = await parseSheet(p)
  assert(m !== null, '24 bad s: model still parses')
  const byRef = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c]))
  assert(byRef['A1'] !== undefined && byRef['A1'].style === undefined, '24 s=99 out of range: unstyled')
  assert(byRef['A1'].value.v === 5, '24 s=99: value intact')
  assert(byRef['B1'] !== undefined && byRef['B1'].style === undefined, '24 s=-1 negative: unstyled')
  assert(byRef['C1'] !== undefined && byRef['C1'].style === undefined, '24 s=abc non-numeric: unstyled')
}

// 25. built-in number formats resolve with no <numFmt> entry; styles survive alongside formulas
{
  const p = await buildStyledXlsx(
    `<row r="1"><c r="A1" s="1"><f>SUM(B1:B2)</f><v>9</v></c></row>`,
    `<?xml version="1.0"?><styleSheet ${STYLES_NS}><fonts count="1"><font><sz val="11"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/><xf numFmtId="9" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`,
  )
  const m = await parseSheet(p)
  const c = m.sheets[0].cells.find(x => x.ref === 'A1')
  assert(c.style?.numFmt === '0.00', `25 builtin 2 -> ${c.style?.numFmt}`)
  assert(c.formula === '=SUM(B1:B2)', '25 formula preserved alongside style')
  assert(c.value.v === 9, '25 value preserved alongside style')
  // numFmtId 0 (General) with applyNumberFormat absent -> no numFmt piece, so no style at all
  const p2 = await buildStyledXlsx(`<row r="1"><c r="A1" s="0"><v>1</v></c></row>`, `<?xml version="1.0"?><styleSheet ${STYLES_NS}><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>`)
  const m2 = await parseSheet(p2)
  assert(m2.sheets[0].cells[0].style === undefined, '25 General-only xf: no style emitted')
}

// 26. applyX=0 suppresses the piece even though an index is present
{
  const p = await buildStyledXlsx(
    `<row r="1"><c r="A1" s="1"><v>1</v></c></row>`,
    `<?xml version="1.0"?><styleSheet ${STYLES_NS}><fonts count="2"><font><sz val="11"/></font><font><b/><sz val="30"/></font></fonts><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" applyFont="0"/></cellXfs></styleSheet>`,
  )
  const m = await parseSheet(p)
  assert(m.sheets[0].cells[0].style === undefined, '26 applyFont=0: font not applied (no pieces -> no style)')
}

// 27. theme colors degrade instead of guessing; vertical middle kept distinct from center
{
  const p = await buildStyledXlsx(
    `<row r="1"><c r="A1" s="1"><v>1</v></c></row>`,
    `<?xml version="1.0"?><styleSheet ${STYLES_NS}><fonts count="2"><font><sz val="11"/></font><font><color theme="3" tint="-0.25"/><b/></font></fonts><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" applyFont="1" applyAlignment="1"><alignment vertical="middle"/></xf></cellXfs></styleSheet>`,
  )
  const m = await parseSheet(p)
  const st = m.sheets[0].cells[0].style
  assert(st.font?.color === undefined, '27 theme color unresolved (ceiling)')
  assert(st.font?.bold === true, '27 theme-coloured font still bold')
  assert(st.alignment?.vertical === 'middle', '27 vertical middle preserved')
}

// 28. merged cells A1:D1 parsed
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Title</t></is></c><c r="A2" t="inlineStr"><is><t>a</t></is></c><c r="B2" t="inlineStr"><is><t>b</t></is></c><c r="C2" t="inlineStr"><is><t>c</t></is></c><c r="D2" t="inlineStr"><is><t>d</t></is></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = tmpFile('merge.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '28 merge not null')
  assert(Array.isArray(m.sheets[0].merges) && m.sheets[0].merges.length === 1, '28 merges length 1')
  const mg = m.sheets[0].merges[0]
  assert(mg.r1 === 0 && mg.c1 === 0 && mg.r2 === 0 && mg.c2 === 3, `28 merge rect 0,0,0,3 got ${JSON.stringify(mg)}`)
  const a1 = m.sheets[0].cells.find(c => c.ref === 'A1')
  assert(a1?.value.v === 'Title', '28 A1 Title value on anchor')
  // render check: anchor spans
  const { renderSheetTab } = await jiti.import('./renderSheet.ts')
  const html = renderSheetTab(m.sheets[0])
  assert(html.includes('colspan="4"'), '28 html has colspan 4')
  assert(html.includes('Title'), '28 html contains Title')
  // covered cells not independently rendered as empty td with same row
  const tdCount = (html.match(/<td/g) || []).length
  // with A1:D1 merged, row 1 header absorbs 4 cols, so body row has 4 tds but header has 1 th
  // just assert colspan present and not 4 separate th for title row
  assert(!html.includes('<th>Title</th><th></th>'), '28 no scattered empties')
}

// 29. no-merge backward compat
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c><c r="B1" t="inlineStr"><is><t>y</t></is></c></row></sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = tmpFile('nomerge.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '29 nomerge not null')
  assert(!m.sheets[0].merges || m.sheets[0].merges.length === 0, '29 no merges')
  const { renderSheetTab } = await jiti.import('./renderSheet.ts')
  assert(!renderSheetTab(m.sheets[0]).includes('colspan'), '29 no colspan when no merges')
  // renderer backward compat: old model without merges field must not crash
  const oldTab = { name: 'S', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'hi' } }], maxRow: 0, maxCol: 0 }
  const html2 = renderSheetTab(oldTab)
  assert(html2.includes('hi'), '29 old model without merges renders')
}

// 30. malformed/overlapping/out-of-range merges must not throw — skipped/clamped
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><mergeCells count="4"><mergeCell ref="BAD"/><mergeCell ref="A1:A1"/><mergeCell ref="A1:B1"/><mergeCell ref="A1:B1"/></mergeCells></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const p = tmpFile('malmerge.xlsx', buf)
  const m = await parseSheet(p)
  assert(m !== null, '30 malformed not throw')
  assert(m.sheets[0].merges?.length === 1, `30 one valid merge kept got ${JSON.stringify(m.sheets[0].merges)}`)
  assert(m.sheets[0].merges[0].r1 === 0 && m.sheets[0].merges[0].c2 === 1, '30 A1:B1 kept')
  // overlapping case: second overlapping should be skipped
  const zip2 = new JSZip()
  zip2.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip2.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip2.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip2.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip2.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip2.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><mergeCells count="2"><mergeCell ref="A1:B2"/><mergeCell ref="B1:C2"/></mergeCells></worksheet>`)
  const buf2 = await zip2.generateAsync({ type: 'nodebuffer' })
  const p2 = tmpFile('overlap.xlsx', buf2)
  const m2 = await parseSheet(p2)
  assert(m2.sheets[0].merges?.length === 1, `30 overlap second skipped got ${JSON.stringify(m2.sheets[0].merges)}`)
  // renderer with malformed merges must not throw
  const { renderSheetTab: rt2 } = await jiti.import('./renderSheet.ts')
  const htmlBad = rt2({ name: 'S', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'x' } }], maxRow: 1, maxCol: 1, merges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }, { r1: -1, c1: 0, r2: 0, c2: 1 }] })
  assert(htmlBad.includes('<table'), '30 renderer malformed merges not throw')
}

// 31. frozen panes: state="frozen" carries frozenCols/frozenRows as 0-based counts
async function buildPaneXlsx(paneXml) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" r:id="rId1" sheetId="1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews>${paneXml}</sheetViews><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  return tmpFile('pane-' + Math.random().toString(36).slice(2) + '.xlsx', buf)
}

{
  // 31a. frozen pane ySplit=2 xSplit=1 -> frozenRows=2 frozenCols=1
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane ySplit="2" xSplit="1" topLeftCell="B3" activePane="bottomRight" state="frozen"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m !== null, '31a frozen not null')
  assert(m.sheets[0].frozenRows === 2 && m.sheets[0].frozenCols === 1, `31a frozenRows=2 frozenCols=1 got ${JSON.stringify({ frozenRows: m.sheets[0].frozenRows, frozenCols: m.sheets[0].frozenCols })}`)
}
{
  // 31b. frozenSplit carries the same meaning
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane ySplit="3" xSplit="2" topLeftCell="C4" state="frozenSplit"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m.sheets[0].frozenRows === 3 && m.sheets[0].frozenCols === 2, `31b frozenSplit frozenRows=3 frozenCols=2 got ${JSON.stringify({ frozenRows: m.sheets[0].frozenRows, frozenCols: m.sheets[0].frozenCols })}`)
}
{
  // 31c. freeze top row only (xSplit=0) still keeps frozenCols=0 present
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane ySplit="1" xSplit="0" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m.sheets[0].frozenRows === 1 && m.sheets[0].frozenCols === 0, `31c freeze top row frozenRows=1 frozenCols=0 got ${JSON.stringify({ frozenRows: m.sheets[0].frozenRows, frozenCols: m.sheets[0].frozenCols })}`)
}
{
  // 31d. no pane -> both undefined
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><selection pane="topLeft" activeCell="A1" sqref="A1"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m !== null, '31d no pane not null')
  assert(m.sheets[0].frozenRows === undefined && m.sheets[0].frozenCols === undefined, '31d no pane -> frozenCols/frozenRows undefined')
}
{
  // 31e. state="split" -> undefined
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane ySplit="2000" xSplit="3000" topLeftCell="B2" activePane="bottomRight" state="split"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m.sheets[0].frozenRows === undefined && m.sheets[0].frozenCols === undefined, '31e state=split -> undefined')
}
{
  // 31f. malformed ySplit="abc" -> undefined and no throw
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane ySplit="abc" xSplit="1" topLeftCell="B3" state="frozen"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m !== null, '31f malformed ySplit not null (no throw)')
  assert(m.sheets[0].frozenRows === undefined && m.sheets[0].frozenCols === undefined, '31f malformed ySplit -> both undefined')
}
{
  // 31g. F6: rows-only freeze — openpyxl freeze_panes='A2' writes <pane ySplit="1" ... state="frozen"/> with
  // NO xSplit attr. Missing attr must read as 0 for that axis, not undefined.
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m !== null, '31g ySplit-only not null')
  assert(m.sheets[0].frozenRows === 1 && m.sheets[0].frozenCols === 0, `31g ySplit-only -> frozenRows=1 frozenCols=0 got ${JSON.stringify({ frozenRows: m.sheets[0].frozenRows, frozenCols: m.sheets[0].frozenCols })}`)
}
{
  // 31h. F6: cols-only freeze — no ySplit attr -> frozenCols 1, frozenRows 0
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane xSplit="1" topLeftCell="B1" activePane="topRight" state="frozen"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m.sheets[0].frozenCols === 1 && m.sheets[0].frozenRows === 0, `31h xSplit-only -> frozenCols=1 frozenRows=0 got ${JSON.stringify({ frozenRows: m.sheets[0].frozenRows, frozenCols: m.sheets[0].frozenCols })}`)
}
{
  // 31i. NEGATIVE leg (both-0 rule kept): explicit xSplit="0" ySplit="0" is not a freeze -> no fields
  const p = await buildPaneXlsx(`<sheetView workbookViewId="0"><pane xSplit="0" ySplit="0" topLeftCell="A1" state="frozen"/></sheetView>`)
  const m = await parseSheet(p)
  assert(m.sheets[0].frozenRows === undefined && m.sheets[0].frozenCols === undefined, `31i both-0 -> frozenCols/frozenRows undefined got ${JSON.stringify({ frozenRows: m.sheets[0].frozenRows, frozenCols: m.sheets[0].frozenCols })}`)
}

{
  // 32. error cells keep Excel's error text instead of collapsing to a bare t=e
  const buf = await buildXlsx({ rows: [[{ t: 'e', v: '#DIV/0!' }, { t: 'e' }, { t: 'inlineStr', v: 'ok' }]] })
  const p = tmpFile('err-cells.xlsx', buf)
  const m = await parseSheet(p)
  const byRef = Object.fromEntries((m?.sheets[0].cells ?? []).map((c) => [c.ref, c.value]))
  assert(byRef.A1?.t === 'e' && byRef.A1?.v === '#DIV/0!', '32 error cell keeps its text (#DIV/0!)')
  assert(byRef.B1?.t === 'e' && byRef.B1?.v === undefined, '32 error cell without <v> stays bare (no invented value)')
  assert(byRef.C1?.t === 's' && byRef.C1?.v === 'ok', '32 sibling cell unaffected')
}

{
  // 33. numeric char ref decoding + round-trip: astral emoji (&#128421;&#65039;) survives
  // parseSheet -> sheetToXlsx -> parseSheet. This is the regression guard for the old
  // String.fromCharCode(parseInt(...)) bug which truncated U+1F5A5 to U+F5A5 (private-use).
  const { sheetToXlsx } = await jiti.import('./xlsxOoxml.ts')
  const p = await buildRawXlsx(`<row r="1"><c r="A1" t="inlineStr"><is><t>&#128421;&#65039;</t></is></c></row>`)
  const m1 = await parseSheet(p)
  const a1 = m1.sheets[0].cells.find(c => c.ref === 'A1')
  assert(a1 !== undefined && a1.value.t === 's', '33 A1 inlineStr parsed')
  assert(a1.value.v === '🖥️', `33 A1 astral emoji decoded (got ${JSON.stringify(a1.value.v)}, codepoints ${Array.from(a1.value.v).map(c => 'U+' + c.codePointAt(0).toString(16).toUpperCase()).join(' ')})`)
  const buf2 = await sheetToXlsx(m1)
  const p2 = tmpFile('rt-emoji.xlsx', buf2)
  const m2 = await parseSheet(p2)
  const a2 = m2.sheets[0].cells.find(c => c.ref === 'A1')
  assert(a2 !== undefined && a2.value.v === '🖥️', `33 round-trip preserves astral emoji (got ${JSON.stringify(a2?.value.v)}, codepoints ${Array.from(a2?.value.v ?? '').map(c => 'U+' + c.codePointAt(0).toString(16).toUpperCase()).join(' ')})`)
}

{
  // 34. multi-sheet workbook: every worksheet is parsed, in workbook order, with its own cells/dims.
  // Guards the "keep all sheets" import path at the parseSheet layer (a first-sheet-only regression
  // shows up here as sheets.length === 1).
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet3.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="一" sheetId="1" r:id="rId1"/><sheet name="二" sheetId="2" r:id="rId2"/><sheet name="三" sheetId="3" r:id="rId3"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>s1</t></is></c></row></sheetData></worksheet>`)
  zip.file('xl/worksheets/sheet2.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="C2"><v>42</v></c></row></sheetData></worksheet>`)
  zip.file('xl/worksheets/sheet3.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>`)
  const p = tmpFile('multi3.xlsx', await zip.generateAsync({ type: 'nodebuffer' }))
  const m = await parseSheet(p)
  assert(m !== null, '34 multi-sheet not null')
  assert(m.sheets.length === 3, `34 three sheets parsed (got ${m.sheets.length})`)
  assert(m.sheets.map(s => s.name).join(',') === '一,二,三', `34 names+order (got ${m.sheets.map(s => s.name).join(',')})`)
  const s1 = Object.fromEntries(m.sheets[0].cells.map(c => [c.ref, c.value]))
  assert(s1.A1?.v === 's1', '34 sheet1 cell')
  const s2 = Object.fromEntries(m.sheets[1].cells.map(c => [c.ref, c.value]))
  assert(s2.C2?.t === 'n' && s2.C2?.v === 42, '34 sheet2 cell (not first sheet)')
  assert(m.sheets[1].maxRow === 1 && m.sheets[1].maxCol === 2, `34 sheet2 dims 1/2 (got ${m.sheets[1].maxRow}/${m.sheets[1].maxCol})`)
  assert(m.sheets[2].cells.length === 0 && m.sheets[2].name === '三', '34 empty sheet3 still present')
}

{
  // 35. F7 hidden worksheets: workbook.xml <sheet state="hidden|veryHidden"> -> SheetTab.hidden; export writes
  // state="hidden" back and a re-import keeps it. An absent state stays visible (not hidden:false).
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="vis" sheetId="1" r:id="rId1"/><sheet name="hid" sheetId="2" state="hidden" r:id="rId2"/><sheet name="vhid" sheetId="3" state="veryHidden" r:id="rId3"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet3.xml"/></Relationships>`)
  for (let i = 1; i <= 3; i++) zip.file(`xl/worksheets/sheet${i}.xml`, `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>${i}</v></c></row></sheetData></worksheet>`)
  const p = tmpFile('hidden-sheets.xlsx', await zip.generateAsync({ type: 'nodebuffer' }))
  const m = await parseSheet(p)
  assert(m !== null && m.sheets.length === 3, '35a hidden workbook parses 3 sheets')
  assert(m.sheets[1].hidden === true && m.sheets[2].hidden === true, `35a hidden/veryHidden -> hidden=true got ${JSON.stringify(m.sheets.map(s => s.hidden))}`)
  assert(!m.sheets[0].hidden, '35a visible sheet stays visible (hidden unset)')
  assert(m.sheets[1].hiddenState === 'hidden' && m.sheets[2].hiddenState === 'veryHidden', `35a hiddenState keeps the exact level got ${JSON.stringify(m.sheets.map(s => s.hiddenState))}`)
  assert(!('hiddenState' in m.sheets[0]), '35a visible sheet has no hiddenState field')

  const { sheetToXlsx } = await jiti.import('./xlsxOoxml.ts')
  const buf = await sheetToXlsx(m)
  const z2 = await JSZip.loadAsync(buf)
  const wb2 = await z2.file('xl/workbook.xml').async('string')
  assert((wb2.match(/state="hidden"/g) || []).length === 1, `35b export writes state="hidden" exactly once got ${(wb2.match(/state="hidden"/g) || []).length}`)
  assert((wb2.match(/state="veryHidden"/g) || []).length === 1, `35b export writes state="veryHidden" from hiddenState got ${(wb2.match(/state="veryHidden"/g) || []).length}`)
  const m2 = await parseSheet(tmpFile('hidden-rt.xlsx', buf))
  assert(m2.sheets[1].hidden === true && m2.sheets[2].hidden === true && !m2.sheets[0].hidden, `35b round-trip keeps hidden flags got ${JSON.stringify(m2.sheets.map(s => s.hidden))}`)
  assert(m2.sheets[1].hiddenState === 'hidden' && m2.sheets[2].hiddenState === 'veryHidden', `35b round-trip keeps the visibility level got ${JSON.stringify(m2.sheets.map(s => s.hiddenState))}`)

  // 35c. NEGATIVE (mutation): strip both state attributes from the exported workbook.xml (as if the writer
  // leg were absent) -> re-import must show the sheets visible again — that is what 35b's gate catches.
  z2.file('xl/workbook.xml', wb2.replace(/ state="(?:hidden|veryHidden)"/g, ''))
  const mMut = await parseSheet(tmpFile('hidden-mut.xlsx', Buffer.from(await z2.generateAsync({ type: 'nodebuffer' }))))
  assert(mMut.sheets[1].hidden !== true && mMut.sheets[2].hidden !== true, '35c mutation (strip state) unhides on re-import -> proves 35b gate is live')
}

console.log('parseSheet.selfcheck: all passed')
