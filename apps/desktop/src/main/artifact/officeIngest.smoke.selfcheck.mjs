/**
 * Run: node apps/desktop/src/main/artifact/officeIngest.smoke.selfcheck.mjs
 * Real 发条-自我介绍 samples via JS ingest. NO officecli.exe.
 * Skip (exit 0) if samples missing. No electron.
 */
import { existsSync, writeFileSync, mkdirSync } from 'fs'
import { join, basename } from 'path'
import { tmpdir } from 'os'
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
      if (html) return { format: 'html', content: { format: 'html', html: sanitizeOfficeHtml(html) } }
      return fail()
    }
    const html = await parsePptxToHtml(abs)
    if (html) return { format: 'html', content: { format: 'html', html: sanitizeOfficeHtml(html) } }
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

const sampleDir = join(process.env.APPDATA ?? '', 'Fatiao/sessions/20260813/225634')
const docx = join(sampleDir, '发条-自我介绍.docx')
const xlsx = join(sampleDir, '发条-自我介绍.xlsx')
const pptx = join(sampleDir, '发条-自我介绍.pptx')

if (!existsSync(docx) || !existsSync(xlsx) || !existsSync(pptx)) skip('sample files missing')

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
