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
      for (const row of b.rows) for (const cell of row) for (const r of (Array.isArray(cell) ? cell : cell.runs)) parts.push(r.text)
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

async function buildStyledDocx({ bodyXml, stylesXml, themeXml }) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`)
  if (stylesXml != null) zip.file('word/styles.xml', stylesXml)
  if (themeXml != null) zip.file('word/theme/theme1.xml', themeXml)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pds-'))
  const p = join(dir, 'test.docx')
  writeFileSync(p, buf)
  return p
}

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main'

// 12 docDefaults + Normal style + theme fonts/colours → resolved values on the model
{
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W_NS}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:asciiTheme="minorHAnsi"/><w:sz w:val="24"/><w:b/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="120" w:after="240" w:line="360" w:lineRule="auto"/><w:ind w:left="720" w:right="360" w:firstLine="480"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style></w:styles>`
  const themeXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="${A_NS}" name="Test"><a:themeElements><a:clrScheme name="Test"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme><a:fontScheme name="Test"><a:majorFont><a:latin typeface="Cambria"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`
  const f = await buildStyledDocx({ bodyXml: `<w:p><w:r><w:t>hello</w:t></w:r></w:p>`, stylesXml, themeXml })
  const m = await parseDoc(f)
  assert(m != null, '12 styled doc parses non-null')
  assert(m.styles != null, '12 model has styles field')
  assert(m.styles.theme.majorFont === 'Cambria', `12 theme majorFont Cambria got ${m.styles.theme && m.styles.theme.majorFont}`)
  assert(m.styles.theme.minorFont === 'Calibri', `12 theme minorFont Calibri got ${m.styles.theme && m.styles.theme.minorFont}`)
  assert(m.styles.theme.colors.accent1 === '#4472C4', `12 theme accent1 #4472C4 got ${m.styles.theme.colors && m.styles.theme.colors.accent1}`)
  assert(m.styles.docDefaults.rPr.fontFamily === 'Calibri', `12 docDefaults fontFamily Calibri (resolved from minorHAnsi) got ${m.styles.docDefaults.rPr.fontFamily}`)
  assert(m.styles.docDefaults.rPr.size === 12, `12 docDefaults size 12 got ${m.styles.docDefaults.rPr.size}`)
  assert(m.styles.docDefaults.rPr.bold === true, `12 docDefaults bold true got ${m.styles.docDefaults.rPr.bold}`)
  assert(m.styles.docDefaults.pPr.spacing.before === 120, `12 spacing.before 120 got ${m.styles.docDefaults.pPr.spacing.before}`)
  assert(m.styles.docDefaults.pPr.spacing.after === 240, `12 spacing.after 240 got ${m.styles.docDefaults.pPr.spacing.after}`)
  assert(m.styles.docDefaults.pPr.spacing.line === 360, `12 spacing.line 360 got ${m.styles.docDefaults.pPr.spacing.line}`)
  assert(m.styles.docDefaults.pPr.spacing.lineRule === 'auto', `12 spacing.lineRule auto got ${m.styles.docDefaults.pPr.spacing.lineRule}`)
  assert(m.styles.docDefaults.pPr.indent.left === 720, `12 indent.left 720 got ${m.styles.docDefaults.pPr.indent.left}`)
  assert(m.styles.docDefaults.pPr.indent.right === 360, `12 indent.right 360 got ${m.styles.docDefaults.pPr.indent.right}`)
  assert(m.styles.docDefaults.pPr.indent.firstLine === 480, `12 indent.firstLine 480 got ${m.styles.docDefaults.pPr.indent.firstLine}`)
  const normal = m.styles.styles.find((s) => s.id === 'Normal')
  assert(normal != null, '12 Normal style present')
  assert(normal.name === 'Normal' && normal.default === true, '12 Normal name+default')
  assert(normal.rPr.size === 11, `12 Normal rPr size 11 got ${normal.rPr && normal.rPr.size}`)
}

