/**
 * Run: node apps/desktop/src/main/artifact/export.selfcheck.mjs
 */
import { readFileSync } from 'fs'
import { dirname } from 'path'
import { fileURLToPath } from 'url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { resolveExportFormat, exportArtifactFile, exportFileName } = await jiti.import('./export.ts')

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

const wordMd = resolveExportFormat(
  doc({ format: 'word', content: { format: 'word', markdown: '# w' } }),
  true,
  'md',
)
assert(wordMd.ext === 'md' && wordMd.binary === false, `word+ext md → md (got ${wordMd.ext})`)
const wordDocx = resolveExportFormat(
  doc({ format: 'word', content: { format: 'word', markdown: '# w' } }),
  true,
  'docx',
)
assert(wordDocx.ext === 'docx', `word+ext docx → docx (got ${wordDocx.ext})`)
const wordMdFile = await exportArtifactFile(
  doc({ format: 'word', content: { format: 'word', markdown: '# w' } }),
  { ext: 'md' },
)
assert(wordMdFile.ext === 'md' && wordMdFile.buffer.toString('utf8') === '# w', 'word export md writes markdown bytes')

const exported = await exportArtifactFile(
  doc({ content: { format: 'document', markdown: 'hello' }, sourcePath: 'notes.txt' }),
)
assert(exported.ext === 'txt', `export ext txt (got ${exported.ext})`)
assert(exported.filename.endsWith('.txt'), `filename ${exported.filename}`)
assert(exported.buffer.toString('utf8') === 'hello', 'buffer is markdown bytes')

const docxFromMd = await exportArtifactFile(
  doc({ content: { format: 'document', markdown: `# Title

Hello **bold** world` } }),
  { ext: 'docx' },
)
assert(docxFromMd.ext === 'docx', `document+ext docx (got ${docxFromMd.ext})`)
{
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(docxFromMd.buffer)
  const xml = await zip.file('word/document.xml').async('string')
  assert(xml.includes('Title') && xml.includes('Hello'), 'docx export has rendered text')
  assert(!xml.includes('**bold**'), 'docx export does not leak markdown markers')
  assert(xml.includes('<w:b') || xml.includes('<w:b/>'), 'docx export has bold run')
  const styles = await zip.file('word/styles.xml').async('string')
  assert(styles.includes('Microsoft YaHei'), 'docx styles eastAsia YaHei')
}

// html defaults to pdf (never html file)
const nativeHtml = resolveExportFormat(
  doc({ content: { format: 'html', html: '<p>x</p>' } }),
  true,
)
assert(nativeHtml.ext === 'pdf', `html no sourcePath+binary → pdf (got ${nativeHtml.ext})`)
assert(nativeHtml.binary === true, 'html pdf binary true')

const pageHtml = resolveExportFormat(
  doc({ content: { format: 'html', html: '<p>x</p>' }, sourcePath: 'page.html' }),
  false,
)
assert(pageHtml.ext === 'pdf', `html+sourcePath page.html → pdf (got ${pageHtml.ext})`)
assert(pageHtml.binary === true, 'html page pdf binary true')

const xlsxBin = resolveExportFormat(
  doc({ format: 'spreadsheet', content: { format: 'spreadsheet', columns: ['A'], rows: [['1']] } }),
  true,
)
assert(xlsxBin.ext === 'xlsx', `spreadsheet binary → xlsx (got ${xlsxBin.ext})`)
assert(xlsxBin.binary === true, 'xlsx binary true')

// ── new ext overrides ──
const docDocx = resolveExportFormat(doc({ content: { format: 'document', markdown: '# x' } }), false, 'docx')
assert(docDocx.ext === 'docx', `document+ext docx → docx (got ${docDocx.ext})`)
assert(docDocx.binary === true, 'document docx binary true')

const docMd = resolveExportFormat(doc({ content: { format: 'document', markdown: '# x' } }), true, 'md')
assert(docMd.ext === 'md', `document+ext md → md (got ${docMd.ext})`)
assert(docMd.binary === false, 'document md binary false')

const spreadCsvOverride = resolveExportFormat(
  doc({ format: 'spreadsheet', content: { format: 'spreadsheet', columns: ['A'], rows: [['1']] } }),
  true,
  'csv',
)
assert(spreadCsvOverride.ext === 'csv', `spreadsheet+ext csv even binary true → csv (got ${spreadCsvOverride.ext})`)
assert(spreadCsvOverride.binary === false, 'spreadsheet csv binary false')

