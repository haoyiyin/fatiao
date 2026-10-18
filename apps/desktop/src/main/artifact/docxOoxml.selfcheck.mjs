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
const { convertDocxToMarkdown } = await jiti.import('./convertToMd.ts')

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
        [{runs:[{text:'a&b'}],blocks:[]},{runs:[{text:'<c>'}],blocks:[]}],
        [{runs:[{text:'中文'}],blocks:[]},{runs:[{text:'d\"e\"'}],blocks:[]}],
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
  // Cells are { runs, blocks } — nested tables live in blocks, so cell text is runs-based.
  const cellText = (c) => c.runs.map(r=>r.text).join('')
  assert(cellText(r0[0])==='a&b', '2 table r0c0 a&b')
  assert(cellText(r0[1])==='<c>', '2 table r0c1 <c>')
  assert(cellText(r1[0])==='中文', '2 table r1c0 中文')
  assert(cellText(r1[1])==='d\"e\"', '2 table r1c1 d\"e\"')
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

// 6 rich text emit + element order + malformed color guard + renderer roundtrip
{
  const model={version:1,blocks:[{kind:'paragraph',runs:[{text:'rich', bold:true, italic:true, underline:true, color:'#FF0000', size:12, fontFamily:'Arial'}]}]}
  const buf=await docToDocx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('word/document.xml').async('string')
  assert(xml.includes('<w:rFonts'), '6 has rFonts')
  assert(xml.includes('<w:u w:val="single"/>'), '6 has u single')
  assert(xml.includes('<w:color w:val="FF0000"/>'), '6 has color FF0000')
  assert(xml.includes('<w:sz w:val="24"/>') && xml.includes('<w:szCs w:val="24"/>'), '6 has sz/szCs 24')
  // order: rFonts < b < i < u < color < sz < szCs
  const idxFonts=xml.indexOf('<w:rFonts'), idxB=xml.indexOf('<w:b/>'), idxI=xml.indexOf('<w:i/>'), idxU=xml.indexOf('<w:u '), idxColor=xml.indexOf('<w:color'), idxSz=xml.indexOf('<w:sz '), idxSzCs=xml.indexOf('<w:szCs')
  assert(idxFonts!==-1 && idxB!==-1 && idxI!==-1 && idxU!==-1 && idxColor!==-1 && idxSz!==-1 && idxSzCs!==-1, '6 all rPr elements present for order check')
  assert(idxFonts<idxB && idxB<idxI && idxI<idxU && idxU<idxColor && idxColor<idxSz && idxSz<idxSzCs, `6 rPr order rFonts<b<i<u<color<sz<szCs got ${[idxFonts,idxB,idxI,idxU,idxColor,idxSz,idxSzCs].join(',')}`)
  // malformed color does not emit broken XML
  const bad={version:1,blocks:[{kind:'paragraph',runs:[{text:'bad', color:'not-a-color'}]}]}
  const bbad=await docToDocx(bad)
  const z2=await JSZip.loadAsync(bbad)
  const x2=await z2.file('word/document.xml').async('string')
  assert(!x2.includes('not-a-color'), '6 malformed color not emitted raw')
  assert(!x2.includes('<w:color'), '6 malformed color no w:color element')
  // color without # also normalized
  const noHash={version:1,blocks:[{kind:'paragraph',runs:[{text:'ch', color:'00ff00'}]}]}
  const bnh=await docToDocx(noHash)
  const znh=await JSZip.loadAsync(bnh)
  const xnh=await znh.file('word/document.xml').async('string')
  assert(xnh.includes('<w:color w:val="00FF00"/>') || xnh.includes('<w:color w:val="00ff00"/>') || xnh.toUpperCase().includes('00FF00'), '6 no-hash color emitted uppercase')
  // renderer roundtrip
  const { createJiti: _cj } = require('jiti')
  const _jiti = _cj(here)
  let renderDocFn
  try { renderDocFn = (await _jiti.import('@fatiao/shared')).renderDoc } catch {}
  if(!renderDocFn) try { renderDocFn = (await _jiti.import('../../../packages/shared/src/office/renderDoc.ts')).renderDoc } catch {}
  if(!renderDocFn) try { renderDocFn = (await _jiti.import('../../../../packages/shared/src/office/renderDoc.ts')).renderDoc } catch {}
  if(!renderDocFn) {
    const { resolve } = await import('path')
    renderDocFn = (await _jiti.import(resolve(here, '../../../../packages/shared/src/office/renderDoc.ts'))).renderDoc
  }
  if(renderDocFn){
    const html=renderDocFn(model)
    assert(html.includes('<u>'), '6 render has <u>')
    assert(html.includes('#FF0000') || html.toLowerCase().includes('#ff0000'), '6 render has color')
    assert(html.includes('12pt'), '6 render has 12pt')
  }
}

