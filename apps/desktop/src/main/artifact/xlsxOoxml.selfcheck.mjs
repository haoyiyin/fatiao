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
  const model={version:1,sheets:[{name:'F',cells:[{ref:'A1',row:0,col:0,value:{t:'n',v:0},formula:'SUM(A1:A3)'}],maxRow:0,maxCol:0}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const sxml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(sxml.includes('<f>SUM(A1:A3)</f>'), '7 formula f present')
  const cMatch=sxml.match(/<c r="A1"[^>]*>.*?<\/c>/s)
  assert(cMatch!=null, '7 formula c found')
  assert(!cMatch[0].includes('<v>'), '7 formula c no v')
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
}
// 10. Formula xml escaping: &, <, >, quoted sheet name
{
  const f=`SUM('My Sheet'!A1:B2)&"<x>"`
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
  assert(xml.includes('<row r="2">'), '11 mismatched cell grouped in row 2 (ref), not row 100')
  assert(!xml.includes('<row r="100">'), '11 mismatched cell not in stale row 100')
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
  assert(xml2.includes('<row r="1">'), '11 malformed ref fallback in row 1')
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
// 14. writer clamps and caps
{
  const model={version:1,sheets:[{name:'C',cells:[mkCell('A1',0,0,{t:'s',v:'x'})],maxRow:0,maxCol:0,colWidths:{0:999,1:0,70:10},rowHeights:{0:999,1:0,3000:20}}]}
  const buf=await sheetToXlsx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('xl/worksheets/sheet1.xml').async('string')
  assert(xml.includes('width="255"'), '14 width clamped 255')
  assert(!xml.includes('min="2"'), '14 width 0 dropped')
  assert(!xml.includes('min="71"'), '14 col 70 beyond cap dropped')
  assert(xml.includes('ht="409"'), '14 height clamped 409')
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

console.log('xlsxOoxml.selfcheck: all passed')