const spreadXlsxOverride = resolveExportFormat(
  doc({ format: 'spreadsheet', content: { format: 'spreadsheet', columns: ['A'], rows: [['1']] } }),
  false,
  'xlsx',
)
assert(spreadXlsxOverride.ext === 'xlsx', `spreadsheet+ext xlsx → xlsx (got ${spreadXlsxOverride.ext})`)
assert(spreadXlsxOverride.binary === true, 'spreadsheet xlsx binary true')

const htmlPptx = resolveExportFormat(doc({ content: { format: 'html', html: '<p>x</p>' } }), false, 'pptx')
assert(htmlPptx.ext === 'pptx', `html+ext pptx → pptx (got ${htmlPptx.ext})`)
assert(htmlPptx.binary === true, 'html pptx binary true')

const htmlNoExt = resolveExportFormat(doc({ content: { format: 'html', html: '<p>x</p>' } }), false)
assert(htmlNoExt.ext === 'pdf', `html no ext → pdf (got ${htmlNoExt.ext})`)
assert(htmlNoExt.binary === true, 'html default pdf binary true')

// ── csvQuote: CSV injection defence must not corrupt plain numbers ──
const csvDoc = doc({
  format: 'spreadsheet',
  content: {
    format: 'spreadsheet',
    columns: ['delta', 'eq', 'at', 'ok'],
    rows: [['-5', '=1+1', '@handle', 'plain']],
  },
})
const csv = await exportArtifactFile(csvDoc)
const csvText = csv.buffer.toString('utf8')
assert(csv.ext === 'csv', `spreadsheet → csv (got ${csv.ext})`)
assert(
  csvText === "delta,eq,at,ok\r\n-5,'=1+1,'@handle,plain\r\n",
  `csv body preserves -5 as a number and prefixes formula triggers (got ${JSON.stringify(csvText)})`,
)

const csvRows = async (rows) =>
  (
    await exportArtifactFile(
      doc({ format: 'spreadsheet', content: { format: 'spreadsheet', columns: ['v'], rows } }),
    )
  ).buffer.toString('utf8')

const expected = [
  [['-5'], '-5'],
  [['-5.25'], '-5.25'],
  [['1e-3'], '1e-3'],
  [['+5'], "'+5"],
  [['-5+3'], "'-5+3"],
  [['a,"b'], '"a,""b"'],
  [[''], ''],
]
for (const [row, cell] of expected) {
  const out = await csvRows([row])
  assert(out === `v\r\n${cell}\r\n`, `csv cell ${JSON.stringify(row[0])} → ${JSON.stringify(cell)} (got ${JSON.stringify(out)})`)
}

// ── deck native: ext honoured, default pptx, html pdf regression ──
const deckDoc = (ext) =>
  doc({
    format: 'deck',
    content: {
      format: 'deck',
      deck: { version: 1, width: 1280, height: 720, slides: [{ bg: '#fff', fg: '#000', blocks: [] }] },
    },
  })
// ext param forwarded via resolveExportFormat third arg
const deckPdf = resolveExportFormat(deckDoc(), true, 'pdf')
assert(deckPdf.ext === 'pdf', `deck + pdf → pdf (got ${deckPdf.ext})`)
assert(deckPdf.binary === true, 'deck pdf binary true')
const deckPptx = resolveExportFormat(deckDoc(), true, 'pptx')
assert(deckPptx.ext === 'pptx', `deck + pptx → pptx (got ${deckPptx.ext})`)
const deckDefault = resolveExportFormat(deckDoc(), true, undefined)
assert(deckDefault.ext === 'pptx', `deck + undefined → pptx (got ${deckDefault.ext})`)
const deckNoBinary = resolveExportFormat(deckDoc(), false, 'pdf')
assert(deckNoBinary.ext === 'pdf', `deck non-binary + pdf → pdf (got ${deckNoBinary.ext})`)
// html artifact pdf still pdf (regression)
const htmlPdf = resolveExportFormat(doc({ content: { format: 'html', html: '<p>x</p>' } }), true, 'pdf')
assert(htmlPdf.ext === 'pdf', `html + pdf → pdf (got ${htmlPdf.ext})`)

