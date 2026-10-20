/**
 * Run: cd apps/desktop && node src/main/artifact/xlsxOoxml.selfcheck.mjs
 * Requires: jszip available via node_modules (worktree junctions to /c/Users/example/fatiao/node_modules)
 */
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)

const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { sheetToXlsx } = await jiti.import('./xlsxOoxml.ts')
const { parseSheet } = await jiti.import('./parseSheet.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL', label); process.exit(1) }
  console.log('PASS', label)
}

function tmpXlsx(buf, name='t.xlsx'){
  const dir = mkdtempSync(join(tmpdir(),'fatiao-xlsx-'))
  const p = join(dir, name)
  writeFileSync(p, buf)
  return p
}

function mkCell(ref,row,col,value){ return {ref,row,col,value} }

function Rels(els, typeRe){ return els.filter(r=>typeRe.test(r)) }

// XML well-formedness: use @xmldom/xmldom when resolvable, else a tag-balance heuristic
async function parsesXml(str, rootName){
  try {
    const { DOMParser } = await import('@xmldom/xmldom')
    const doc = new DOMParser().parseFromString(str, 'application/xml')
    return !!doc && !!doc.documentElement && doc.documentElement.nodeName===rootName
  } catch {
    // fallback: single root element, balanced tags
    const open=(str.match(/<[^/!?][^>]*[^/]>/g)||[]).length
    const close=(str.match(/<\/[^>]+>/g)||[]).length
    const self=(str.match(/<[^>]*\/>/g)||[]).length
    return str.trim().startsWith('<') && str.includes('<'+rootName) && (open-close-self)===0
  }
}