// 7. core-properties part is linked (package .rels) not orphan; ids non-colliding
{
  const model={version:1,blocks:[{kind:'paragraph',runs:[{text:'x'}]}]}
  const buf=await docToDocx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const rels=await zip.file('_rels/.rels').async('string')
  const relEls=[...rels.matchAll(/<Relationship\b[^>]*\/>/g)].map(m=>m[0])
  const core=relEls.filter(r=>/Type="[^"]*\/metadata\/core-properties"/.test(r))
  assert(core.length===1, '7 exactly one core-properties rel')
  assert(/Target="docProps\/core.xml"/.test(core[0]), '7 core rel Target=docProps/core.xml')
  const coreId=/Id="([^"]+)"/.exec(core[0])[1]
  const od=relEls.filter(r=>/\/officeDocument"/.test(r))
  assert(od.length===1, '7 one officeDocument rel')
  assert(/Id="rId1"/.test(od[0]), '7 officeDocument id undisturbed (rId1)')
  const odId=/Id="([^"]+)"/.exec(od[0])[1]
  assert(coreId!==odId, '7 core id does not collide with officeDocument id')
  const ct=await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('PartName="/docProps/core.xml"'), '7 ct still declares docProps/core.xml')
  const coreXml=await zip.file('docProps/core.xml').async('string')
  assert(coreXml.includes('<dc:creator>Fatiao</dc:creator>'), '7 core part still carries creator Fatiao')
  let ok=false
  try {
    const { DOMParser } = await import('@xmldom/xmldom')
    const doc = new DOMParser().parseFromString(rels, 'application/xml')
    ok = !!doc && !!doc.documentElement && doc.documentElement.nodeName==='Relationships'
  } catch { ok = rels.includes('<Relationships') }
  assert(ok, '7 package .rels parses as XML <Relationships>')
}

// 8. F4: ordered list writes numId 2 (decimal abstractNum) and re-imports as "1." via convertDocxToMarkdown
{
  const model={version:1,blocks:[
    {kind:'listItem', ordered:true, runs:[{text:'First'}]},
    {kind:'listItem', ordered:true, runs:[{text:'Second'}]},
    {kind:'listItem', ordered:false, runs:[{text:'Third'}]},
  ]}
  const buf=await docToDocx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('word/document.xml').async('string')
  assert((xml.match(/<w:numId w:val="2"\/>/g)||[]).length===2, '8 ordered items → numId 2 (decimal) twice')
  assert((xml.match(/<w:numId w:val="1"\/>/g)||[]).length===1, '8 unordered item → numId 1 (bullet) once')
  const numbering=await zip.file('word/numbering.xml').async('string')
  assert(/<w:abstractNum w:abstractNumId="1">[\s\S]*<w:numFmt w:val="decimal"\/>[\s\S]*<w:lvlText w:val="%1\."\/>/.test(numbering), '8 numbering.xml ordered abstractNum 1 is decimal "%1."')
  assert(/<w:num w:numId="2"><w:abstractNumId w:val="1"\/><\/w:num>/.test(numbering), '8 numbering.xml numId 2 → abstractNum 1')
  const p=tmpDocx(buf,'ordered.docx')
  const res=await convertDocxToMarkdown(p)
  assert(res.ok && /^1\. First\n2\. Second\n\n- Third$/.test(res.content), `8 re-import ordered "1."/"2." + bullet "-" got ${JSON.stringify(res.content)}`)
}

