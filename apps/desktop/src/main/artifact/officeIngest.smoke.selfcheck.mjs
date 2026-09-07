/**
 * Run: node apps/desktop/src/main/artifact/officeIngest.smoke.selfcheck.mjs
 * Synthesized 发条-自我介绍 DOCX/XLSX/PPTX fixtures via JS ingest. NO officecli.exe.
 * Fixtures built into os.tmpdir() so it runs on any machine (incl. CI). No electron.
 */
import { writeFileSync, mkdirSync, mkdtempSync } from 'fs'
import { join, basename } from 'path'
import { tmpdir } from 'os'
import JSZip from 'jszip'
import ExcelJS from 'exceljs'
import {
  parseXlsxFirstSheet,
  sanitizeOfficeHtml,
  parseDocxToHtml,
  parsePptxToHtml,
} from './officeHtmlSanitize.ts'

async function ingestOffice({ abs, ext, relPath }) {
  const fail = () => ({
    format: 'file',
    content: { format: 'file', path: relPath, name: basename(relPath) },
  })
  try {
    if (ext === '.xlsx') {
      const parsed = await parseXlsxFirstSheet(abs)
      if (parsed) return { format: 'spreadsheet', content: { format: 'spreadsheet', ...parsed } }
      return fail()
    }
    if (ext === '.docx') {
      const html = await parseDocxToHtml(abs)
      if (html) return { format: 'html', content: { format: 'html', html: await sanitizeOfficeHtml(html) } }
      return fail()
    }
    const html = await parsePptxToHtml(abs)
    if (html) return { format: 'html', content: { format: 'html', html: await sanitizeOfficeHtml(html) } }
    return fail()
  } catch {
    return fail()
  }
}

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
  writeFileSync(docx, await dz.generateAsync({ type: 'nodebuffer' }))

  const pz = new JSZip()
  pz.file(
    'ppt/slides/slide1.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hello slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>`,
  )
  writeFileSync(pptx, await pz.generateAsync({ type: 'nodebuffer' }))

  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('发条')
  ws.addRow(['Name', 'Age'])
  ws.addRow(['alice', 30])
  ws.addRow(['bob', 25])
  await wb.xlsx.writeFile(xlsx)

  return { docx, xlsx, pptx }
}

let docx, xlsx, pptx
try {
  const dir = mkdtempSync(join(tmpdir(), 'office-'))
  ;({ docx, xlsx, pptx } = await makeOfficeFixtures(dir))
} catch (err) {
  skip('fixture synthesis failed: ' + (err?.message ?? err))
}

// xlsx → spreadsheet, columns/rows nonempty (sample sheet is 发条, not Sheet1)
const xl = await ingestOffice({ abs: xlsx, ext: '.xlsx', relPath: '发条-自我介绍.xlsx' })
assert(xl.format === 'spreadsheet', `xlsx format===spreadsheet (got ${xl.format})`)
assert(xl.content.columns?.length > 0, 'xlsx columns nonempty')
assert(xl.content.rows?.length > 0, 'xlsx rows nonempty')

// docx → html, has <p/<table/<h, no <script
const dc = await ingestOffice({ abs: docx, ext: '.docx', relPath: '发条-自我介绍.docx' })
assert(dc.format === 'html', `docx format===html (got ${dc.format})`)
assert(/<p|<table|<h/i.test(dc.content.html ?? ''), 'docx html has <p/<table/<h')
assert(!/<script/i.test(dc.content.html ?? ''), 'docx no <script')

// pptx → html, section.slide, no <script, no importmap
const px = await ingestOffice({ abs: pptx, ext: '.pptx', relPath: '发条-自我介绍.pptx' })
assert(px.format === 'html', `pptx format===html (got ${px.format})`)
assert(/section[^>]*slide/i.test(px.content.html ?? ''), 'pptx has section.slide')
assert(!/<script/i.test(px.content.html ?? ''), 'pptx no <script')
assert(!/importmap/i.test(px.content.html ?? ''), 'pptx no importmap')

// corrupt / missing zip → fail-open format==='file'
const dir = join(tmpdir(), 'fatiao-ingest-smoke-' + Date.now())
mkdirSync(dir, { recursive: true })
const corrupt = join(dir, 'corrupt.docx')
writeFileSync(corrupt, 'not a real zip, just garbage bytes')
const cf = await ingestOffice({ abs: corrupt, ext: '.docx', relPath: 'corrupt.docx' })
assert(cf.format === 'file', `corrupt → format==='file' (got ${cf.format})`)

console.log('officeIngest.smoke.selfcheck: all passed')
