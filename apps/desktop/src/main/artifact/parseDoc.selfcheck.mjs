/**
 * Run: cd /c/Users/example/fatiao-preview-fix/apps/desktop && node src/main/artifact/parseDoc.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { parseDoc } = await jiti.import('./parseDoc.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

function allTextOf(model) {
  if (!model || !Array.isArray(model.blocks)) return ''
  const parts = []
  for (const b of model.blocks) {
    if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row) for (const r of cell) parts.push(r.text)
    } else {
      for (const r of b.runs) parts.push(r.text)
    }
  }
  return parts.join('')
}

async function buildDocx({ paragraphs, tables, bodyExtra }) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
  let bodyXml = ''
  if (paragraphs) {
    for (const p of paragraphs) bodyXml += p
  }
  if (tables) {
    for (const t of tables) bodyXml += t
  }
  if (bodyExtra) bodyXml += bodyExtra
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`
  zip.file('word/document.xml', docXml)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pd-'))
  const p = join(dir, 'test.docx')
  writeFileSync(p, buf)
  return p
}

function escXml(s) {
  return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
}

// 1. Real file root cause (if exists)
{
  const realPath = 'C:/Users/example/AppData/Roaming/Fatiao/sessions/20260909102014/Fatiao_自我介绍.docx'
  if (!existsSync(realPath)) {
    console.log('SKIP: real file not found: ' + realPath)
  } else {
    const model = await parseDoc(realPath)
    assert(model != null, '1 real file parses non-null')
    assert(Array.isArray(model.blocks) && model.blocks.length > 0, '1 real file has blocks')
    const all = allTextOf(model)
    // The bug token list
    const badNeedles = ['w:', 'pBdr', 'w:ind', 'w:spacing', 'w:rPr', '&lt;w:']
    // Also check split fragments like "w:left" would be caught by "w:"
    for (const needle of badNeedles) {
      assert(!all.includes(needle), `1 no leak needle "${needle}" in allText (len ${all.length})`)
    }
    // also ensure at least some CJK text present (sanity)
    assert(all.length > 50, `1 real file allText len >50 got ${all.length}`)
    // 2 heading
    const hasHeading = model.blocks.some(b => b.kind === 'heading')
    assert(hasHeading, '2 real file has heading')
    // 3 table
    const hasTable = model.blocks.some(b => b.kind === 'table')
    assert(hasTable, '3 real file has table')
  }
}

// 4 bold / italic
{
  const p = `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>italic</w:t></w:r><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>both</w:t></w:r><w:r><w:rPr><w:b w:val="false"/></w:rPr><w:t>notbold</w:t></w:r></w:p>`
  const f = await buildDocx({ paragraphs: [p] })
  const m = await parseDoc(f)
  assert(m != null && m.blocks.length === 1, '4 bold/italic parse ok')
  const runs = m.blocks[0].runs
  // runs order: bold, italic, both, notbold
  assert(runs[0].text === 'bold' && runs[0].bold === true, '4 run bold true')
  assert(runs[1].text === 'italic' && runs[1].italic === true, '4 run italic true')
  assert(runs[2].text === 'both' && runs[2].bold === true && runs[2].italic === true, '4 run both true')
  assert(runs[3].text === 'notbold' && !runs[3].bold, '4 run notbold false')
}

// 5 regression: w:pBdr must not leak
{
  const p = `<w:p><w:pPr><w:pBdr><w:top w:val="single" w:sz="6" w:space="1" w:color="000000"/><w:left w:val="single" w:sz="3"/><w:bottom w:val="single" w:sz="6"/><w:right w:val="single" w:sz="3"/></w:pBdr><w:spacing w:after="40" w:line="240"/><w:ind w:left="360" w:right="360"/><w:rPr><w:sz w:val="21"/></w:rPr></w:pPr><w:r><w:rPr><w:sz w:val="21"/></w:rPr><w:t>正文</w:t></w:r></w:p>`
  const f = await buildDocx({ paragraphs: [p] })
  const m = await parseDoc(f)
  assert(m != null, '5 pBdr file parses')
  const all = allTextOf(m)
  assert(all === '正文', `5 only 正文 got ${JSON.stringify(all)}`)
  assert(!all.includes('w:'), '5 no w: leak')
}

// 6 error tolerance
{
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pd-err-'))
  const pTxt = join(dir, 'notzip.txt')
  writeFileSync(pTxt, 'hello not a zip')
  const r = await parseDoc(pTxt)
  assert(r === null, '6 non-docx returns null')

  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('other.txt', 'hi')
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const pZip = join(dir, 'noDocXml.zip')
  writeFileSync(pZip, buf)
  const r2 = await parseDoc(pZip)
  assert(r2 === null, '6 missing word/document.xml returns null')

  // corrupted zip bytes
  const pBad = join(dir, 'bad.docx')
  writeFileSync(pBad, Buffer.from([0x50,0x4b,0x03,0x04,0xff,0x00]))
  const r3 = await parseDoc(pBad)
  assert(r3 === null, '6 corrupted zip returns null')
}

// 7 empty body
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`)
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-empty-'))
  const p = join(dir, 'empty.docx')
  writeFileSync(p, buf)
  const m = await parseDoc(p)
  assert(m != null, '7 empty body non-null')
  assert(Array.isArray(m.blocks) && m.blocks.length === 0, `7 empty body blocks [] got ${m.blocks.length}`)
}

// 8 rich text: underline, color, size, fontFamily
{
  const p = `<w:p><w:r><w:rPr><w:u w:val="single"/><w:color w:val="FF0000"/><w:sz w:val="24"/><w:rFonts w:ascii="Arial"/></w:rPr><w:t>rich</w:t></w:r></w:p>`
  const f = await buildDocx({ paragraphs: [p] })
  const m = await parseDoc(f)
  assert(m != null && m.blocks.length === 1, '8 rich parse ok')
  const r = m.blocks[0].runs[0]
  assert(r.text === 'rich', '8 rich text')
  assert(r.underline === true, '8 underline true')
  assert(r.color === '#FF0000', `8 color #FF0000 got ${r.color}`)
  assert(r.size === 12, `8 size 12 got ${r.size}`)
  assert(r.fontFamily === 'Arial', `8 fontFamily Arial got ${r.fontFamily}`)
}
// 9 omit auto color and none underline
{
  const p = `<w:p><w:r><w:rPr><w:u w:val="none"/><w:color w:val="auto"/><w:sz w:val="24"/></w:rPr><w:t>plain</w:t></w:r></w:p>`
  const f = await buildDocx({ paragraphs: [p] })
  const m = await parseDoc(f)
  assert(m != null && m.blocks.length === 1, '9 omit parse ok')
  const r = m.blocks[0].runs[0]
  assert(!r.underline, `9 underline omitted got ${r.underline}`)
  assert(!r.color, `9 color omitted got ${r.color}`)
  assert(r.size === 12, `9 size still 12 got ${r.size}`)
}
// 10 rFonts fallback hAnsi, invalid sz ignored
{
  const p = `<w:p><w:r><w:rPr><w:rFonts w:hAnsi="Calibri"/><w:sz w:val="abc"/></w:rPr><w:t>fallback</w:t></w:r></w:p>`
  const f = await buildDocx({ paragraphs: [p] })
  const m = await parseDoc(f)
  assert(m != null, '10 fallback parse ok')
  const r = m.blocks[0].runs[0]
  assert(r.fontFamily === 'Calibri', `10 hAnsi fallback got ${r.fontFamily}`)
  assert(r.size == null, `10 invalid sz omitted got ${r.size}`)
}
// 11 renderDoc roundtrip for rich run
{
  const jiti2 = jiti
  let renderDocFn
  try {
    const mod = await jiti2.import('@fatiao/shared')
    renderDocFn = mod.renderDoc
  } catch {
    const mod2 = await jiti2.import('../../../packages/shared/src/office/renderDoc.ts')
    renderDocFn = mod2.renderDoc
  }
  if (!renderDocFn) {
    const mod3 = await jiti2.import('../../../../packages/shared/src/office/renderDoc.ts')
    renderDocFn = mod3.renderDoc
  }
  // fallback direct import via path resolve
  if (!renderDocFn) {
    const { resolve } = await import('path')
    const mod4 = await jiti2.import(resolve(here, '../../../../packages/shared/src/office/renderDoc.ts'))
    renderDocFn = mod4.renderDoc
  }
  assert(typeof renderDocFn === 'function', '11 renderDoc imported')
  const html = renderDocFn({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'rich', underline: true, color: '#FF0000', size: 12, fontFamily: 'Arial', bold: true }] }] })
  assert(html.includes('<u>'), '11 render has <u>')
  assert(html.includes('#FF0000'), '11 render has color')
  assert(html.includes('12pt'), '11 render has 12pt')
  assert(html.includes('Arial'), '11 render has Arial')
  assert(html.includes('<strong>'), '11 render has <strong> with rich')
}

console.log('ALL PASS')
