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

console.log('xlsxOoxml.selfcheck: all passed')
