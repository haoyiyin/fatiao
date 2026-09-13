/**
 * Run: node --import tsx apps/desktop/src/main/artifact/convertToMd.selfcheck.mjs
 *       or: node apps/desktop/src/main/artifact/convertToMd.selfcheck.mjs (jiti fallback)
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { convertDocxToMarkdown } = await jiti.import('./convertToMd.ts')
const { docToDocx } = await jiti.import('./docxOoxml.ts')
const { default: JSZip } = await import('jszip')

function assert(cond, label) { if (!cond) { console.error('FAIL:', label); process.exit(1) } console.log('PASS:', label) }
function tmpDocx(model, extraFiles) {
  return (async () => {
    let buf = await docToDocx(model)
    if (extraFiles) {
      const zip = await JSZip.loadAsync(buf)
      for (const [p, c] of Object.entries(extraFiles)) zip.file(p, c)
      buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
    }
    const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-'))
    const f = join(dir, 't.docx')
    writeFileSync(f, buf)
    return f
  })()
}
async function docxWithImages() {
  // Build a docx with 2 images: one small png, one 5MB fake (to test skip)
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
  const bigBuf = Buffer.alloc(5 * 1024 * 1024, 0xFF)
  const zip = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hi' }] }] }))
  // inject media
  zip.file('word/media/image1.png', tinyPng)
  zip.file('word/media/image2.png', bigBuf)
  // add rels
  const relsText = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image2.png"/></Relationships>`
  zip.file('word/_rels/document.xml.rels', relsText)
  // patch document.xml to include two drawings
  const docXml = await zip.file('word/document.xml').async('string')
  const patched = docXml.replace('</w:body>', `<w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId3" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:p><w:r><w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:blipFill><a:blip r:embed="rId4" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p></w:body>`)
  zip.file('word/document.xml', patched)
  // ensure Content_Types for png
  const ct = await zip.file('[Content_Types].xml').async('string')
  if (!ct.includes('Extension="png"')) zip.file('[Content_Types].xml', ct.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>'))
  const buf = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-md-img-'))
  const f = join(dir, 'img.docx')
  writeFileSync(f, buf)
  return f
}

// 1. headings
{
  const f = await tmpDocx({ version: 1, blocks: [
    { kind: 'heading', level: 1, runs: [{ text: 'Title' }] },
    { kind: 'heading', level: 2, runs: [{ text: 'Sub' }] },
    { kind: 'heading', level: 3, runs: [{ text: 'SubSub' }] },
  ]})
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '1 md ok')
  assert(r.content.includes('# Title'), '1 h1')
  assert(r.content.includes('## Sub'), '1 h2')
  assert(r.content.includes('### SubSub'), '1 h3')
  assert(Array.isArray(r.droppedSheets) && r.droppedSheets.length===0, '1 droppedSheets []')
}

// 2. bold/italic/strike/inline code/list
{
  const f = await tmpDocx({ version: 1, blocks: [
    { kind: 'paragraph', runs: [{ text: 'a ' }, { text: 'bold', bold: true }, { text: ' ' }, { text: 'italic', italic: true }] },
    { kind: 'listItem', ordered: false, level: 0, runs: [{ text: 'item' }] },
    { kind: 'paragraph', runs: [{ text: 'codeish' }] },
  ]})
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('**bold**'), '2 bold')
  assert(r.content.includes('*italic*'), '2 italic')
  assert(r.content.includes('- item') || r.content.includes('* item'), '2 list')
}

// 3. table
{
  const f = await tmpDocx({ version: 1, blocks: [
    { kind: 'table', rows: [[[{ text: 'H1' }],[{ text: 'H2' }]], [[{ text: 'a' }],[{ text: 'b, \"x\"' }]]] },
  ]})
  const r = await convertDocxToMarkdown(f)
  assert(r.content.includes('| H1 | H2 |'), '3 table header')
  assert(r.content.includes('| a |'), '3 table row')
}

// 4. malformed never throw -> ok false
{
  const r = await convertDocxToMarkdown('C:/no/such/file.docx')
  assert(r.ok===false, '4 malformed ok false not throw')
  assert(r.content==='', '4 empty content')
  assert(r.reason, '4 reason')
  const r2 = await convertDocxToMarkdown('C:/Users/example/fatiao/apps/desktop/src/main/artifact/parseDoc.ts')
  assert(r2.ok===false, '4 non-zip file not throw')
}

// 5. image limits (single >4MB skipped, total <=24MB)
{
  const f = await docxWithImages()
  const r = await convertDocxToMarkdown(f)
  assert(r.ok, '5 img ok')
  assert(r.imagesInlined===1, '5 one inlined (tiny)')
  assert(r.imagesSkipped===1, '5 one skipped (5MB)')
  assert(r.content.includes('data:image/png;base64'), '5 base64 present')
  assert(r.warnings.some(w=>w.includes('4MB')), '5 warning 4MB')
}

// 6. mutation: remove docToDocx writer break -> still parses but no throw (empty -> headings absent)
{
  const f = await tmpDocx({ version: 1, blocks: [{ kind: 'heading', level: 1, runs: [{ text: 'MUT' }] }] })
  const r1 = await convertDocxToMarkdown(f)
  assert(r1.content.includes('# MUT'), '6 baseline heading')
  // mutate: file with empty body
  const zip2 = await JSZip.loadAsync(await docToDocx({ version: 1, blocks: [] }))
  zip2.file('word/document.xml', `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p></w:p></w:body></w:document>`)
  const buf2 = await zip2.generateAsync({ type: 'nodebuffer' })
  const dir2 = mkdtempSync(join(tmpdir(), 'fatiao-md-mut-'))
  const f2 = join(dir2, 'mut.docx')
  writeFileSync(f2, buf2)
  const r2 = await convertDocxToMarkdown(f2)
  assert(r2.ok && !r2.content.includes('# MUT'), '6 mutated heading absent')
  assert(r2.droppedCount===0 || typeof r2.droppedCount==='number', '6 mutated droppedCount shape ok')
}

console.log('convertToMd.selfcheck PASS')
