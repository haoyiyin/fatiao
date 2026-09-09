/**
 * Run: cd /c/Users/example/fatiao-preview-fix/apps/desktop && node --import tsx src/main/artifact/officeIngest.smoke.selfcheck.mjs
 *       or: node --loader tsx src/main/artifact/officeIngest.smoke.selfcheck.mjs
 * Synthesized 发条-自我介绍 DOCX/XLSX/PPTX fixtures via JS ingest (doc/deck/sheet). NO officecli.exe.
 * Fixtures built into os.tmpdir() so it runs on any machine (incl. CI). No electron.
 */
import { writeFileSync, mkdirSync, mkdtempSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
import { ingestOffice } from './officeIngest.ts'

function skip(why) {
  console.log('SKIP:', why)
  process.exit(0)
}

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

// Build valid .docx/.xlsx/.pptx fixtures into a temp dir so the parser is exercised
// without relying on the dev-machine APPDATA sample path (ENOENTs on CI).
async function makeOfficeFixtures(dir) {
  const docx = join(dir, '发条-自我介绍.docx')
  const xlsx = join(dir, '发条-自我介绍.xlsx')
  const pptx = join(dir, '发条-自我介绍.pptx')

  const dz = new JSZip()
  dz.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>
<w:p><w:r><w:t>Hello 发条</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p>
</w:body></w:document>`,
  )
  dz.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`)
  dz.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`)
  writeFileSync(docx, await dz.generateAsync({ type: 'nodebuffer' }))

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('发条')
  ws.addRow(['Name', 'Age'])
  ws.addRow(['alice', 30])
  ws.addRow(['bob', 25])
  await wb.xlsx.writeFile(xlsx)

  {
    const pz = new JSZip()
    pz.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`)
    pz.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
    pz.file('ppt/presentation.xml', `<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`)
    pz.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`)
    pz.file('ppt/slides/slide1.xml', `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="548640" y="320040"/><a:ext cx="5000000" cy="1500000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Hello slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`)
    pz.file('ppt/slides/_rels/slide1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`)
    pz.file('ppt/slideLayouts/slideLayout1.xml', `<?xml version="1.0"?><p:sldLayout xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldLayout>`)
    pz.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`)
    pz.file('ppt/slideMasters/slideMaster1.xml', `<?xml version="1.0"?><p:sldMaster xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree/></p:cSld></p:sldMaster>`)
    writeFileSync(pptx, await pz.generateAsync({ type: 'nodebuffer' }))
  }

  return { docx, xlsx, pptx }
}

let docx, xlsx, pptx
try {
  const dir = mkdtempSync(join(tmpdir(), 'office-'))
  ;({ docx, xlsx, pptx } = await makeOfficeFixtures(dir))
} catch (err) {
  skip('fixture synthesis failed: ' + (err?.message ?? err))
}

// xlsx → sheet
const xl = await ingestOffice({ abs: xlsx, ext: '.xlsx', relPath: '发条-自我介绍.xlsx' })
assert(xl.format === 'sheet', `xlsx format===sheet (got ${xl.format})`)
assert(xl.content.sheet?.sheets?.length > 0, 'xlsx sheets nonempty')
assert(xl.content.sheet?.sheets?.[0]?.cells?.length > 0, 'xlsx cells nonempty')

// docx → doc
const dc = await ingestOffice({ abs: docx, ext: '.docx', relPath: '发条-自我介绍.docx' })
assert(dc.format === 'doc', `docx format===doc (got ${dc.format})`)
assert(Array.isArray(dc.content.doc?.blocks) && dc.content.doc.blocks.length > 0, 'docx doc.blocks nonempty')

// pptx → deck
const px = await ingestOffice({ abs: pptx, ext: '.pptx', relPath: '发条-自我介绍.pptx' })
assert(px.format === 'deck', `pptx format===deck (got ${px.format})`)
assert(Array.isArray(px.content.deck?.slides) && px.content.deck.slides.length > 0, 'pptx deck.slides nonempty')

// corrupt / missing zip → fail-open format==='file'
const dir = join(tmpdir(), 'fatiao-ingest-smoke-' + Date.now())
mkdirSync(dir, { recursive: true })
const corrupt = join(dir, 'corrupt.docx')
writeFileSync(corrupt, 'not a real zip, just garbage bytes')
const cf = await ingestOffice({ abs: corrupt, ext: '.docx', relPath: 'corrupt.docx' })
assert(cf.format === 'file', `corrupt → format==='file' (got ${cf.format})`)

console.log('officeIngest.smoke.selfcheck: all passed')