// 13 paragraph referencing a style id picks that style's values (basedOn chain + run override)
{
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W_NS}"><w:style w:type="paragraph" w:styleId="Base"><w:name w:val="Base"/><w:rPr><w:i/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Body"><w:name w:val="Body"/><w:basedOn w:val="Base"/><w:rPr><w:b/><w:sz w:val="32"/><w:rFonts w:ascii="Georgia"/></w:rPr></w:style></w:styles>`
  const bodyXml = `<w:p><w:pPr><w:pStyle w:val="Body"/></w:pPr><w:r><w:t>styled text</w:t></w:r></w:p><w:p><w:pPr><w:pStyle w:val="Body"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/><w:b w:val="false"/></w:rPr><w:t>override</w:t></w:r></w:p>`
  const f = await buildStyledDocx({ bodyXml, stylesXml })
  const m = await parseDoc(f)
  assert(m != null && m.blocks.length === 2, '13 two styled paragraphs parse')
  const r0 = m.blocks[0].runs[0]
  assert(r0.text === 'styled text', '13 r0 text')
  assert(r0.bold === true, `13 r0 bold true got ${r0.bold}`)
  assert(r0.italic === true, `13 r0 italic true (from Base) got ${r0.italic}`)
  assert(r0.size === 16, `13 r0 size 16 got ${r0.size}`)
  assert(r0.fontFamily === 'Georgia', `13 r0 fontFamily Georgia got ${r0.fontFamily}`)
  const r1 = m.blocks[1].runs[0]
  assert(r1.text === 'override', '13 r1 text')
  assert(r1.size === 10, `13 r1 size 10 (run override) got ${r1.size}`)
  assert(!r1.bold, `13 r1 bold false (explicit w:b off overrides style) got ${r1.bold}`)
  assert(r1.italic === true, `13 r1 italic true (style, not overridden) got ${r1.italic}`)
}

// 14 no styles.xml/theme → parses exactly as today (styles absent, no run defaults)
{
  const f = await buildDocx({ paragraphs: [`<w:p><w:r><w:t>plain</w:t></w:r></w:p>`] })
  const m = await parseDoc(f)
  assert(m != null && m.blocks.length === 1, '14 no-styles parse ok')
  assert(m.styles === undefined, `14 no-styles has no styles field got ${JSON.stringify(m.styles)}`)
  const r = m.blocks[0].runs[0]
  assert(r.text === 'plain' && !r.bold && r.size == null && r.fontFamily == null, '14 plain run unformatted')
}

// 15 malformed/empty style entries do not throw
{
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W_NS}"><w:style w:type="paragraph" w:styleId="Broken"><w:rPr><w:sz w:val="abc"/></w:rPr></w:style><w:style><w:name w:val="NoId"/></w:style></w:styles>`
  const bodyXml = `<w:p><w:pPr><w:pStyle w:val="Broken"/></w:pPr><w:r><w:t>text</w:t></w:r></w:p>`
  const f = await buildStyledDocx({ bodyXml, stylesXml })
  const m = await parseDoc(f)
  assert(m != null, '15 malformed styles parse non-null')
  assert(m.styles.styles.length === 1, `15 only one style kept (NoId skipped) got ${m.styles.styles.length}`)
  assert(m.styles.styles[0].id === 'Broken', '15 Broken style present')
  assert(m.styles.styles[0].rPr === undefined, '15 broken sz ignored → no rPr')
  const r = m.blocks[0].runs[0]
  assert(r.text === 'text' && !r.bold && r.size == null, '15 Broken-styled run unformatted')
  // malformed theme + malformed styles XML never throw
  const f2 = await buildStyledDocx({ bodyXml: `<w:p><w:r><w:t>ok</w:t></w:r></w:p>`, stylesXml: '<<<not xml>>>', themeXml: 'garbage' })
  const m2 = await parseDoc(f2)
  assert(m2 != null && m2.blocks.length === 1, '15 malformed styles/theme degrade without throwing')
  assert(m2.styles === undefined, `15 malformed parts → no styles field got ${JSON.stringify(m2.styles)}`)
}

// 16 run colour via w:color/@themeColor resolves through clrScheme
{
  const themeXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="${A_NS}" name="Test"><a:themeElements><a:clrScheme name="Test"><a:accent1><a:srgbClr val="4472C4"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`
  const bodyXml = `<w:p><w:r><w:rPr><w:color w:themeColor="accent1"/></w:rPr><w:t>colored</w:t></w:r></w:p>`
  const f = await buildStyledDocx({ bodyXml, themeXml })
  const m = await parseDoc(f)
  assert(m != null && m.blocks.length === 1, '16 theme color parse ok')
  assert(m.blocks[0].runs[0].color === '#4472C4', `16 themeColor accent1 → #4472C4 got ${m.blocks[0].runs[0].color}`)
}

console.log('ALL PASS')