// 1. Buffer is openable zip with required entries
{
  const model={version:1,sheets:[{name:'A',cells:[mkCell('A1',0,0,{t:'s',v:'hi'})],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  assert(Buffer.isBuffer(buf), '1 buffer')
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const need=['[Content_Types].xml','_rels/.rels','xl/workbook.xml','xl/_rels/workbook.xml.rels','xl/worksheets/sheet1.xml','xl/styles.xml']
  for(const e of need) assert(zip.file(e)!=null, '1 has '+e)
  // content types include sheet1
  const ct=await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('sheet1.xml'), '1 ct has sheet1')
}

// 2. Roundtrip: string+number via parseSheet
{
  const model={
    version:1,
    sheets:[{name:'MySheet',cells:[
      mkCell('A1',0,0,{t:'s',v:'hello'}),
      mkCell('B1',0,1,{t:'n',v:42}),
      mkCell('A2',1,0,{t:'s',v:'world'}),
      mkCell('B2',1,1,{t:'n',v:3.14}),
    ],maxRow:1,maxCol:1}]
  }
  const buf=await sheetToXlsx(model)
  const p=tmpXlsx(buf,'rt1.xlsx')
  const m=await parseSheet(p)
  assert(m!==null, '2 parse not null')
  assert(m.sheets.length>=1, '2 sheets >=1')
  const s=m.sheets[0]
  const byRef=Object.fromEntries(s.cells.map(c=>[c.ref,c.value]))
  assert(byRef['A1']?.t==='s' && byRef['A1'].v==='hello', '2 A1 hello')
  assert(byRef['B1']?.t==='n' && byRef['B1'].v===42, '2 B1 42')
  assert(byRef['A2']?.v==='world', '2 A2 world')
  assert(byRef['B2']?.t==='n' && Math.abs(byRef['B2'].v-3.14)<1e-9, '2 B2 3.14')
}

// 3. Text with < & " escaped and roundtrips
{
  const raw='a <b> & \"q\" \'' // include '
  const model={version:1,sheets:[{name:'E',cells:[mkCell('A1',0,0,{t:'s',v:raw}), mkCell('A2',1,0,{t:'s',v:'  spaced  '})],maxRow:1,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes('&lt;') && xml.includes('&amp;'), '3 xml escaped < &')
  assert(xml.includes('xml:space="preserve"'), '3 preserve attr')
  const p=tmpXlsx(buf,'esc.xlsx')
  const m=await parseSheet(p)
  assert(m!==null,'3 parse not null')
  const byRef=Object.fromEntries(m.sheets[0].cells.map(c=>[c.ref,c.value]))
  assert(byRef['A1']?.v===raw, '3 roundtrip special chars')
  assert(byRef['A2']?.v==='  spaced  ', '3 roundtrip spaced preserve')
}

// 4. Empty model cases
{
  const m0={version:1,sheets:[]}
  const b0=await sheetToXlsx(m0)
  const JSZip=(await import('jszip')).default
  const z0=await JSZip.loadAsync(b0)
  assert(z0.file('xl/worksheets/sheet1.xml')!=null, '4 empty sheets -> sheet1 exists')
  const p0=tmpXlsx(b0,'empty0.xlsx')
  const r0=await parseSheet(p0)
  assert(r0!==null && r0.sheets.length>=1, '4 empty sheets roundtrips non-null')
  const m1={version:1,sheets:[{name:'A',cells:[],maxRow:0,maxCol:0}]}
  const b1=await sheetToXlsx(m1)
  const z1=await JSZip.loadAsync(b1)
  assert(z1.file('xl/worksheets/sheet1.xml')!=null,'4 single empty sheet xml exists')
  const p1=tmpXlsx(b1,'empty1.xlsx')
  const r1=await parseSheet(p1)
  assert(r1!==null,'4 single empty sheet parse not null')
  assert(r1.sheets[0].cells.length===0,'4 single empty sheet 0 cells')
}

// 5. Numeric / boolean roundtrip
{
  const model={version:1,sheets:[{name:'T',cells:[
    mkCell('A1',0,0,{t:'n',v:0}),
    mkCell('B1',0,1,{t:'n',v:-123.5}),
    mkCell('A2',1,0,{t:'b',v:true}),
    mkCell('B2',1,1,{t:'b',v:false}),
    mkCell('C1',0,2,{t:'e'}),
  ],maxRow:1,maxCol:2}]}
  const buf=await sheetToXlsx(model)
  const p=tmpXlsx(buf,'nb.xlsx')
  const m=await parseSheet(p)
  assert(m!==null,'5 parse not null')
  const byRef=Object.fromEntries(m.sheets[0].cells.map(c=>[c.ref,c.value]))
  assert(byRef['A1']?.t==='n' && byRef['A1'].v===0,'5 A1 0')
  assert(byRef['B1']?.t==='n' && byRef['B1'].v===-123.5,'5 B1 -123.5')
  assert(byRef['A2']?.t==='b' && byRef['A2'].v===true,'5 A2 true')
  assert(byRef['B2']?.t==='b' && byRef['B2'].v===false,'5 B2 false')
  assert(byRef['C1']?.t==='e','5 C1 error')
}

// sheet name sanitize
{
  const model={version:1,sheets:[{name:'a/b*c:d?e[f]g\\h',cells:[],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const wb=await zip.file('xl/workbook.xml').async('string')
  const nameAttr=/name="([^"]*)"/.exec(wb)?.[1] ?? ''
  assert(!/[/\[\]:*?\\]/.test(nameAttr), 'name sanitized illegal removed')
  assert(nameAttr.length>0, 'name sanitized present')
  const long={version:1,sheets:[{name:'x'.repeat(40),cells:[],maxRow:0,maxCol:0}]}
  const bl=await sheetToXlsx(long)
  const zl=await JSZip.loadAsync(bl)
  const wbl=await zl.file('xl/workbook.xml').async('string')
  const nm=/name="([^"]*)"/.exec(wbl)?.[1] ?? ''
  assert(nm.length<=31,'long name truncated <=31')
}

// 6. control char stripped in xmlEscape
{
  const raw = 'a\x01b\x0B\x1Fc\td\ne\rf'
  const model = { version: 1, sheets: [{ name: 'C', cells: [mkCell('A1', 0, 0, { t: 's', v: raw })], maxRow: 0, maxCol: 0 }] }
  const buf = await sheetToXlsx(model)
  const JSZip2 = (await import('jszip')).default
  const zip = await JSZip2.loadAsync(buf)
  const xml = await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(!xml.includes('\x01') && !xml.includes('\x0B') && !xml.includes('\x1F'), '6 xml no control chars')
  assert(xml.includes('\t') || xml.includes('d'), '6 xml preserves valid content')
  const p = tmpXlsx(buf, 'ctrl.xlsx')
  const m = await parseSheet(p)
  const v = m.sheets[0].cells.find(c => c.ref === 'A1')?.value?.v ?? ''
  assert(!v.includes('\x01') && !v.includes('\x0B') && !v.includes('\x1F'), '6 roundtrip no control chars')
  assert(v.includes('\t') && v.includes('\n') && v.includes('\r'), '6 roundtrip keeps tab/nl/cr')
}

// 7. Formula cell: <f> with no <v>, workbook calcPr after <sheets>
{
  const model={version:1,sheets:[{name:'F',cells:[{ref:'A1',row:0,col:0,value:{t:'n',v:0},formula:'=SUM(A1:A3)'}],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const sxml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(sxml.includes('<f>SUM(A1:A3)</f>'), '7 formula f present')
  const cMatch=sxml.match(/<c r="A1"[^>]*>.*?<\/c>/s)
  assert(cMatch!=null, '7 formula c found')
  // QA14 B1: a formula that already carries a cached value must keep it, otherwise Excel
  // opens the sheet with a blank cell until it recalculates.
  assert(/<v>0<\/v>/.test(cMatch[0]), '7 formula c carries its cached <v> (0)')
  const wb=await zip.file('xl/workbook.xml').async('string')
  assert(wb.includes('fullCalcOnLoad="1"'), '7 calcPr fullCalcOnLoad')
  const si=wb.indexOf('</sheets>')
  const ci=wb.indexOf('<calcPr')
  assert(ci>si && si!==-1 && ci!==-1, '7 calcPr after sheets')
}
// 8. Non-formula string still inlineStr (no regression)
{
  const model={version:1,sheets:[{name:'S',cells:[mkCell('A1',0,0,{t:'s',v:'hello'})],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes('t="inlineStr"') && xml.includes('hello'), '8 inlineStr still')
  assert(!xml.includes('<f>'), '8 no formula leaked')
}
// 9. Error cell still t=e
{
  const model={version:1,sheets:[{name:'E',cells:[mkCell('A1',0,0,{t:'e'})],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const p=tmpXlsx(buf,'err2.xlsx')
  const m=await parseSheet(p)
  assert(m.sheets[0].cells.some(c=>c.value.t==='e'), '9 error still e')
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes('t="e"'), '9 xml t=e')
  assert(!xml.includes('<v>#'), '9 error cell without text invents no value')
  // 9b. error cell carrying Excel's text keeps it through the round trip (was: dropped on parse,
  // so every error came back as an indistinguishable bare t=e and re-exported without <v>).
  const model9b={version:1,sheets:[{name:'E2',cells:[mkCell('A1',0,0,{t:'e',v:'#REF!'}),mkCell('B1',0,1,{t:'e',v:'#N/A'})],maxRow:0,maxCol:1}]}
  const buf9b=await sheetToXlsx(model9b)
  const zip9b=await (await import('jszip')).default.loadAsync(buf9b)
  const xml9b=await zip9b.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml9b.includes('t="e"><v>#REF!</v>'), '9b error text written into <v> (#REF!)')
  assert(xml9b.includes('t="e"><v>#N/A</v>'), '9b error text written into <v> (#N/A)')
  const m9b=await parseSheet(tmpXlsx(buf9b,'err9b.xlsx'))
  const vals=Object.fromEntries(m9b.sheets[0].cells.map(c=>[c.ref,c.value]))
  assert(vals.A1?.t==='e' && vals.A1?.v==='#REF!', '9b round trip keeps #REF!')
  assert(vals.B1?.t==='e' && vals.B1?.v==='#N/A', '9b round trip keeps #N/A')
}
// 10. Formula xml escaping: &, <, >, quoted sheet name
{
  const f=`=SUM('My Sheet'!A1:B2)&"<x>"`
  const esc=`SUM(&apos;My Sheet&apos;!A1:B2)&amp;&quot;&lt;x&gt;&quot;`
  const model={version:1,sheets:[{name:'Q',cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'x'},formula:f}],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes(`<f>${esc}</f>`), '10 formula escaped')
  assert(!xml.includes(f) || xml.includes(esc), '10 raw not leaked unescaped')
}

// 11. ref is source of truth: mismatched ref vs row/col groups by ref, not by stale row/col
{
  // Cell claims row:99 col:99 but ref B2 (1,1) — writer must group under row 2 (1-indexed), not row 100
  const model={version:1,sheets:[{name:'R',cells:[{ref:'B2',row:99,col:99,value:{t:'s',v:'mismatch'}}],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes('r="B2"'), '11 mismatched cell emits ref B2')
  assert(xml.includes('<row r="2" spans="2:2">'), '11 mismatched cell grouped in row 2 (ref), not row 100')
  assert(!xml.includes('<row r="100"'), '11 mismatched cell not in stale row 100')
  // roundtrip through parseSheet should recover at B2 coords
  const p=tmpXlsx(buf,'mismatch.xlsx')
  const m=await parseSheet(p)
  const c=m.sheets[0].cells.find(x=>x.ref==='B2')
  assert(c && c.row===1 && c.col===1, '11 mismatched roundtrip at 1,1 via ref')
  // malformed ref falls back to row/col and emits derived ref
  const bad={version:1,sheets:[{name:'R',cells:[{ref:'BAD!!',row:0,col:2,value:{t:'s',v:'fallback'}}],maxRow:0,maxCol:0}]}
  const buf2=await sheetToXlsx(bad)
  const zip2=await JSZip.loadAsync(buf2)
  const xml2=await zip2.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml2.includes('r="C1"'), '11 malformed ref fallback emits C1 from row/col')
  assert(xml2.includes('<row r="1" spans="3:3">'), '11 malformed ref fallback in row 1')
}

// 12. colWidths/rowHeights writer: cols before sheetData, per-col min/max/width, row ht
{
  const model={version:1,sheets:[{name:'W',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0,colWidths:{0:12.5,2:20,3:20},rowHeights:{0:30,2:15}}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  const colsIdx=xml.indexOf('<cols>')
  const sdIdx=xml.indexOf('<sheetData>')
  assert(colsIdx!==-1 && sdIdx!==-1 && colsIdx<sdIdx, '12 cols before sheetData')
  assert(xml.includes('<col min="1" max="1" width="12.5" customWidth="1"/>'), '12 col A width 12.5')
  assert(xml.includes('<col min="3" max="3" width="20" customWidth="1"/>'), '12 col C width 20')
  assert(xml.includes('<col min="4" max="4" width="20" customWidth="1"/>'), '12 col D width 20')
  assert(xml.includes('ht="30" customHeight="1"'), '12 row 1 ht 30')
  assert(xml.includes('ht="15" customHeight="1"'), '12 row 3 ht 15')
  // roundtrip
  const p=tmpXlsx(buf,'w1.xlsx')
  const m=await parseSheet(p)
  const cw=m.sheets[0].colWidths
  assert(cw && cw[0]===12.5 && cw[2]===20 && cw[3]===20, '12 roundtrip colWidths')
  const rh=m.sheets[0].rowHeights
  assert(rh && rh[0]===30 && rh[2]===15, '12 roundtrip rowHeights')
}
// 13. no widths/heights => no cols element
{
  const model={version:1,sheets:[{name:'N',cells:[mkCell('A1',0,0,{t:'s',v:'hi'})],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(!xml.includes('<cols>'), '13 no cols when no widths')
  assert(!xml.includes('customHeight'), '13 no customHeight when no heights')
}
// 14. writer clamps (width 255 / height 409) and caps at SHEET_MAX_COLS=256 / SHEET_MAX_ROWS=10000
{
  const model={version:1,sheets:[{name:'C',cells:[
    mkCell('A1',0,0,{t:'s',v:'x'}),
    mkCell('BS1',0,70,{t:'s',v:'c70'}),       // col idx 70, inside cap
    mkCell('IV1',0,255,{t:'s',v:'c255'}),     // col idx 255 =IV, last allowed
    mkCell('IW1',0,256,{t:'s',v:'c256'}),     // col idx 256 =IW, beyond cap -> dropped
    mkCell('A10000',9999,0,{t:'s',v:'r9999'}), // row idx 9999, last allowed
    mkCell('A10001',10000,0,{t:'s',v:'r10000'}), // row idx 10000, beyond cap -> dropped
  ],maxRow:0,maxCol:0,
    colWidths:{0:999,1:0,70:10,255:7,256:8,300:9},
    rowHeights:{0:999,1:0,3000:20,9999:22,10000:24}}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes('width="255"'), '14 width clamped 255')
  assert(!xml.includes('min="2"'), '14 width 0 dropped')
  assert(xml.includes('ht="409"'), '14 height clamped 409')
  // cell axis: col idx 70/255 and row idx 9999 kept; col idx 256 and row idx 10000 dropped
  assert(xml.includes('r="BS1"') && xml.includes('c70'), '14 cell at col idx 70 (inside cap) kept')
  assert(xml.includes('r="IV1"') && xml.includes('c255'), '14 cell at col idx 255 (last allowed) kept')
  assert(!xml.includes('r="IW1"'), '14 cell at col idx 256 beyond SHEET_MAX_COLS=256 dropped')
  assert(xml.includes('r="A10000"') && xml.includes('r9999'), '14 cell at row idx 9999 (last allowed) kept')
  assert(!xml.includes('r="A10001"'), '14 cell at row idx 10000 beyond SHEET_MAX_ROWS=10000 dropped')
  // cols exact: clamped idx 0, kept idx 70, kept idx 255 (last); idx 1 (width 0) / 256 / 300 dropped
  const colsXml=/<cols>[\s\S]*?<\/cols>/.exec(xml)?.[0]
  assert(colsXml==='<cols><col min="1" max="1" width="255" customWidth="1"/><col min="71" max="71" width="10" customWidth="1"/><col min="256" max="256" width="7" customWidth="1"/></cols>', `14 cols exactly ${colsXml}`)
  assert(!xml.includes('min="257"'), '14 col idx 256 beyond SHEET_MAX_COLS=256 not emitted')
  assert(!xml.includes('min="301"'), '14 col idx 300 beyond SHEET_MAX_COLS=256 not emitted')
  // rows exact: idx 0 (clamped ht), 3000, 9999; idx 1 (ht 0) and idx 10000 (beyond cap) absent
  const rowEls=[...xml.matchAll(/<row r="(\d+)"([^>]*)>/g)].map(m=>m[1]+m[2])
  assert(JSON.stringify(rowEls)===JSON.stringify(['1 spans="1:256" ht="409" customHeight="1"','3001 spans="1:1" ht="20" customHeight="1"','10000 spans="1:1" ht="22" customHeight="1"']), `14 rows exactly ${JSON.stringify(rowEls)}`)
  assert(!xml.includes('<row r="10001"'), '14 row idx 10000 beyond SHEET_MAX_ROWS=10000 not emitted')
}

// 15. styles part is linked (workbook.xml.rels) not orphan, ids non-colliding, part coherent
{
  const model={version:1,sheets:[
    {name:'S1',cells:[mkCell('A1',0,0,{t:'s',v:'a'})],maxRow:0,maxCol:0},
    {name:'S2',cells:[mkCell('A1',0,0,{t:'s',v:'b'})],maxRow:0,maxCol:0},
  ]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const rels=await zip.file('xl/_rels/workbook.xml.rels').async('string')
  const relEls=[...rels.matchAll(/<Relationship\b[^>]*\/>/g)].map(m=>m[0])
  const styles=Rels(relEls,/Type="[^"]*\/styles"/)
  assert(styles.length===1, '15 exactly one styles rel')
  assert(/Target="styles.xml"/.test(styles[0]), '15 styles rel Target=styles.xml')
  const stylesId=/Id="([^"]+)"/.exec(styles[0])[1]
  const ws=Rels(relEls,/\/worksheet"/)
  const wsIds=ws.map(r=>/Id="([^"]+)"/.exec(r)[1])
  assert(wsIds.length===2, '15 two worksheet rels still present')
  assert(wsIds[0]==='rId1' && wsIds[1]==='rId2', '15 worksheet ids undisturbed (rId1/rId2)')
  assert(!wsIds.includes(stylesId), '15 styles id does not collide with any worksheet id')
  const ct=await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('PartName="/xl/styles.xml"'), '15 ct still declares xl/styles.xml')
  const stylesXml=await zip.file('xl/styles.xml').async('string')
  assert(stylesXml.length>0, '15 styles part non-empty')
  assert(/<cellXfs count="1"><xf /.test(stylesXml), '15 styles has coherent cellXfs count=1')
  assert(await parsesXml(stylesXml,'styleSheet'), '15 styles part parses as XML <styleSheet>')
  assert(await parsesXml(rels,'Relationships'), '15 workbook.xml.rels parses as XML <Relationships>')
}

async function stylesOf(buf){
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  return await zip.file('xl/styles.xml').async('string')
}

// 16. STYLE ROUND-TRIP: parseSheet -> sheetToXlsx -> parseSheet yields identical resolved styles.
// Primary assertion of the slice: fonts/fills/borders/number formats survive our export.
{
  // Source workbook is generated in-process (no binary fixture): take our own plain export and swap in a
  // hand-authored styles.xml + sheet1.xml, so the first read goes through parseSheet's real style path.
  const base=await sheetToXlsx({version:1,sheets:[{name:'Styled',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0}]})
  const JSZip0=(await import('jszip')).default
  const zsrc=await JSZip0.loadAsync(base)
  zsrc.file('xl/styles.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00 &quot;EUR&quot;"/></numFmts>'
    + '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font>'
    + '<font><b/><i/><sz val="14"/><color rgb="FFC00000"/><name val="Calibri"/></font><font><strike/></font></fonts>'
    + '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
    + '<fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
    + '<border><left style="dashed"/><top style="thin"><color rgb="FFFF0000"/></top><bottom style="medium"><color rgb="FF00FF00"/></bottom></border></borders>'
    + '<cellXfs count="3">'
    + '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>'
    + '<xf numFmtId="2" fontId="1" fillId="2" borderId="1" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" textRotation="45" wrapText="1" indent="1"/></xf>'
    + '<xf numFmtId="164" fontId="2" fillId="0" borderId="0" applyNumberFormat="1" applyFont="1"/>'
    + '</cellXfs></styleSheet>')
  zsrc.file('xl/worksheets/sheet1.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    + '<row r="1"><c r="A1" s="1" t="inlineStr"><is><t>bold red 14</t></is></c>'
    + '<c r="B1" s="2"><v>1234.5</v></c>'
    + '<c r="C1" s="1" t="inlineStr"><is><t>boxed</t></is></c>'
    + '<c r="D1" s="0"><v>1</v></c></row>'
    + '<row r="2"><c r="A2" t="inlineStr"><is><t>plain</t></is></c></row>'
    + '</sheetData></worksheet>')
  const srcBuf=Buffer.from(await zsrc.generateAsync({type:'nodebuffer'}))
  // read 1: parseSheet resolves styles.xml + cellXfs into per-cell SheetCellStyle
  const m1=await parseSheet(tmpXlsx(srcBuf,'src-styled.xlsx'))
  assert(m1!==null && m1.sheets.length===1, '16 read-back not null')
  const byRef1=Object.fromEntries(m1.sheets[0].cells.map(c=>[c.ref,c]))
  // A1: bold/italic/14pt/#C00000 font + solid #FFFF00 fill + thin top border + 0.00 fmt + alignment
  const a1=byRef1['A1'].style
  assert(a1 && a1.font && a1.font.bold===true && a1.font.italic===true, '16 A1 font bold+italic')
  assert(a1.font.size===14 && a1.font.name==='Calibri' && a1.font.color==='#C00000', '16 A1 font size/name/color')
  assert(a1.fill && a1.fill.pattern==='solid' && a1.fill.fgColor==='#FFFF00', '16 A1 solid fill #FFFF00')
  assert(a1.fill.bgColor===undefined, '16 A1 indexed bgColor ceiling (dropped, not guessed)')
  assert(a1.border && a1.border.top && a1.border.top.style==='thin' && a1.border.top.color==='#FF0000', '16 A1 border top thin red')
  assert(a1.border.bottom && a1.border.bottom.style==='medium' && a1.border.bottom.color==='#00FF00', '16 A1 border bottom medium green')
  assert(a1.border.left && a1.border.left.style==='dashed', '16 A1 border left dashed')
  assert(a1.numFmt==='0.00', '16 A1 built-in numFmt 0.00')
  const al=a1.alignment
  assert(al && al.horizontal==='center' && al.vertical==='center' && al.wrapText===true, '16 A1 alignment h/v/wrap')
  assert(al && al.textRotation===45 && al.indent===1, '16 A1 alignment rotation+indent')
  const b1=byRef1['B1'].style
  assert(b1 && b1.numFmt==='#,##0.00 "EUR"', '16 B1 custom numFmt code round-trips')
  assert(b1.font && b1.font.strike===true, '16 B1 strike font')
  assert(byRef1['A2'].style===undefined, '16 A2 unstyled cell has no style')

  assert(byRef1['D1'].style===undefined, '16 D1 (default xf 0) has no style')

  // write 1: export the re-read model, then read again and compare cell-by-cell
  const buf=await sheetToXlsx(m1)
  const m1b=await parseSheet(tmpXlsx(buf,'rt-styled.xlsx'))
  const byRef1b=Object.fromEntries(m1b.sheets[0].cells.map(c=>[c.ref,c]))
  assert(byRef1b['A1'] && byRef1b['A1'].value.v==='bold red 14', '16 write keeps A1 value')
  // SECOND pass: write the re-read model again and compare cell-by-cell -> stable under repeated export
  const buf2=await sheetToXlsx(m1b)
  const m2=await parseSheet(tmpXlsx(buf2,'styled2.xlsx'))
  const byRef2=Object.fromEntries(m2.sheets[0].cells.map(c=>[c.ref,c]))
  const strip=x=>x?JSON.stringify({font:x.font,fill:x.fill,border:x.border,numFmt:x.numFmt,alignment:x.alignment}):'none'
  assert(strip(byRef1b['A1'].style)===strip(a1), '16 write->read A1 style identical to source')
  assert(strip(byRef1b['B1'].style)===strip(b1), '16 write->read B1 style identical to source')
  assert(strip(byRef1b['C1'].style)===strip(a1), '16 write->read C1 shares A1 style')
  assert(strip(byRef1b['A2'].style)==='none', '16 write->read A2 still unstyled')
  assert(strip(byRef1b['D1'].style)==='none', '16 write->read D1 still unstyled')
  assert(strip(byRef2['A1'].style)===strip(a1), '16 2nd-cycle A1 style identical')
  assert(strip(byRef2['B1'].style)===strip(b1), '16 2nd-cycle B1 style identical')
  assert(strip(byRef2['A2'].style)==='none', '16 2nd-cycle A2 still unstyled')
  // index stability: the re-export keeps the original cellXfs slots
  assert(byRef1b['A1'].style.xf===1 && byRef1b['B1'].style.xf===2, '16 cellXfs slots preserved (xf 1/2)')
}

// 17. VALID OOXML: reserved fills, flag correctness, custom numFmt ids >= 164, s= indices in range.
{
  const stylesIn={numFmts:{164:'0.000%'},
    fonts:[{},{bold:true}],
    fills:[{pattern:'none'},{pattern:'gray125'},{pattern:'solid',fgColor:'#00FF00'}],
    borders:[{},{bottom:{style:'thick'}}],
    cellXfs:[{numFmtId:0,fontId:0,fillId:0,borderId:0},{numFmtId:164,fontId:1,fillId:2,borderId:1,applyNumberFormat:true,applyFont:true,applyFill:true,applyBorder:true}]}
  const model={version:1,styles:stylesIn,sheets:[{name:'V',cells:[
    mkCell('A1',0,0,{t:'s',v:'a'}),
    mkCell('B1',0,1,{t:'n',v:1}),
    mkCell('C1',0,2,{t:'s',v:'c'}),
  ],maxRow:0,maxCol:2}]}
  // attach s= by giving each cell a style object pointing at xf 0 / 1 / 1
  model.sheets[0].cells[0].style={xf:0,numFmtId:0,fontId:0,fillId:0,borderId:0}
  model.sheets[0].cells[1].style={xf:1,numFmtId:164,fontId:1,fillId:2,borderId:1,numFmt:'0.000%',font:{bold:true},fill:{pattern:'solid',fgColor:'#00FF00'},border:{bottom:{style:'thick'}}}
  model.sheets[0].cells[2].style={xf:0,numFmtId:0,fontId:0,fillId:0,borderId:0}
  const buf=await sheetToXlsx(model)
  const sx=await stylesOf(buf)
  assert(await parsesXml(sx,'styleSheet'), '17 styles.xml is well-formed <styleSheet>')
  // reserved fills at index 0/1
  const fillsXml=/<fills count="\d+">([\s\S]*?)<\/fills>/.exec(sx)[1]
  const fillEls=[...fillsXml.matchAll(/<fill>([\s\S]*?)<\/fill>/g)].map(m=>m[1])
  assert(fillEls.length>=2, '17 at least 2 fills')
  assert(/patternType="none"|patternFill\/>/.test(fillEls[0]) || /<patternFill\/>/.test(fillEls[0]), '17 fill[0] is none (reserved)')
  assert(/patternType="gray125"/.test(fillEls[1]), '17 fill[1] is gray125 (reserved)')
  assert(fillEls.some(f=>/patternType="solid"/.test(f) && /fgColor rgb="FF00FF00"/.test(f)), '17 solid fill carried fgColor')
  // applyX flags + custom numFmt id
  const cxfs=/<cellXfs count="(\d+)">([\s\S]*?)<\/cellXfs>/.exec(sx)
  const xfCount=parseInt(cxfs[1],10)
  const xfEls=[...cxfs[2].matchAll(/<xf\b[^>]*>/g)].map(m=>m[0])
  assert(xfEls.length===xfCount, '17 cellXfs count matches child count')
  const styled=xfEls.find(x=>/applyFont="1"/.test(x))
  assert(styled && /applyFill="1"/.test(styled) && /applyBorder="1"/.test(styled) && /applyNumberFormat="1"/.test(styled), '17 applyFont/Fill/Border/NumberFormat all set')
  const fmtIds=[...sx.matchAll(/<numFmt numFmtId="(\d+)"/g)].map(m=>parseInt(m[1],10))
  for(const id of fmtIds) assert(id>=164, '17 custom numFmt id '+id+' >= 164 (no built-in collision)')
  // every xf reference is in range of its table
  const maxFont=(sx.match(/<fonts count="(\d+)"/)||[])[1]
  const maxBorder=(sx.match(/<borders count="(\d+)"/)||[])[1]
  const maxFill=(sx.match(/<fills count="(\d+)"/)||[])[1]
  for(const x of xfEls){
    const gi=n=>{const m=new RegExp(n+'="(\\d+)"').exec(x); return m?parseInt(m[1],10):0}
    assert(gi('fontId')<parseInt(maxFont,10), '17 fontId in range')
    assert(gi('fillId')<parseInt(maxFill,10), '17 fillId in range')
    assert(gi('borderId')<parseInt(maxBorder,10), '17 borderId in range')
  }
  // s= indices on cells are within cellXfs
  const JSZip=(await import('jszip')).default
  const shXml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
  const sVals=[...shXml.matchAll(/<c\b[^>]*\ss="(\d+)"/g)].map(m=>parseInt(m[1],10))
  assert(sVals.length>0, '17 some cell carries s=')
  for(const s of sVals) assert(s>=0 && s<xfCount, '17 s='+s+' within cellXfs range')
}

// 18. BACKWARD COMPAT: no styles in the model -> minimal styles part, no s= attribute anywhere.
{
  const model={version:1,sheets:[{name:'Plain',cells:[mkCell('A1',0,0,{t:'s',v:'hi'}),mkCell('B1',0,1,{t:'n',v:7})],maxRow:0,maxCol:1}]}
  const buf=await sheetToXlsx(model)
  const sx=await stylesOf(buf)
  assert(await parsesXml(sx,'styleSheet'), '18 minimal styles part well-formed')
  assert(/<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"\/><\/cellXfs>/.test(sx), '18 exactly one default cellXf')
  assert(/<fills count="2"><fill><patternFill patternType="none"\/><\/fill><fill><patternFill patternType="gray125"\/><\/fill><\/fills>/.test(sx), '18 exactly the two reserved fills')
  assert(!/<numFmts/.test(sx), '18 no numFmts when none used')
  assert(/<fonts count="1"><font\/><\/fonts>/.test(sx), '18 single default font')
  // T2: the built-in "Normal" named style is always declared (raw-XML text, not via our parser)
  assert(/<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"\/><\/cellStyleXfs>/.test(sx), '18 cellStyleXfs[0] default xf')
  assert(/<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"\/><\/cellStyles>/.test(sx), '18 cellStyles declares Normal (raw XML)')
  const bIdx=sx.indexOf('<borders')
  const csxIdx=sx.indexOf('<cellStyleXfs')
  const cxIdx=sx.indexOf('<cellXfs')
  const csIdx=sx.indexOf('<cellStyles')
  assert(bIdx!==-1 && csxIdx!==-1 && cxIdx!==-1 && csIdx!==-1, '18 all style elements present')
  assert(bIdx<csxIdx && csxIdx<cxIdx && cxIdx<csIdx, '18 element order borders<cellStyleXfs<cellXfs<cellStyles')
  const JSZip=(await import('jszip')).default
  const shXml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
  assert(!/\ss="/.test(shXml), '18 no s= attribute when unstyled')
  const m=await parseSheet(tmpXlsx(buf,'plain.xlsx'))
  assert(m.sheets[0].cells.every(c=>c.style===undefined), '18 read-back has no styles')
}

// 19. CEILINGS: what the read side drops is not written as if supported.
{
  // gradient fill survives only as patternType="gradient" with no fabricated stops
  const model={version:1,sheets:[{name:'G',cells:[mkCell('A1',0,0,{t:'s',v:'g'})],maxRow:0,maxCol:0}]}
  model.sheets[0].cells[0].style={xf:1,fillId:2,fill:{pattern:'gradient'},font:{bold:true}}
  const buf=await sheetToXlsx(model)
  const sx=await stylesOf(buf)
  const grad=/<fill><patternFill patternType="gradient"([\s\S]*?)<\/fill>/.exec(sx)
  assert(grad!==null, '19 gradient fill emitted as patternType=gradient')
  assert(/^\s*(\/>|>\s*<\/patternFill>)/.test(grad[1]), '19 gradient emits no fabricated stops')
  // no dxfs / protections are ever written; only the single built-in "Normal" named style is written
  assert(/<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"\/><\/cellStyleXfs>/.test(sx), '19 exactly one cellStyleXfs (default)')
  assert(/<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"\/><\/cellStyles>/.test(sx), '19 exactly one cellStyles (Normal)')
  assert(!/<dxfs/.test(sx), '19 no dxfs')
  assert(!/<protection/.test(sx), '19 no protection')
  assert(!/quotePrefix/.test(sx), '19 no quotePrefix')
  assert(!/<start\b/.test(sx) && !/<end\b/.test(sx), '19 no start/end locale borders')
  // theme/indexed colors are read as undefined -> never written back
  assert(!/theme="\d+"/.test(sx) && !/indexed="\d+"/.test(sx), '19 no theme/indexed colors')
}

// 20. MERGED CELLS: writer emits <mergeCells> after sheetData, byte-identical when no merges
{
  // 20a. No merges -> no <mergeCells> element at all (byte-shape assertion)
  const bare={version:1,sheets:[{name:'Plain',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0}]}
  const bufBare=await sheetToXlsx(bare)
  const JSZipB=(await import('jszip')).default
  const zipB=await JSZipB.loadAsync(bufBare)
  const xmlB=await zipB.file('xl/worksheets/sheet1.xml').async('string')
  assert(!xmlB.includes('<mergeCells') && !xmlB.includes('<mergeCell'), '20a no merges emits no mergeCells element')
  // also: undefined merges vs empty array vs absent -> same (no element)
  const emptyMerges={version:1,sheets:[{name:'Plain',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0,merges:[]}]}
  const bufEmpty=await sheetToXlsx(emptyMerges)
  const zipE=await JSZipB.loadAsync(bufEmpty)
  const xmlE=await zipE.file('xl/worksheets/sheet1.xml').async('string')
  assert(!xmlE.includes('<mergeCells'), '20a empty merges array also emits no element')
  assert(xmlB===xmlE, '20a bare vs empty-merges byte-identical sheet xml')

  // 20b. Round-trip: build model with merges -> write -> parseSheet -> merges equal
  const mWith={
    version:1,
    sheets:[{
      name:'M',
      cells:[mkCell('A1',0,0,{t:'s',v:'title'}), mkCell('A2',1,0,{t:'s',v:'a'}), mkCell('B2',1,1,{t:'s',v:'b'})],
      maxRow:1,maxCol:1,
      merges:[{r1:0,c1:0,r2:0,c2:3},{r1:2,c1:1,r2:4,c2:1}]
    }]
  }
  const bufM=await sheetToXlsx(mWith)
  const zipM=await JSZipB.loadAsync(bufM)
  const xmlM=await zipM.file('xl/worksheets/sheet1.xml').async('string')
  // element order: cols? sheetData -> mergeCells -> </worksheet>  (schema: mergeCells after sheetData, before pageMargins/pageSetup)
  const sdIdx=xmlM.indexOf('<sheetData>')
  const mcIdx=xmlM.indexOf('<mergeCells')
  const wsClose=xmlM.indexOf('</worksheet>')
  assert(sdIdx!==-1 && mcIdx!==-1 && sdIdx<mcIdx && mcIdx<wsClose, '20b mergeCells after sheetData before </worksheet>')
  assert(xmlM.includes('<mergeCells count="2">'), '20b mergeCells count=2')
  assert(xmlM.includes('<mergeCell ref="A1:D1"/>'), '20b merge A1:D1')
  assert(xmlM.includes('<mergeCell ref="B3:B5"/>'), '20b merge B3:B5')
  const pM=tmpXlsx(bufM,'merge-rt.xlsx')
  const parsed=await parseSheet(pM)
  assert(parsed!==null && parsed.sheets[0].merges && parsed.sheets[0].merges.length===2, '20b round-trip merges length 2')
  const got=parsed.sheets[0].merges
  // order preserved
  assert(got[0].r1===0 && got[0].c1===0 && got[0].r2===0 && got[0].c2===3, '20b round-trip merges[0] A1:D1')
  assert(got[1].r1===2 && got[1].c1===1 && got[1].r2===4 && got[1].c2===1, '20b round-trip merges[1] B3:B5')

  // 20c. Multi-sheet: only sheet with merges emits element
  const multi={
    version:1,
    sheets:[
      {name:'S1',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0,merges:[{r1:0,c1:0,r2:0,c2:1}]},
      {name:'S2',cells:[mkCell('A1',0,0,{t:'s',v:'y'})],maxRow:0,maxCol:0},
    ]
  }
  const bufMulti=await sheetToXlsx(multi)
  const zipMu=await JSZipB.loadAsync(bufMulti)
  const xmlS1=await zipMu.file('xl/worksheets/sheet1.xml').async('string')
  const xmlS2=await zipMu.file('xl/worksheets/sheet2.xml').async('string')
  assert(xmlS1.includes('<mergeCells'), '20c sheet1 with merges emits element')
  assert(!xmlS2.includes('<mergeCells'), '20c sheet2 without merges emits no element')
}

// 21. MERGED CELLS SANITY: malformed / out-of-range / overlapping / single-cell dropped
{
  const JSZip=(await import('jszip')).default
  // 21a. single-cell "merge" A1:A1 must not be emitted
  {
    const m={version:1,sheets:[{name:'S',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0,merges:[{r1:0,c1:0,r2:0,c2:0}]}]}
    const buf=await sheetToXlsx(m)
    const xml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
    assert(!xml.includes('<mergeCells'), '21a single-cell merge not emitted')
    const p=tmpXlsx(buf,'merge-single.xlsx')
    const parsed=await parseSheet(p)
    assert(!parsed.sheets[0].merges || parsed.sheets[0].merges.length===0, '21a single-cell merge round-trip empty')
  }
  // 21b. duplicate rect emitted once
  {
    const m={version:1,sheets:[{name:'S',cells:[],maxRow:0,maxCol:0,merges:[{r1:0,c1:0,r2:0,c2:2},{r1:0,c1:0,r2:0,c2:2},{r1:0,c1:0,r2:0,c2:2}]}]}
    const buf=await sheetToXlsx(m)
    const xml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
    const cnt=(xml.match(/<mergeCell /g)||[]).length
    assert(cnt===1, '21b duplicate merges deduped to 1, got '+cnt)
    assert(xml.includes('<mergeCells count="1">'), '21b duplicate merges count=1')
  }
  // 21c. overlapping second rect dropped
  {
    const m={version:1,sheets:[{name:'S',cells:[],maxRow:0,maxCol:0,merges:[{r1:0,c1:0,r2:1,c2:1},{r1:1,c1:1,r2:2,c2:2}]}]}
    const buf=await sheetToXlsx(m)
    const xml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
    const cnt=(xml.match(/<mergeCell /g)||[]).length
    assert(cnt===1, '21c overlapping second merge dropped, got '+cnt)
    assert(xml.includes('A1:B2'), '21c overlapping keeps first A1:B2')
    assert(!xml.includes('B2:C3'), '21c overlapping second B2:C3 dropped')
  }
  // 21d. non-integer / negative rect dropped
  {
    const bad=[{r1:0,c1:0,r2:0,c2:1},{r1:1.5,c1:0,r2:1,c2:1},{r1:-1,c1:0,r2:0,c2:1},{r1:0,c1:0,r2:0,c2:NaN}]
    const m={version:1,sheets:[{name:'S',cells:[],maxRow:0,maxCol:0,merges:bad}]}
    const buf=await sheetToXlsx(m)
    const xml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
    const cnt=(xml.match(/<mergeCell /g)||[]).length
    assert(cnt===1 && xml.includes('A1:B1'), '21d malformed rects dropped, only valid A1:B1 remains')
  }
  // 21e. out-of-range start dropped, end clamped (row and col axes), reversed coords normalized
  {
    // SHEET_MAX_ROWS=10000, SHEET_MAX_COLS=256 -> last valid index r=9999, c=255 (col IV)
    const m={version:1,sheets:[{name:'S',cells:[],maxRow:0,maxCol:0,merges:[
      {r1:10000,c1:0,r2:10001,c2:1}, // start beyond row cap -> dropped
      {r1:0,c1:0,r2:20000,c2:1}, // end beyond row cap -> clamped to 9999 -> A1:B10000
      {r1:2,c1:3,r2:2,c2:2}, // reversed c -> normalized to C3:D3 (clear of the row-0 merges)
      {r1:4,c1:2,r2:4,c2:300}, // end beyond col cap -> clamped to 255 -> C5:IV5
    ]}]}
    const buf=await sheetToXlsx(m)
    const xml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
    assert(!xml.includes('10001'), '21e row start beyond cap not emitted')
    assert(!xml.includes('20000'), '21e unclamped row end not emitted')
    const cnt=(xml.match(/<mergeCell /g)||[]).length
    assert(cnt===3, '21e clamped+normalized yields 3 merges, got '+cnt)
    // row clamp: A1:B10000 (c1=0->A, c2=1->B, r2 clamped 20000 -> 9999 -> row 10000)
    assert(xml.includes('A1:B10000'), '21e row end clamped to A1:B10000 (r2 20000 -> 9999)')
    // col clamp: C5:IV5 (c2 clamped 300 -> 255 -> IV)
    assert(xml.includes('C5:IV5'), '21e col end clamped to C5:IV5 (c2 300 -> 255 -> IV)')
    assert(xml.includes('C3:D3'), '21e reversed normalized to C3:D3')
  }
  // 21f. merge start beyond col cap dropped; last two in-cap columns kept
  {
    const drop={version:1,sheets:[{name:'S',cells:[],maxRow:0,maxCol:0,merges:[{r1:0,c1:256,r2:0,c2:300}]}]}
    const xmlDrop=await (await JSZip.loadAsync(await sheetToXlsx(drop))).file('xl/worksheets/sheet1.xml').async('string')
    assert(!xmlDrop.includes('<mergeCells'), '21f merge starting at col idx 256 (beyond SHEET_MAX_COLS=256) dropped')
    const keep={version:1,sheets:[{name:'S',cells:[],maxRow:0,maxCol:0,merges:[{r1:0,c1:254,r2:0,c2:255}]}]}
    const xmlKeep=await (await JSZip.loadAsync(await sheetToXlsx(keep))).file('xl/worksheets/sheet1.xml').async('string')
    assert(xmlKeep.includes('<mergeCell ref="IU1:IV1"/>'), '21f merge ending at col idx 255 (last allowed) kept as IU1:IV1')
  }
}

// 22. MERGED CELLS well-formedness: parses as XML, count matches children
{
  const m={version:1,sheets:[{name:'W',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0,merges:[{r1:0,c1:0,r2:0,c2:1},{r1:1,c1:0,r2:1,c2:1}]}]}
  const buf=await sheetToXlsx(m)
  const JSZip=(await import('jszip')).default
  const shXml=await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
  assert(await parsesXml(shXml,'worksheet'), '22 worksheet with mergeCells still parses as <worksheet>')
  const mcMatch=/<mergeCells count="(\d+)">([\s\S]*?)<\/mergeCells>/.exec(shXml)
  assert(mcMatch!==null, '22 mergeCells element found')
  const claimed=parseInt(mcMatch[1],10)
  const kids=(mcMatch[2].match(/<mergeCell /g)||[]).length
  assert(claimed===kids && claimed===2, '22 mergeCells count matches children (2)')
}

// 23. Raw-XML: canonical '=B2*2' emits bare 'B2*2' (no '=', no '==')
{
  const model={version:1,sheets:[{name:'R',cells:[{ref:'C2',row:1,col:2,value:{t:'n',v:0},formula:'=B2*2'}],maxRow:1,maxCol:2}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  const m=/<f>([\s\S]*?)<\/f>/.exec(xml)
  assert(m!==null, '23 f exists')
  assert(m[1]==='B2*2', '23 raw <f> is exactly B2*2, got '+JSON.stringify(m[1]))
  assert(!xml.includes('<f>=B2*2</f>') && !xml.includes('<f>==B2*2</f>'), '23 no = or == in <f>')
}
// 24. Cross-form round-trip: '=B2*2' written and bare 'B2*2' source both parse to '=B2*2'; idempotence: '==B2*2' does not become '===…'
{
  const JSZip=(await import('jszip')).default
  // written from canonical
  const model={version:1,sheets:[{name:'R',cells:[{ref:'C2',row:1,col:2,value:{t:'n',v:0},formula:'=B2*2'}],maxRow:1,maxCol:2}]}
  const buf=await sheetToXlsx(model)
  const p=tmpXlsx(buf,'rt-canonical.xlsx')
  const parsed=await parseSheet(p)
  const c=parsed.sheets[0].cells.find(x=>x.ref==='C2')
  assert(c && c.formula==='=B2*2', '24a canonical write round-trip is =B2*2, got '+JSON.stringify(c && c.formula))
  // bare source XML -> canonical
  const base=await sheetToXlsx({version:1,sheets:[{name:'R',cells:[{ref:'A1',row:0,col:0,value:{t:'s',v:'x'}}],maxRow:0,maxCol:0}]})
  const z=await JSZip.loadAsync(base)
  z.file('xl/worksheets/sheet1.xml','<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="2"><c r="C2"><f>B2*2</f></c></row></sheetData></worksheet>')
  const bareBuf=Buffer.from(await z.generateAsync({type:'nodebuffer'}))
  const bare=await parseSheet(tmpXlsx(bareBuf,'bare-source.xlsx'))
  const bc=bare.sheets[0].cells.find(x=>x.ref==='C2')
  assert(bc && bc.formula==='=B2*2', '24b bare source parses to =B2*2, got '+JSON.stringify(bc && bc.formula))
  // idempotence: '==B2*2' model does not emit '==B2*2' or '===B2*2'
  const bad={version:1,sheets:[{name:'R',cells:[{ref:'C2',row:1,col:2,value:{t:'n',v:0},formula:'==B2*2'}],maxRow:1,maxCol:2}]}
  const bbuf=await sheetToXlsx(bad)
  const bz=await JSZip.loadAsync(bbuf)
  const bxml=await bz.file('xl/worksheets/sheet1.xml').async('string')
  const bm=/<f>([\s\S]*?)<\/f>/.exec(bxml)
  assert(bm!==null, '24c idempotent f exists')
  assert(bm[1]==='=B2*2', '24c ==B2*2 normalizes to =B2*2 in <f>, got '+JSON.stringify(bm[1]))
  assert(!bxml.includes('<f>==B2*2</f>') && !bxml.includes('<f>===B2*2</f>'), '24c no == or === in <f>')
}

// 25. WORKSHEET CONVENTIONAL HEADER GATE (round5 F2): every worksheet carries sheetPr/dimension/
// sheetViews/sheetFormatPr before sheetData, <dimension ref> equals the actual cell bounding box,
// and every <row> carries spans="min:max" for that row's actual column range. A mutation test strips
// <dimension> and proves the gate turns red.
{
  const JSZip = (await import('jszip')).default
  const colL = (n) => { let s = ''; do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1 } while (n >= 0); return s }
  const mkCell25 = (ref, row, col, v) => ({ ref, row, col, value: { t: 's', v } })
  // independent expected-dimension/spans computation (deliberately not shared with the writer)
  const ref25 = (ref) => {
    const m = /^([A-Za-z]+)(\d+)$/.exec(ref)
    if (!m) return null
    let n = 0
    for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
    return { col: n - 1, row: parseInt(m[2], 10) - 1 }
  }
  const expectDim = (cells) => {
    let minR = Infinity, maxR = -Infinity, minC = Infinity, maxC = -Infinity
    for (const c of cells) {
      const p = ref25(c.ref)
      if (!p || p.row < 0 || p.col < 0) continue
      if (p.row < minR) minR = p.row
      if (p.row > maxR) maxR = p.row
      if (p.col < minC) minC = p.col
      if (p.col > maxC) maxC = p.col
    }
    return minR === Infinity ? 'A1:A1' : `${colL(minC)}${minR + 1}:${colL(maxC)}${maxR + 1}`
  }
  const expectRowSpans = (cells) => {
    const m = new Map()
    for (const c of cells) {
      const p = ref25(c.ref)
      if (!p || p.row < 0 || p.col < 0) continue
      const e = m.get(p.row)
      if (e) { if (p.col < e.min) e.min = p.col; if (p.col > e.max) e.max = p.col }
      else m.set(p.row, { min: p.col, max: p.col })
    }
    return m
  }

  const model = {
    version: 1,
    sheets: [
      { name: '概览', cells: [mkCell25('B7', 6, 1, '发条'), mkCell25('D18', 17, 3, '尾'), mkCell25('B9', 8, 1, '中')], maxRow: 17, maxCol: 3 },
      { name: '能力矩阵', cells: [mkCell25('B2', 1, 1, 't'), mkCell25('F17', 16, 5, 'x'), mkCell25('C5', 4, 2, 'h'), mkCell25('F6', 5, 5, 'e')], maxRow: 16, maxCol: 5 },
      { name: '空表', cells: [], maxRow: 0, maxCol: 0 },
    ],
  }
  const buf = await sheetToXlsx(model)
  const zip = await JSZip.loadAsync(buf)
  const audit = async (z) => {
    const problems = []
    for (let i = 0; i < model.sheets.length; i++) {
      const f = z.file(`xl/worksheets/sheet${i + 1}.xml`)
      if (!f) { problems.push(`sheet${i + 1}: part missing`); continue }
      const xml = await f.async('string')
      const dimM = /<dimension ref="([^"]*)"\/>/.exec(xml)
      if (!dimM) problems.push(`sheet${i + 1}: missing <dimension ref>`)
      else {
        const exp = expectDim(model.sheets[i].cells)
        if (dimM[1] !== exp) problems.push(`sheet${i + 1}: dimension ${dimM[1]} != expected ${exp}`)
      }
      if (!/<sheetViews>/.test(xml)) problems.push(`sheet${i + 1}: missing <sheetViews>`)
      if (!/<sheetFormatPr /.test(xml)) problems.push(`sheet${i + 1}: missing <sheetFormatPr>`)
      if (!/<sheetPr>/.test(xml)) problems.push(`sheet${i + 1}: missing <sheetPr>`)
      const hIdx = xml.indexOf('<sheetPr>')
      const sdIdx = xml.indexOf('<sheetData>')
      if (!(hIdx !== -1 && sdIdx !== -1 && hIdx < sdIdx)) problems.push(`sheet${i + 1}: sheetPr not before sheetData`)
      const rows = [...xml.matchAll(/<row r="(\d+)"([^>]*)>/g)]
      const expectedRows = expectRowSpans(model.sheets[i].cells)
      for (const m of rows) {
        const rowIdx = parseInt(m[1], 10) - 1
        const sm = / spans="(\d+):(\d+)"/.exec(' ' + m[2])
        if (!sm) { problems.push(`sheet${i + 1}: row ${m[1]} missing spans`); continue }
        const exp = expectedRows.get(rowIdx)
        if (exp && (parseInt(sm[1], 10) !== exp.min + 1 || parseInt(sm[2], 10) !== exp.max + 1)) {
          problems.push(`sheet${i + 1}: row ${m[1]} spans ${sm[1]}:${sm[2]} != expected ${exp.min + 1}:${exp.max + 1}`)
        }
      }
    }
    return problems
  }
  const problems = await audit(zip)
  assert(problems.length === 0, '25 header gate passes: ' + (problems.length ? problems.join('; ') : 'dimension/spans/views/formatPr all correct'))

  // mutation: strip <dimension> from every worksheet -> gate must turn red
  const mut = await JSZip.loadAsync(buf)
  for (let i = 0; i < model.sheets.length; i++) {
    const f = `xl/worksheets/sheet${i + 1}.xml`
    const xml = await mut.file(f).async('string')
    mut.file(f, xml.replace(/<dimension ref="[^"]*"\/>/, ''))
  }
  const mutBuf = Buffer.from(await mut.generateAsync({ type: 'nodebuffer' }))
  const mutZip = await JSZip.loadAsync(mutBuf)
  const mutProblems = await audit(mutZip)
  assert(mutProblems.length > 0 && mutProblems.some((p) => p.includes('missing <dimension ref>')), `25 mutation (strip dimension) turns gate red: ${mutProblems.join('; ')}`)
}

// 26. FILLED-CELL CONTRAST: a cell with a fill but no explicit font colour gets a contrast font colour
// on export (dark fill → light text #F9FAFB, light fill → dark text #111827), mirroring the renderer's
// `readableTextColor` (WCAG relative luminance, threshold lum > 0.5). Explicit font colours are never
// overridden; cells with no resolvable fill colour (no fill / theme / gradient) are left untouched.
{
  const JSZip = (await import('jszip')).default
  const mk = (ref, row, col, v, style) => ({ ref, row, col, value: { t: 's', v }, style })
  const model26 = {
    version: 1,
    sheets: [{
      name: 'C',
      cells: [
        mk('A1', 0, 0, 'dark', { fill: { pattern: 'solid', fgColor: '#0F1729', bgColor: '#0F1729' }, font: { size: 11, name: 'Arial' } }),
        mk('B1', 0, 1, 'light', { fill: { pattern: 'solid', fgColor: '#F4F7FB', bgColor: '#F4F7FB' }, font: { size: 11, name: 'Arial' } }),
        mk('C1', 0, 2, 'explicit', { fill: { pattern: 'solid', fgColor: '#0F1729' }, font: { size: 11, name: 'Arial', color: '#D32F2F' } }),
        mk('D1', 0, 3, 'nofill', { font: { size: 11, name: 'Arial' } }),
      ],
      maxRow: 0, maxCol: 3,
    }],
  }
  const buf26 = await sheetToXlsx(model26)
  const p26 = tmpXlsx(buf26, 'contrast.xlsx')
  const m26 = await parseSheet(p26)
  const byRef26 = Object.fromEntries(m26.sheets[0].cells.map(c => [c.ref, c]))
  assert(byRef26['A1'] && byRef26['A1'].style && byRef26['A1'].style.font && byRef26['A1'].style.font.color === '#F9FAFB', '26 dark fill → light text #F9FAFB')
  assert(byRef26['B1'] && byRef26['B1'].style && byRef26['B1'].style.font && byRef26['B1'].style.font.color === '#111827', '26 light fill → dark text #111827')
  assert(byRef26['C1'] && byRef26['C1'].style && byRef26['C1'].style.font && byRef26['C1'].style.font.color === '#D32F2F', '26 explicit font colour preserved (not overridden)')
  assert(!byRef26['D1'].style || !byRef26['D1'].style.font || byRef26['D1'].style.font.color === undefined, '26 no-fill cell left untouched')
  // XML-level: the contrast colours appear as AARRGGBB in the exported styles.xml
  const sx26 = await stylesOf(buf26)
  assert(/<color rgb="FFF9FAFB"\/>/.test(sx26), '26 styles.xml carries light font colour FFF9FAFB')
  assert(/<color rgb="FF111827"\/>/.test(sx26), '26 styles.xml carries dark font colour FF111827')
  assert(/<color rgb="FFD32F2F"\/>/.test(sx26), '26 styles.xml carries the author\'s explicit D32F2F unchanged')

  // Mutation test: strip the contrast <color> from styles.xml (as if the fix were absent) → the gate
  // that asserts the dark cell reads back light must turn red (font.color falls back to undefined).
  const zip26 = await JSZip.loadAsync(buf26)
  const stripped26 = (await zip26.file('xl/styles.xml').async('string'))
    .replace(/<color rgb="FFF9FAFB"\/>/g, '')
    .replace(/<color rgb="FF111827"\/>/g, '')
  zip26.file('xl/styles.xml', stripped26)
  const broken26 = Buffer.from(await zip26.generateAsync({ type: 'nodebuffer' }))
  const mBroken26 = await parseSheet(tmpXlsx(broken26, 'contrast-broken.xlsx'))
  const byRefBroken26 = Object.fromEntries(mBroken26.sheets[0].cells.map(c => [c.ref, c]))
  assert(!(byRefBroken26['A1'] && byRefBroken26['A1'].style && byRefBroken26['A1'].style.font && byRefBroken26['A1'].style.font.color === '#F9FAFB'), '26 mutation (strip contrast colour) turns the gate red: dark cell no longer light text')
}

// 27. MULTI-SHEET STYLE ISOLATION: cells at the same (row,col) in different sheets keep their own
// style (round9-C: the styleIdxOf key was row:col-only, so a cell in one sheet stole the style of the
// same-position cell in another sheet).
{
  const model27 = {
    version: 1,
    sheets: [
      { name: 'S1', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'red' }, style: { font: { color: '#FF0000' } } }], maxRow: 0, maxCol: 0 },
      { name: 'S2', cells: [{ ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'blue' }, style: { font: { color: '#0000FF' } } }], maxRow: 0, maxCol: 0 },
    ],
  }
  const buf27 = await sheetToXlsx(model27)
  const m27 = await parseSheet(tmpXlsx(buf27, 'multi-style.xlsx'))
  const s1 = Object.fromEntries(m27.sheets[0].cells.map(c => [c.ref, c]))
  const s2 = Object.fromEntries(m27.sheets[1].cells.map(c => [c.ref, c]))
  assert(s1['A1'] && s1['A1'].style && s1['A1'].style.font && s1['A1'].style.font.color === '#FF0000', '27 sheet1 A1 keeps its red font')
  assert(s2['A1'] && s2['A1'].style && s2['A1'].style.font && s2['A1'].style.font.color === '#0000FF', '27 sheet2 A1 keeps its blue font (no cross-sheet contamination)')
}

// 28. F6 frozen panes round-trip: writer emits <pane ... state="frozen"/> for frozenRows/frozenCols and
// parseSheet reads it back; mutation (strip the pane) loses the freeze -> gate red.
{
  const JSZip = (await import('jszip')).default
  const rowsOnly = { version: 1, sheets: [{ name: 'PF', cells: [mkCell('A1', 0, 0, { t: 's', v: 'x' })], maxRow: 0, maxCol: 0, frozenCols: 0, frozenRows: 1 }] }
  const buf28a = await sheetToXlsx(rowsOnly)
  const z28a = await JSZip.loadAsync(buf28a)
  const sx28a = await z28a.file('xl/worksheets/sheet1.xml').async('string')
  assert(/<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/.test(sx28a), '28a rows-only freeze written as ySplit pane without xSplit')
  const m28a = await parseSheet(tmpXlsx(buf28a, 'pane-rows.xlsx'))
  assert(m28a.sheets[0].frozenRows === 1 && m28a.sheets[0].frozenCols === 0, `28a rows-only freeze survives round-trip got ${JSON.stringify({ frozenRows: m28a.sheets[0].frozenRows, frozenCols: m28a.sheets[0].frozenCols })}`)

  const both = { version: 1, sheets: [{ name: 'PB', cells: [mkCell('A1', 0, 0, { t: 's', v: 'x' })], maxRow: 0, maxCol: 0, frozenCols: 1, frozenRows: 2 }] }
  const buf28b = await sheetToXlsx(both)
  const z28b = await JSZip.loadAsync(buf28b)
  const sx28b = await z28b.file('xl/worksheets/sheet1.xml').async('string')
  assert(/<pane xSplit="1" ySplit="2" topLeftCell="B3" activePane="bottomRight" state="frozen"\/>/.test(sx28b), '28b both-axis freeze written with xSplit+ySplit')
  const m28b = await parseSheet(tmpXlsx(buf28b, 'pane-both.xlsx'))
  assert(m28b.sheets[0].frozenRows === 2 && m28b.sheets[0].frozenCols === 1, `28b both-axis freeze survives round-trip got ${JSON.stringify({ frozenRows: m28b.sheets[0].frozenRows, frozenCols: m28b.sheets[0].frozenCols })}`)

  // mutation: strip the <pane .../> from the exported sheet (as if the writer leg were absent) -> re-import unfreezes
  z28a.file('xl/worksheets/sheet1.xml', sx28a.replace(/<pane [^>]*\/>/, ''))
  const m28aMut = await parseSheet(tmpXlsx(Buffer.from(await z28a.generateAsync({ type: 'nodebuffer' })), 'pane-mut.xlsx'))
  assert(m28aMut.sheets[0].frozenRows === undefined && m28aMut.sheets[0].frozenCols === undefined, '28 mutation (strip pane) un-freezes on re-import -> proves 28a gate is live')
}

// 29. F7 hidden sheet round-trip: hidden:true -> workbook.xml state="hidden" -> parseSheet keeps it;
// mutation (strip state) unhides -> gate red.
{
  const JSZip = (await import('jszip')).default
  const model29 = { version: 1, sheets: [
    { name: 'V', cells: [mkCell('A1', 0, 0, { t: 's', v: 'v' })], maxRow: 0, maxCol: 0 },
    { name: 'H', cells: [mkCell('A1', 0, 0, { t: 's', v: 'h' })], maxRow: 0, maxCol: 0, hidden: true },
  ] }
  const buf29 = await sheetToXlsx(model29)
  const z29 = await JSZip.loadAsync(buf29)
  const wb29 = await z29.file('xl/workbook.xml').async('string')
  assert(/<sheet name="H" sheetId="2" state="hidden" r:id="rId2"\/>/.test(wb29), `29 hidden sheet written with state="hidden" got ${wb29}`)
  assert(/<sheet name="V" sheetId="1" r:id="rId1"\/>/.test(wb29), '29 visible sheet written without state attr')
  const m29 = await parseSheet(tmpXlsx(buf29, 'hidden-rt.xlsx'))
  assert(m29.sheets[1].hidden === true, '29 hidden flag survives round-trip')
  assert(!m29.sheets[0].hidden, '29 visible sheet stays visible')

  // mutation: drop state="hidden" from workbook.xml -> re-import shows it visible -> gate red
  z29.file('xl/workbook.xml', wb29.replace(' state="hidden"', ''))
  const mMut29 = await parseSheet(tmpXlsx(Buffer.from(await z29.generateAsync({ type: 'nodebuffer' })), 'hidden-mut.xlsx'))
  assert(mMut29.sheets[1].hidden !== true, '29 mutation (strip state) unhides on re-import -> proves 29 gate is live')
}

// 30. F8 protection and array/shared formula metadata round-trip.
{
  const model = { version: 1, sheets: [{ name: 'Protected', protected: true, cells: [
    { ...mkCell('A2', 1, 0, { t: 'n', v: 2 }), formula: '=A1:A3*2', formulaType: 'array', formulaRef: 'A2:A3' },
    { ...mkCell('B1', 0, 1, { t: 'n', v: 4 }), formula: '=SUM(A1:A3)', formulaType: 'shared', formulaRef: 'B1:B2' },
    { ...mkCell('B2', 1, 1, { t: 'n', v: 4 }), formulaType: 'shared', formulaRef: 'B1:B2' },
  ], maxRow: 1, maxCol: 1 }] }
  const JSZip = (await import('jszip')).default
  const buf = await sheetToXlsx(model)
  const z = await JSZip.loadAsync(buf)
  const xml = await z.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes('<sheetProtection sheet="1" objects="1" scenarios="1"/>'), '30 protection emitted')
  assert(xml.includes('<f t="array" ref="A2:A3">A1:A3*2</f>'), '30 array formula metadata emitted')
  assert(xml.includes('<f t="shared" si="0" ref="B1:B2">SUM(A1:A3)</f>'), '30 shared master emitted')
  assert(xml.includes('<f t="shared" si="0"/>'), '30 shared follower emitted')
  const read = await parseSheet(tmpXlsx(buf, 'formula-protection-rt.xlsx'))
  const cells = read.sheets[0].cells
  assert(read.sheets[0].protected === true, '30 protected round-trip')
  assert(cells.find(c => c.ref === 'A2')?.formulaType === 'array' && cells.find(c => c.ref === 'A2')?.formulaRef === 'A2:A3', '30 array round-trip')
  assert(cells.find(c => c.ref === 'B2')?.formulaType === 'shared' && cells.find(c => c.ref === 'B2')?.formulaRef === 'B1:B2', `30 shared follower round-trip got ${JSON.stringify(cells.find(c => c.ref === 'B2'))}`)
}

// 31. CT_Worksheet ELEMENT ORDER (D2): header -> cols -> sheetData -> sheetProtection -> mergeCells.
// Excel refuses a worksheet whose <sheetProtection> precedes <sheetData> (measured on the real export:
// sheetFormatPr@341, sheetProtection@396, sheetData@450 before the fix).
{
  const JSZip = (await import('jszip')).default
  const model = { version: 1, sheets: [{ name: 'Protected', protected: true, cells: [
    mkCell('A1', 0, 0, { t: 's', v: 'x' }),
    mkCell('B2', 1, 1, { t: 's', v: 'y' }),
  ], maxRow: 1, maxCol: 1, colWidths: { 0: 11 }, merges: [{ r1: 0, c1: 0, r2: 0, c2: 1 }] }] }
  const buf = await sheetToXlsx(model)
  const xml = await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
  const sdIdx = xml.indexOf('<sheetData')
  const sdCloseIdx = xml.indexOf('</sheetData>')
  const spIdx = xml.indexOf('<sheetProtection')
  const colsIdx = xml.indexOf('<cols>')
  const mcIdx = xml.indexOf('<mergeCells')
  assert(sdIdx !== -1 && spIdx !== -1 && sdIdx < spIdx, `31a <sheetData> before <sheetProtection> (got sheetData@${sdIdx} sheetProtection@${spIdx})`)
  assert(sdCloseIdx !== -1 && spIdx !== -1 && sdCloseIdx < spIdx, `31a </sheetData> before <sheetProtection> (got /sheetData@${sdCloseIdx} sheetProtection@${spIdx})`)
  assert(spIdx < mcIdx, `31a sheetProtection before mergeCells (got sheetProtection@${spIdx} mergeCells@${mcIdx})`)
  assert(colsIdx !== -1 && colsIdx < sdIdx, `31a cols before sheetData (got cols@${colsIdx} sheetData@${sdIdx})`)
  assert((xml.match(/<sheetProtection/g) || []).length === 1, '31a exactly one sheetProtection element')
  assert(xml.includes('<sheetProtection sheet="1" objects="1" scenarios="1"/>'), '31a protection attributes unchanged (sheet/objects/scenarios)')
  assert(xml.includes('<mergeCell ref="A1:B1"/>'), '31a merged rect still emitted alongside protection')
  assert(await parsesXml(xml, 'worksheet'), '31a protected worksheet still parses as <worksheet>')
}
// 31b. an UNPROTECTED sheet emits no sheetProtection at all
{
  const JSZip = (await import('jszip')).default
  const model = { version: 1, sheets: [{ name: 'Open', cells: [mkCell('A1', 0, 0, { t: 's', v: 'x' })], maxRow: 0, maxCol: 0 }] }
  const buf = await sheetToXlsx(model)
  const xml = await (await JSZip.loadAsync(buf)).file('xl/worksheets/sheet1.xml').async('string')
  assert(!xml.includes('<sheetProtection'), '31b unprotected sheet emits no sheetProtection')
}

console.log('xlsxOoxml.selfcheck: all passed')