// ── deck dispatch: pdf uses print pipeline (dispatch decision asserted; actual PDF bytes need BrowserWindow) ──
// Verify exportArtifactFile deck→pptx still works; deck→pdf dispatch asserted above via resolve.
// Real PDF generation requires Electron BrowserWindow (generate.ts) — cannot run headless here.
// Assert the deck pdf branch would be reached: spy by checking exportArtifactFile throws for unknown? Instead assert dispatch decision:
// deck + pdf resolves to pdf, so exportArtifactFile will enter case 'pdf' deck branch (which needs Electron).
// We assert the pptx path is synchronous-safe and that unsupported deck ext falls back to pptx.
const deckPptxFile = await exportArtifactFile(deckDoc(), { binary: true, ext: 'pptx' })
assert(deckPptxFile.ext === 'pptx', `deck export pptx ext (got ${deckPptxFile.ext})`)
assert(deckPptxFile.filename.endsWith('.pptx'), `deck pptx filename ${deckPptxFile.filename}`)
console.log('NOTE: deck→pdf dispatch verified via resolveExportFormat; actual PDF bytes need Electron BrowserWindow — not asserted headless.')

// deck→pdf passes preferCssPageSize:true; other paths do not
{
  const src = readFileSync('apps/desktop/src/main/artifact/export.ts', 'utf8')
  const deckPdfMarker = src.includes('ensureHtmlPdfGenerated({ id: doc.id, html }, { preferCssPageSize: true }')
    || src.includes('ensureHtmlPdfGenerated({ id: doc.id, html },{ preferCssPageSize: true }')
    || /ensureHtmlPdfGenerated\([^)]*preferCssPageSize:\s*true/.test(src)
  assert(deckPdfMarker, 'export deck pdf branch passes preferCssPageSize:true')
  // wiring pin: the deck branch must also pass the 'deck' print profile, otherwise
  // PROFILE_CSS.deck never reaches a real export (source-level pin; real coverage
  // needs Electron's print window, which is unavailable headless).
  assert(/ensureHtmlPdfGenerated\([^)]*format:\s*'deck'/.test(src), 'export deck pdf branch passes format:deck')
  // The html artifact branch asks for a CSS page size ONLY when the document is a deck: the deck
  // states its own canvas (--deck-w/h) and Chromium otherwise falls back to A4 portrait while the
  // PPTX export honours the canvas (measured 596x843pt vs 16:9). Arbitrary author HTML still gets
  // the neutral default, so the flag must stay gated on deckPrintCss.
  assert(/printCss \? \{ preferCssPageSize: true \} : undefined/.test(src), 'html pdf branch prefers the CSS page size only for decks')
  assert(/const printCss = deckPrintCss\(doc\.content\.html\)/.test(src), 'html pdf branch decides via deckPrintCss')
  const hits = (src.match(/preferCssPageSize/g) || []).length
  assert(hits === 2, 'export: preferCssPageSize only in the deck branch and the gated html branch, got ' + hits)
  const genSrc = readFileSync('apps/desktop/src/main/artifact/pdf/generate.ts', 'utf8')
  assert(genSrc.includes('preferCssPageSize'), 'generate has preferCssPageSize param')
  assert(genSrc.includes('preferCSSPageSize'), 'generate maps to Electron preferCSSPageSize')
  // default branch should still be A4
  assert(genSrc.includes("pageSize: 'A4'") || genSrc.includes('pageSize: "A4"'), 'generate default still A4')
  // html/pdf/document paths not using preferCssPageSize: no other ensureHtmlPdfGenerated with flag
  // already covered by hits===1
}
// ── exportFileName: replace the extension, never stack it ──
// Artifact `title` already carries its extension (card shows "notes.md"), so a naive
// append produced doubled extensions like 报告.docx.docx.
const fn = (title, ext, fallback) => exportFileName(title, ext, fallback)
assert(fn('报告.docx', 'pdf') === '报告.pdf', `CJK title ext replaced (got ${fn('报告.docx', 'pdf')})`)
assert(fn('notes.md', 'docx') === 'notes.docx', `md → docx (got ${fn('notes.md', 'docx')})`)
assert(fn('notes', 'docx') === 'notes.docx', `bare title gets ext (got ${fn('notes', 'docx')})`)
assert(fn(undefined, 'docx') === 'artifact.docx', `undefined title → artifact.docx (got ${fn(undefined, 'docx')})`)
assert(fn('', 'pdf') === 'artifact.pdf', `empty title → artifact.pdf (got ${fn('', 'pdf')})`)
assert(fn('my.report.md', 'pdf') === 'my.report.pdf', `only last ext replaced (got ${fn('my.report.md', 'pdf')})`)
assert(fn('notes.', 'pdf') === 'notes.pdf', `trailing dot normalised (got ${fn('notes.', 'pdf')})`)
assert(fn('notes..', 'pdf') === 'notes.pdf', `double trailing dot normalised (got ${fn('notes..', 'pdf')})`)
assert(fn('a b c', 'pdf') === 'a b c.pdf', `spaces pass through (got ${fn('a b c', 'pdf')})`)
assert(fn('季度 报告 v2.docx', 'pdf') === '季度 报告 v2.pdf', `CJK + spaces untouched (got ${fn('季度 报告 v2.docx', 'pdf')})`)
assert(fn('报告.docx', 'docx') === '报告.docx', `same ext is idempotent, not doubled (got ${fn('报告.docx', 'docx')})`)
// ext case is passed through untouched — the helper never re-cases it
assert(fn('报告.pptx', 'PDF') === '报告.PDF', `uppercase ext preserved (got ${fn('报告.pptx', 'PDF')})`)
assert(fn('报告.PPTX', 'pptx') === '报告.pptx', `lowercase ext preserved (got ${fn('报告.PPTX', 'pptx')})`)
// custom fallback
assert(fn(undefined, 'docx', '产物') === '产物.docx', `custom fallback (got ${fn(undefined, 'docx', '产物')})`)
assert(fn('', 'pdf', '产物') === '产物.pdf', `custom fallback on empty (got ${fn('', 'pdf', '产物')})`)

