/**
 * Run: node apps/desktop/src/main/artifact/export.selfcheck.mjs
 */
import { dirname } from 'path'
import { fileURLToPath } from 'url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { resolveExportFormat, exportArtifactFile } = await jiti.import('./export.ts')

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

function doc(partial) {
  return {
    id: 'a1',
    sessionId: 's1',
    format: partial.format ?? 'document',
    title: 'Title',
    status: 'draft',
    createdAt: 1,
    updatedAt: 1,
    content: partial.content,
    sourcePath: partial.sourcePath,
  }
}

const md = resolveExportFormat(doc({ content: { format: 'document', markdown: '# x' } }), false)
assert(md.ext === 'md', `no sourcePath → md (got ${md.ext})`)

const txt = resolveExportFormat(
  doc({ content: { format: 'document', markdown: 'hello' }, sourcePath: 'notes.txt' }),
  false,
)
assert(txt.ext === 'txt', `sourcePath txt → txt (got ${txt.ext})`)

const json = resolveExportFormat(
  doc({ content: { format: 'document', markdown: '{}' }, sourcePath: 'data.json' }),
  false,
)
assert(json.ext === 'json', `sourcePath json → json (got ${json.ext})`)

const readme = resolveExportFormat(
  doc({ content: { format: 'document', markdown: '# r' }, sourcePath: 'readme.md' }),
  false,
)
assert(readme.ext === 'md', `sourcePath md → md (got ${readme.ext})`)

const sheet = resolveExportFormat(
  doc({
    format: 'spreadsheet',
    content: { format: 'spreadsheet', columns: ['A'], rows: [['1']] },
  }),
  false,
)
assert(sheet.ext === 'csv', `spreadsheet non-binary → csv (got ${sheet.ext})`)

const exported = await exportArtifactFile(
  doc({ content: { format: 'document', markdown: 'hello' }, sourcePath: 'notes.txt' }),
)
assert(exported.ext === 'txt', `export ext txt (got ${exported.ext})`)
assert(exported.filename.endsWith('.txt'), `filename ${exported.filename}`)
assert(exported.buffer.toString('utf8') === 'hello', 'buffer is markdown bytes')

// html content + sourcePath defaults (resolveExportFormat sourcePath hydrate)
const docxFromHtml = resolveExportFormat(
  doc({ content: { format: 'html', html: '<p>x</p>' }, sourcePath: 'foo.docx' }),
  true,
)
assert(docxFromHtml.ext === 'docx', `html+sourcePath foo.docx+binary → docx (got ${docxFromHtml.ext})`)
assert(docxFromHtml.binary === true, 'docx binary true')

const pptxFromHtml = resolveExportFormat(
  doc({ content: { format: 'html', html: '<p>x</p>' }, sourcePath: 'deck.pptx' }),
  true,
)
assert(pptxFromHtml.ext === 'pptx', `html+sourcePath deck.pptx+binary → pptx (got ${pptxFromHtml.ext})`)
assert(pptxFromHtml.binary === true, 'pptx binary true')

const nativeHtml = resolveExportFormat(
  doc({ content: { format: 'html', html: '<p>x</p>' } }),
  true,
)
assert(nativeHtml.ext === 'html', `html no sourcePath+binary → html (got ${nativeHtml.ext})`)

const pageHtml = resolveExportFormat(
  doc({ content: { format: 'html', html: '<p>x</p>' }, sourcePath: 'page.html' }),
  false,
)
assert(pageHtml.ext === 'html', `html+sourcePath page.html → html (got ${pageHtml.ext})`)

const xlsxBin = resolveExportFormat(
  doc({ format: 'spreadsheet', content: { format: 'spreadsheet', columns: ['A'], rows: [['1']] } }),
  true,
)
assert(xlsxBin.ext === 'xlsx', `spreadsheet binary → xlsx (got ${xlsxBin.ext})`)
assert(xlsxBin.binary === true, 'xlsx binary true')

console.log('export.selfcheck: all passed')
