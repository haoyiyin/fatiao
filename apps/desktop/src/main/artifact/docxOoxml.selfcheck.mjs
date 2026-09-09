/**
 * Run: cd apps/desktop && node src/main/artifact/docxOoxml.selfcheck.mjs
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
const { docToDocx } = await jiti.import('./docxOoxml.ts')
const { parseDoc } = await jiti.import('./parseDoc.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL', label); process.exit(1) }
  console.log('PASS', label)
}
function tmpDocx(buf, name='t.docx'){
  const dir = mkdtempSync(join(tmpdir(),'fatiao-docx-'))
  const p = join(dir, name)
  writeFileSync(p, buf)
  return p
}
function blockText(b){
  if(b.kind==='table') return b.rows.flat(2).map(r=>r.text).join('|')
  return (b.runs||[]).map(r=>r.text).join('')
}

// 1. Buffer openable zip with required entries
{
  const model={version:1,blocks:[{kind:'paragraph',runs:[{text:'hello'}]}]}
  const buf=await docToDocx(model)
  assert(Buffer.isBuffer(buf), '1 buffer')
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const need=['[Content_Types].xml','_rels/.rels','word/document.xml','word/_rels/document.xml.rels','word/styles.xml','word/numbering.xml','docProps/core.xml']
  for(const e of need) assert(zip.file(e)!=null, '1 has '+e)
  const ct=await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('word/document.xml'), '1 ct has document.xml')
  assert(ct.includes('word/numbering.xml'), '1 ct has numbering.xml')
  const rels=await zip.file('word/_rels/document.xml.rels').async('string')
  assert(rels.includes('numbering.xml'), '1 rels has numbering')
}

// 2. Roundtrip: paragraph + heading + listItem + table (中文 + special chars)
{
  const model={
    version:1,
    blocks:[
      {kind:'paragraph', runs:[{text:'你好 world'},{text:' bold', bold:true}]},
      {kind:'heading', level:2, runs:[{text:'标题 <test> & \"quote\"'}]},
      {kind:'listItem', ordered:false, level:0, runs:[{text:'item — bullet 中文'}]},
      {kind:'table', rows:[
        [[{text:'a&b'}],[{text:'<c>'}]],
        [[{text:'中文'}],[{text:'d\"e\"'}]],
      ]},
    ]
  }
  const buf=await docToDocx(model)
  const p=tmpDocx(buf,'rt.docx')
  const m=await parseDoc(p)
  assert(m!==null, '2 parse not null')
  assert(m.blocks.length===4, '2 blocks 4 got '+m.blocks.length)
  assert(m.blocks[0].kind==='paragraph', '2 b0 paragraph')
  assert(blockText(m.blocks[0])==='你好 world bold', '2 b0 text')
  // bold preserved?
  assert(m.blocks[0].runs.some(r=>r.bold), '2 b0 bold preserved')
  assert(m.blocks[1].kind==='heading' && m.blocks[1].level===2, '2 b1 heading level 2')
  assert(blockText(m.blocks[1])==='标题 <test> & \"quote\"', '2 b1 text')
  assert(m.blocks[2].kind==='listItem', '2 b2 listItem')
  assert(blockText(m.blocks[2])==='item — bullet 中文', '2 b2 text')
  assert(m.blocks[3].kind==='table', '2 b3 table')
  assert(m.blocks[3].rows.length===2 && m.blocks[3].rows[0].length===2, '2 b3 table shape 2x2')
  // table cell texts roundtrip
  const [r0,r1]=m.blocks[3].rows
  assert(r0[0][0].text==='a&b', '2 table r0c0 a&b')
  assert(r0[1][0].text==='<c>', '2 table r0c1 <c>')
  assert(r1[0][0].text==='中文', '2 table r1c0 中文')
  assert(r1[1][0].text==='d\"e\"', '2 table r1c1 d\"e\"')
}

// 3. XML escape: < & " roundtrip, raw XML escaped
{
  const raw='a <b> & \"q\" \''
  const model={version:1,blocks:[{kind:'paragraph',runs:[{text:raw}]}]}
  const buf=await docToDocx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('word/document.xml').async('string')
  assert(xml.includes('&lt;') && xml.includes('&amp;'), '3 xml escaped < &')
  assert(xml.includes('&quot;'), '3 xml escaped \"')
  assert(xml.includes('xml:space="preserve"'), '3 preserve attr')
  assert(xml.includes('<w:b/>')===false, '3 no bold leak')
  // with bold/italic runs: check rPr emission preserves roundtrip
  const m2={version:1,blocks:[{kind:'paragraph',runs:[{text:'hi <&>', bold:true, italic:true}]}]}
  const b2=await docToDocx(m2)
  const p2=tmpDocx(b2,'esc2.docx')
  const r2=await parseDoc(p2)
  assert(r2.blocks[0].runs[0].text==='hi <&>', '3 roundtrip special bold+italic text')
  assert(r2.blocks[0].runs[0].bold===true && r2.blocks[0].runs[0].italic===true, '3 roundtrip bold+italic flags')
  const p=tmpDocx(buf,'esc.docx')
  const m=await parseDoc(p)
  assert(m.blocks[0].runs[0].text===raw, '3 roundtrip raw text')
}

// 4. Empty blocks
{
  const m0={version:1,blocks:[]}
  const b0=await docToDocx(m0)
  const JSZip=(await import('jszip')).default
  const z0=await JSZip.loadAsync(b0)
  assert(z0.file('word/document.xml')!=null, '4 empty has document.xml')
  const p0=tmpDocx(b0,'empty.docx')
  const r0=await parseDoc(p0)
  assert(r0!==null && r0.blocks.length===0, '4 empty roundtrip 0 blocks')
}

// 5. Heading pStyle recognized
{
  const model={version:1,blocks:[
    {kind:'heading', level:1, runs:[{text:'H1 中文'}]},
    {kind:'heading', level:3, runs:[{text:'H3 test'}]},
  ]}
  const buf=await docToDocx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('word/document.xml').async('string')
  assert(xml.includes('Heading1') && xml.includes('Heading3'), '5 xml has Heading1/3 style')
  const p=tmpDocx(buf,'head.docx')
  const m=await parseDoc(p)
  assert(m.blocks[0].kind==='heading' && m.blocks[0].level===1, '5 h1 recognized')
  assert(m.blocks[1].kind==='heading' && m.blocks[1].level===3, '5 h3 recognized')
}

console.log('docxOoxml.selfcheck: all passed')