// ── exportFileName: path structure must be neutralised (dialog defaultPath safety) ──
// A title can come from an imported file's name and flow straight into defaultPath.
// Any directory part or traversal segment must be dropped so the dialog stays in its directory.
assert(fn('a/b.md', 'pdf') === 'b.pdf', `posix dir stripped (got ${fn('a/b.md', 'pdf')})`)
assert(fn('..\\..\\evil.md', 'pdf') === 'evil.pdf', `win32 traversal stripped (got ${fn('..\\..\\evil.md', 'pdf')})`)
assert(fn('C:\\Users\\y\\x.docx', 'pdf') === 'x.pdf', `abs win path → leaf only (got ${fn('C:\\Users\\y\\x.docx', 'pdf')})`)
assert(fn('/abs/dir/name.md', 'pdf') === 'name.pdf', `abs posix path → leaf only (got ${fn('/abs/dir/name.md', 'pdf')})`)
assert(fn('a/../b.md', 'pdf') === 'b.pdf', `middle .. segment dropped (got ${fn('a/../b.md', 'pdf')})`)
assert(fn('docs/', 'pdf') === 'docs.pdf', `trailing separator → dir name is the leaf (got ${fn('docs/', 'pdf')})`)
assert(!/[\\/]/.test(fn('..\\..\\evil.md', 'pdf')), 'emitted name carries no separator')

// ── exportFileName: leading dots are part of the name, not an extension ──
assert(fn('..hidden', 'pdf') === '.hidden.pdf', `dotfile keeps one leading dot (got ${fn('..hidden', 'pdf')})`)
assert(fn('.hidden', 'pdf') === '.hidden.pdf', `single-dot dotfile preserved (got ${fn('.hidden', 'pdf')})`)
assert(fn('.profile.md', 'pdf') === '.profile.pdf', `dotfile ext replaced (got ${fn('.profile.md', 'pdf')})`)
// dots-only bases have no name left → fallback
assert(fn('.', 'pdf') === 'artifact.pdf', `single dot → fallback (got ${fn('.', 'pdf')})`)
assert(fn('..', 'pdf') === 'artifact.pdf', `double dot → fallback (got ${fn('..', 'pdf')})`)
assert(fn('...', 'pdf') === 'artifact.pdf', `triple dot → fallback (got ${fn('...', 'pdf')})`)
assert(fn('.', 'docx', '产物') === '产物.docx', `dots-only obeys custom fallback (got ${fn('.', 'docx', '产物')})`)
// traversal that collapses to nothing still lands on the fallback, never on a bare ".."
assert(fn('../..', 'pdf') === 'artifact.pdf', `pure traversal → fallback (got ${fn('../..', 'pdf')})`)

console.log('export.selfcheck: all passed')