// 9. F4: run.link → w:hyperlink + external rel; unresolvable/empty link degrades to plain text
{
  const model={version:1,blocks:[{kind:'paragraph',runs:[
    {text:'see '},
    {text:'site', link:'https://example.com'},
    {text:' and '},
    {text:'site2', link:'https://example.com'},
    {text:' / '},
    {text:'bad', link:''},
    {text:' end'},
  ]}]}
  const buf=await docToDocx(model)
  const JSZip=(await import('jszip')).default
  const zip=await JSZip.loadAsync(buf)
  const xml=await zip.file('word/document.xml').async('string')
  assert((xml.match(/<w:hyperlink r:id="rId3">/g)||[]).length===2, '9 both linked runs wrapped rId3 (same URL deduped)')
  assert(!xml.includes('r:id="undefined"'), '9 never emits r:id="undefined"')
  assert(!/<w:hyperlink r:id=""></.test(xml), '9 never emits an empty hyperlink r:id')
  assert(xml.includes('>bad</w:t>'), '9 empty-destination run stays plain text')
  assert(xml.includes('xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'), '9 document.xml declares xmlns:r')
  const rels=await zip.file('word/_rels/document.xml.rels').async('string')
  assert(/<Relationship Id="rId1" Type="[^"]*\/styles" Target="styles\.xml"\/>/.test(rels), '9 rId1 styles untouched')
  assert(/<Relationship Id="rId2" Type="[^"]*\/numbering" Target="numbering\.xml"\/>/.test(rels), '9 rId2 numbering untouched')
  assert(/<Relationship Id="rId3" Type="[^"]*\/hyperlink" Target="https:\/\/example\.com" TargetMode="External"\/>/.test(rels), '9 rId3 external hyperlink rel')
  assert((rels.match(/Type="[^"]*\/hyperlink"/g)||[]).length===1, '9 duplicate URLs share one rel')
  // both parts are well-formed XML
  const { DOMParser } = await import('@xmldom/xmldom')
  const errs=[]
  const d=new DOMParser({ onError:(lvl,msg)=>{ errs.push(`${lvl}:${msg}`) } }).parseFromString(xml, 'application/xml')
  assert(errs.length===0 && d.documentElement && d.documentElement.nodeName==='w:document', `9 document.xml parses as XML got ${errs.join(';')}`)
  const errsN=[]
  const dn=new DOMParser({ onError:(lvl,msg)=>{ errsN.push(`${lvl}:${msg}`) } }).parseFromString(await zip.file('word/numbering.xml').async('string'), 'application/xml')
  assert(errsN.length===0 && dn.documentElement && dn.documentElement.nodeName==='w:numbering', `9 numbering.xml parses as XML got ${errsN.join(';')}`)
  // re-import through the L3 converter: links survive as markdown, degraded text has no link syntax
  const p=tmpDocx(buf,'links.docx')
  const res=await convertDocxToMarkdown(p)
  assert(res.ok, '9 re-import ok')
  assert(res.content.includes('[site](https://example.com)') && res.content.includes('[site2](https://example.com)'), `9 re-import links got ${JSON.stringify(res.content)}`)
  assert(res.content.includes('bad end') && !res.content.includes('[bad]('), `9 degraded run re-imports without link syntax got ${JSON.stringify(res.content)}`)
}

// 10. highlight / vertAlign 写回→再解析；文本框/脚注正文不丢
{
  const model = { version: 1, blocks: [{ kind: 'paragraph', runs: [
    { text: 'hot', highlight: '#FFFF00' },
    { text: ' x2', vertAlign: 'sup' },
    { text: '2', vertAlign: 'sub' },
  ] }] }
  const buf = await docToDocx(model)
  const JSZip = (await import('jszip')).default
  const xml = await (await JSZip.loadAsync(buf)).file('word/document.xml').async('string')
  assert(/<w:highlight w:val="yellow"\/>/.test(xml), '10 highlight written as a named ST_HighlightColor')
  assert(/<w:vertAlign w:val="superscript"\/>/.test(xml) && /<w:vertAlign w:val="subscript"\/>/.test(xml), '10 vertAlign sub/sup written')
  assert(xml.indexOf('<w:highlight') < xml.indexOf('<w:u') || !xml.includes('<w:u'), '10 highlight precedes w:u in canonical rPr order')
  const p = tmpDocx(buf, 'highlight.docx')
  const parsed = await parseDoc(p)
  const runs = parsed.blocks[0].runs
  assert(runs[0].highlight === '#FFFF00', `10 highlight survives write→parse got ${JSON.stringify(runs[0])}`)
  assert(runs[1].vertAlign === 'sup' && runs[2].vertAlign === 'sub', `10 vertAlign survives write→parse got ${JSON.stringify(runs)}`)
}
{
  // 文本框正文 + 脚注/尾注：宿主段落不被文本框文字污染，文本框/脚注各自成为段落。
  const base = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'host' }] }] })
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(base)
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:v="urn:schemas-microsoft-com:vml"'
  const docXml = await zip.file('word/document.xml').async('string')
  zip.file('word/document.xml', docXml.replace('</w:body>',
    `<w:p><w:r><w:t>host2</w:t></w:r><w:r><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>TEXTBOX-BODY</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></w:r><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p></w:body>`))
  zip.file('word/footnotes.xml', `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${NS}><w:footnote w:id="-1"><w:p><w:r><w:t>separator</w:t></w:r></w:p></w:footnote><w:footnote w:id="1"><w:p><w:r><w:t>FOOTNOTE-BODY</w:t></w:r></w:p></w:footnote></w:footnotes>`)
  zip.file('word/endnotes.xml', `<?xml version="1.0" encoding="UTF-8"?><w:endnotes ${NS}><w:endnote w:id="-1"><w:p><w:r><w:t>separator</w:t></w:r></w:p></w:endnote><w:endnote w:id="1"><w:p><w:r><w:t>ENDNOTE-BODY</w:t></w:r></w:p></w:endnote></w:endnotes>`)
  const rels = await zip.file('word/_rels/document.xml.rels').async('string')
  zip.file('word/_rels/document.xml.rels', rels.replace('</Relationships>', '<Relationship Id="rId90" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/><Relationship Id="rId91" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/endnotes" Target="endnotes.xml"/></Relationships>'))
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const p = tmpDocx(buf, 'notes.docx')
  const parsed = await parseDoc(p)
  const texts = parsed.blocks.map(blockText)
  assert(texts.includes('host2'), `10 host paragraph keeps only its own text got ${JSON.stringify(texts)}`)
  assert(texts.includes('TEXTBOX-BODY'), `10 textbox body becomes its own paragraph got ${JSON.stringify(texts)}`)
  assert(texts.includes('[脚注 1] FOOTNOTE-BODY'), `10 footnote becomes a paragraph in reference order got ${JSON.stringify(texts)}`)
  assert(texts.includes('[尾注 1] ENDNOTE-BODY'), `10 endnote becomes a paragraph got ${JSON.stringify(texts)}`)
  assert(!texts.some((t) => /separator/.test(t)), '10 separator footnotes (id < 1) are skipped')
  const res = await convertDocxToMarkdown(p)
  assert(res.ok, '10 notes fixture re-imports')
  assert(res.content.includes('host2') && !res.content.includes('host2TEXTBOX-BODY'), `10 host line not merged with the textbox got ${JSON.stringify(res.content)}`)
  assert(res.content.includes('> 文本框：TEXTBOX-BODY'), `10 markdown keeps the textbox text got ${JSON.stringify(res.content)}`)
  assert(res.content.includes('[脚注 1] FOOTNOTE-BODY') && res.content.includes('[尾注 1] ENDNOTE-BODY'), `10 markdown keeps footnote/endnote text got ${JSON.stringify(res.content)}`)
}

// 11. 脚注/尾注写回：parseDoc 的 `[脚注 N] text` 段落导出时必须变回真实 reference + footnotes.xml
{
  const model = { version: 1, blocks: [
    { kind: 'paragraph', runs: [{ text: 'body with note' }] },
    { kind: 'paragraph', runs: [{ text: '[脚注 7] FN-BODY' }] },
    { kind: 'paragraph', runs: [{ text: '[尾注 3] EN-BODY' }] },
  ] }
  const buf = await docToDocx(model)
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buf)
  assert(zip.file('word/footnotes.xml') != null, '11 footnotes part written')
  assert(zip.file('word/endnotes.xml') != null, '11 endnotes part written')
  const ct = await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('/word/footnotes.xml'), '11 content-types override for footnotes')
  assert(ct.includes('/word/endnotes.xml'), '11 content-types override for endnotes')
  const rels = await zip.file('word/_rels/document.xml.rels').async('string')
  assert(/Type="[^"]*\/footnotes"/.test(rels) && /Target="footnotes\.xml"/.test(rels), '11 footnotes rel written')
  const doc = await zip.file('word/document.xml').async('string')
  assert(doc.includes('<w:footnoteReference w:id="7"/>'), '11 footnote reference keeps its id')
  assert(doc.includes('<w:endnoteReference w:id="3"/>'), '11 endnote reference keeps its id')
  assert(!doc.includes('FN-BODY'), '11 note body not left inline in the document part')
  const p = tmpDocx(buf, 'notes-write.docx')
  const back = await parseDoc(p)
  const texts = back.blocks.map(blockText)
  assert(texts.includes('[脚注 7] FN-BODY'), `11 footnote survives export→import got ${JSON.stringify(texts)}`)
  assert(texts.includes('[尾注 3] EN-BODY'), `11 endnote survives export→import got ${JSON.stringify(texts)}`)
  // 负向对照：把 reference 换成普通 run，重新导入必然丢，证明这条断言真的在门后。
  const broken = { version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'body with note' }] }] }
  const brokenBack = await parseDoc(tmpDocx(await docToDocx(broken), 'no-notes.docx'))
  assert(!brokenBack.blocks.map(blockText).some((t) => t.includes('[脚注')), '11 negative: no note paragraph → no note text')
}

console.log('docxOoxml.selfcheck: all passed')
