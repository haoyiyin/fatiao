/**
 * Run: node --import tsx apps/desktop/src/main/artifact/officeIngest.selfcheck.mjs
 * Pure sanitize + exceljs parse. No electron / officecli.
 *
 * (`--import tsx` is required, not optional: the product modules this drives use
 * extensionless relative imports, which plain node ESM cannot resolve. The CSV row-cap
 * cases below additionally load `../session/uploadErrorText` and the renderer's
 * `sheetFallbackKind` helper, both TS.)
 */
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import ExcelJS from 'exceljs'
import {
  sanitizeOfficeHtml,
  ensurePptxDeck,
  parseXlsxFirstSheet,
  parseCsvSheet,
  CSV_SPREADSHEET_MAX_ROWS,
} from './officeHtmlSanitize.ts'
import { ingestOfficeHtml } from './officeIngest.ts'
import { parseSheet } from './parseSheet.ts'
import { csvRowCapWarning } from './tools.ts'
import { UPLOAD_WARN_CSV_ROWS, UPLOAD_WARN_CODES, uploadWarning } from '../session/uploadErrorText.ts'
import { localizeUploadWarnings } from '../../renderer/src/chat/toast.ts'
import { sheetFallbackKind } from '../../renderer/src/output/editors/CsvEditor.tsx'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const dirty = `<!DOCTYPE html><html><head>
<script type="importmap">{"imports":{"three":"https://evil"}}</script>
<script>alert(1)</script>
<meta http-equiv="refresh" content="0;url=https://evil">
<style>.ok{color:red}</style>
</head><body>
<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td onclick="alert(2)">2</td></tr></table>
<img src="x" onerror="alert(3)">
<a href="javascript:alert(4)">x</a>
<iframe src="https://evil"></iframe>
</body></html>`

const clean = await sanitizeOfficeHtml(dirty)
assert(!/<script/i.test(clean), 'strips script')
assert(!/importmap/i.test(clean), 'strips importmap')
assert(!/onerror=/i.test(clean), 'strips onerror')
assert(!/onclick=/i.test(clean), 'strips onclick')
assert(!/javascript:/i.test(clean), 'strips javascript: href')
assert(!/<iframe/i.test(clean), 'strips iframe')
assert(!/http-equiv="refresh"/i.test(clean), 'strips meta refresh')
assert(/<style/i.test(clean), 'keeps style')
assert(/<table/i.test(clean), 'keeps table')

const noSlide = await sanitizeOfficeHtml('<html><body><div class="page">Hello</div></body></html>')
const deck = await ensurePptxDeck(noSlide)
assert(/section class="slide"/i.test(deck) || /section class='slide'/i.test(deck), 'ensurePptxDeck wraps body')
assert((await ensurePptxDeck('<html><body><section class="slide">x</section></body></html>')).includes('section'), 'keeps existing slide')

const dir = mkdtempSync(join(tmpdir(), 'fatiao-ingest-'))
const xlsxPath = join(dir, 't.xlsx')
try {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('发条')
  ws.addRow(['Name', 'Qty'])
  ws.addRow(['widget', 3])
  await wb.xlsx.writeFile(xlsxPath)
  const parsed = await parseXlsxFirstSheet(xlsxPath)
  assert(parsed && parsed.columns[0] === 'Name' && parsed.rows[0][1] === '3', `exceljs first sheet (got ${JSON.stringify(parsed)})`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// P4-S8: 80-col × 2500-row fixture. The old 64×2000 ceiling silently dropped real
// xlsx columns 64-79 and rows 2000-2499 from the EDITABLE model (parseSheet). Decision:
// (b) real data was lost → raise the model/export ceiling (SHEET_MAX_* = 256×10000) while
// the file-card THUMBNAIL (parseXlsxFirstSheet) and the CSV `spreadsheet` schema cap stay
// at 64×2000 (preview is cosmetic + CSV fail-opens to a file card).
{
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-cap-'))
  const bigXlsx = join(dir, 'big.xlsx')
  const bigCsv = join(dir, 'big.csv')
  try {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Big')
    ws.addRow(Array.from({ length: 80 }, (_, c) => `H${c}`))
    for (let r = 1; r <= 2499; r++) {
      ws.addRow(Array.from({ length: 80 }, (_, c) => `r${r}c${c}`))
    }
    await wb.xlsx.writeFile(bigXlsx)

    // thumbnail: still capped at 64×2000 by design — file card keeps the full .xlsx bytes
    const thumb = await parseXlsxFirstSheet(bigXlsx)
    assert(thumb && thumb.columns.length === 64, `P4-S8 thumbnail columns capped at 64 (got ${thumb && thumb.columns.length})`)
    assert(thumb && thumb.columns[63] === 'H63', `P4-S8 thumbnail last visible header H63 (got ${thumb && thumb.columns[63]})`)
    assert(thumb && thumb.rows.length === 1999, `P4-S8 thumbnail rows capped at 1999 data rows (got ${thumb && thumb.rows.length})`)
    assert(thumb && thumb.rows[1998][63] === 'r1999c63', `P4-S8 thumbnail far corner within cap (got ${thumb && thumb.rows[1998] && thumb.rows[1998][63]})`)

    // editable model: the whole 80×2500 fixture must survive — this is the real data
    const model = await parseSheet(bigXlsx)
    assert(model && model.sheets.length === 1, 'P4-S8 big sheet parses to one tab')
    const tab = model.sheets[0]
    assert(tab.maxCol === 79, `P4-S8 model maxCol 79 = 80 columns survive (got ${tab.maxCol})`)
    assert(tab.maxRow === 2499, `P4-S8 model maxRow 2499 = 2500 rows survive (got ${tab.maxRow})`)
    const corner = tab.cells.find((c) => c.row === 2499 && c.col === 79)
    assert(corner && corner.value && corner.value.v === 'r2499c79', `P4-S8 model far corner cell survives (got ${JSON.stringify(corner)})`)

    // CSV fail-open: over the 64×2000 `spreadsheet` schema ceiling → `{ok:false}` (caller → file
    // card). #158: the verdict now says WHY (`reason`) and how far over (`rows`/`cols`) instead
    // of a bare `null`, because the caller has to report ROWS to the user, not a char count.
    writeFileSync(bigCsv, [
      Array.from({ length: 80 }, (_, c) => `H${c}`).join(','),
      ...Array.from({ length: 2499 }, (_, r) => Array.from({ length: 80 }, (_, c) => `r${r + 1}c${c}`).join(',')),
    ].join('\n'))
    const bigCsvStarted = Date.now()
    const bigVerdict = await parseCsvSheet(bigCsv)
    const bigCsvElapsedMs = Date.now() - bigCsvStarted
    assert(bigVerdict.ok === false, `P4-S8 oversized CSV fail-opens, no silent truncation (got ${JSON.stringify({ ok: bigVerdict.ok })})`)
    assert(
      bigCsvElapsedMs < 15_000,
      `P4-S8 80x2500 CSV parses without the exceljs dayjs CPU hang (<15000ms, got ${bigCsvElapsedMs}ms)`,
    )
    assert(bigVerdict.reason === 'cols', `P4-S8 oversized CSV says WHY it failed: reason 'cols' (got ${bigVerdict.reason})`)
    assert(bigVerdict.rows === 2500 && bigVerdict.cols === 80, `P4-S8 fail verdict carries raw dims rows=2500 cols=80 (got ${bigVerdict.rows}x${bigVerdict.cols})`)
    const smallCsv = join(dir, 'small.csv')
    writeFileSync(smallCsv, 'Name,Qty\nwidget,3\n')
    const small = await parseCsvSheet(smallCsv)
    assert(
      small.ok === true && small.sheet.columns[0] === 'Name' && small.sheet.rows[0][1] === '3',
      `P4-S8 small CSV still parses (got ${JSON.stringify(small)})`,
    )

    // Identity map preserves raw cell text instead of numeric/Date coercion.
    const literalCsv = join(dir, 'literals.csv')
    writeFileSync(literalCsv, 'id,date\n00123,2026-01-01\n')
    const literals = await parseCsvSheet(literalCsv)
    assert(
      literals.ok === true && literals.sheet.rows[0][0] === '00123' && literals.sheet.rows[0][1] === '2026-01-01',
      `P4-S8 CSV preserves leading-zero IDs and ISO date strings verbatim (got ${JSON.stringify(literals)})`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// wiring: preview html embeds data:image/png;base64, via ingestOfficeHtml -> buildPreviewDataUriMap -> renderDeck(mediaDataUri)
{
  const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
  const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
  const JSZip = (await import('jszip')).default
  const pngBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01, 0x02, 0x03])
  const picSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:pic><p:nvPicPr><p:cNvPr id="2" name="Pic" descr="Alt"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sld>`
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>`
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
  zip.file('ppt/presentation.xml', `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>`)
  zip.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>`)
  zip.file('ppt/slides/slide1.xml', picSlide)
  zip.file('ppt/slides/_rels/slide1.xml.rels', rels)
  zip.file('ppt/slideLayouts/slideLayout1.xml', `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree/></p:cSld></p:sldLayout>`)
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`)
  zip.file('ppt/slideMasters/slideMaster1.xml', `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree/></p:cSld></p:sldMaster>`)
  zip.file('ppt/theme/theme1.xml', `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme><a:dk1><a:srgbClr val="000000"/></a:dk1></a:clrScheme></a:themeElements></a:theme>`)
  zip.file('ppt/media/image1.png', pngBytes)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const wdir = mkdtempSync(join(tmpdir(), 'fatiao-wire-'))
  const abs = join(wdir, 'wiring.pptx')
  try {
    writeFileSync(abs, buf)
    const html = await ingestOfficeHtml({ abs, ext: '.pptx' })
    assert(typeof html === 'string' && html.length > 0, 'wiring preview html non-empty')
    assert(html.includes('data:image/png;base64,'), `wiring preview embeds data uri (got ${String(html).slice(0, 400)})`)
    assert(html.includes('<img'), 'wiring preview has img tag')
  } finally {
    rmSync(wdir, { recursive: true, force: true })
  }
}

// ── #158 (lane B): the CSV row-cap boundary, its warning, and the card face ──
// The cap is 2000 TOTAL rows INCLUDING the header: 1999 data rows (2000 lines) still fit a
// `spreadsheet` card; 2000 data rows (2001 lines) degrade to a `file` card. The fault this
// pins: that downgrade used to be reported as `[E_ARTIFACT_OUTPUT_TOO_LARGE] … 524288 字符`,
// a CHARACTER cap that has nothing to do with a 54 KB, 2001-line CSV.
{
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-csvcap-'))
  /**
   * Normalize a verdict so a regressed `parseCsvSheet` that returns a bare `null`/`undefined`
   * (or the pre-#158 shape) yields FAIL lines instead of crashing the process on `.ok`. The
   * `bare-null` marker is what the "reason is reported" assertions name in their message.
   */
  const verdictOf = async (p) => {
    const v = await parseCsvSheet(p)
    if (v == null || typeof v !== 'object') return { ok: false, reason: 'bare-null', rows: 0, cols: 0 }
    if (v.ok === true) return { ok: true, sheet: v.sheet ?? { columns: [], rows: [] }, rowCount: v.rowCount }
    return { ok: false, reason: v.reason ?? 'no-reason', rows: v.rows ?? 0, cols: v.cols ?? 0 }
  }
  /** Header + `dataRows` body lines. Returns the 2-column fixture path. */
  const writeRows = (name, dataRows) => {
    const p = join(dir, name)
    writeFileSync(
      p,
      [
        'Name,Qty',
        ...Array.from({ length: dataRows }, (_, r) => `widget${r},${r}`),
      ].join('\n'),
    )
    return p
  }
  try {
    // (a) 1999 data rows ⇒ spreadsheet, sheet carries 1999 data rows
    const at1999 = await verdictOf(writeRows('rows-1999.csv', 1999))
    assert(at1999.ok === true, `#158 1999 data rows stays a spreadsheet card (got ${JSON.stringify({ ok: at1999.ok, reason: at1999.reason })})`)
    assert(at1999.sheet.rows.length === 1999, `#158 1999 data rows ⇒ sheet.rows 1999 (got ${at1999.sheet && at1999.sheet.rows.length})`)
    assert(at1999.rowCount === 2000, `#158 1999 data rows ⇒ rowCount 2000 incl. header (got ${at1999.rowCount})`)

    // (b) 2000 data rows ⇒ NOT a sheet: reason 'rows', raw 2001 lines
    const at2000 = await verdictOf(writeRows('rows-2000.csv', 2000))
    assert(at2000.ok === false, `#158 2000 data rows is NOT a spreadsheet card (got ${JSON.stringify({ ok: at2000.ok })})`)
    assert(at2000.reason === 'rows', `#158 2000 data rows ⇒ reason 'rows' (got ${at2000.reason})`)
    assert(at2000.rows === 2001, `#158 2000 data rows ⇒ rows 2001 incl. header (got ${at2000.rows})`)

    // (c) the emitted warning names ROWS — and never the 524288 char cap
    const warn = csvRowCapWarning('rows-2000.csv', at2000.rows, CSV_SPREADSHEET_MAX_ROWS)
    assert(warn.includes('2000'), `#158 row-cap warning names the 2000-row limit (got ${warn})`)
    assert(!warn.includes('524288'), `#158 row-cap warning never names the 524288 CHAR cap (got ${warn})`)
    assert(!warn.includes('字符'), `#158 row-cap warning never says 字符/character (got ${warn})`)
    assert(warn.includes(`[${UPLOAD_WARN_CSV_ROWS}]`), `#158 row-cap warning carries the E_UPLOAD_WARN_CSV_ROWS code (got ${warn})`)
    assert(UPLOAD_WARN_CODES.has(UPLOAD_WARN_CSV_ROWS), '#158 E_UPLOAD_WARN_CSV_ROWS is a wired UPLOAD_WARN_* code')

    // (c2) the WIRING, not just the emitter: the `.csv` row-cap branch in tools.ts must call
    // the row emitter. Pointing it back at `overCapWarning` is the exact #158 defect, and it is
    // invisible to (c) because the emitter would still be right.
    const toolsSrc = readFileSync(new URL('./tools.ts', import.meta.url), 'utf8')
    const csvBranch = toolsSrc.match(/if \(ext === '\.csv'\)[\s\S]*?\n  \}/)?.[0] ?? ''
    assert(csvBranch.includes('csvRowCapWarning('), `#158 the .csv row-cap branch emits csvRowCapWarning (branch ${csvBranch.length} chars)`)
    assert(!csvBranch.includes('overCapWarning('), '#158 the .csv row-cap branch never falls back to the CHAR-cap warning')
    assert(csvBranch.includes("parsed.reason === 'rows'"), "#158 the row reason is what selects the row-cap warning")

    // (d) the renderer copy for that code: both locales quote 2000 rows, neither says char
    const env = uploadWarning(UPLOAD_WARN_CSV_ROWS, { name: 'rows-2000.csv', rows: 2001, limit: 2000 })
    const [zhLine] = localizeUploadWarnings([env], 'zh')
    const [enLine] = localizeUploadWarnings([env], 'en')
    assert(zhLine.includes('2000') && !zhLine.includes('字符'), `#158 zh toast names rows, not characters (got ${zhLine})`)
    assert(enLine.includes('2000') && !/char/i.test(enLine), `#158 en toast names rows, not characters (got ${enLine})`)

    // (e) the card face: a `file` card WITH its notice is informational; a corrupt
    // `spreadsheet` draft (no notice) keeps the true error face.
    const notice = { name: 'rows-2000.csv', rows: 2001, limit: CSV_SPREADSHEET_MAX_ROWS }
    assert(sheetFallbackKind(null, notice) === 'file', `#158 file card + notice ⇒ informational face (got ${sheetFallbackKind(null, notice)})`)
    assert(sheetFallbackKind({ type: 'file', path: 'uploads/rows-2000.csv' }, notice) === 'file', '#158 a type:file draft + notice ⇒ informational face')
    assert(sheetFallbackKind(null, null) === 'unreadable', `#158 no notice ⇒ the true error face (got ${sheetFallbackKind(null, null)})`)
    assert(sheetFallbackKind({ type: 'spreadsheet', columns: [], rows: [] }) === 'sheet', '#158 a spreadsheet draft still renders the grid')

    // (e2) the shell's `case 'file'` branch is what HANDS the notice over. Without this the
    // helper above is dead code and the card shows the error face again. Asserted on source
    // shape because ArtifactEditorShell.tsx pulls in pdfjs CSS and cannot be imported here.
    const shellSrc = readFileSync(
      new URL('../../renderer/src/output/editors/ArtifactEditorShell.tsx', import.meta.url),
      'utf8',
    )
    assert(/const notice = fileNoticeFor\(/.test(shellSrc), '#158 shell derives the notice via fileNoticeFor(...)')
    assert(/\{\.\.\.\(notice \? \{ fileNotice: notice \} : \{\}\)\}/.test(shellSrc), '#158 shell passes fileNotice to CsvEditor when present')
    const csvEditorSrc = readFileSync(
      new URL('../../renderer/src/output/editors/CsvEditor.tsx', import.meta.url),
      'utf8',
    )
    assert(/fileNotice\?:\s*\{\s*name:\s*string;\s*rows\?:\s*number;\s*limit:\s*number\s*\}/.test(csvEditorSrc), '#158 CsvEditor takes exactly ONE optional fileNotice prop object')
    // ONE prop object, not one prop per fact: the Props interface declares `fileNotice` and no
    // sibling `fileName`/`rowCount`/`limit` props.
    const propsBlock = csvEditorSrc.match(/interface Props \{[\s\S]*?\n\}/)?.[0] ?? ''
    assert((propsBlock.match(/fileNotice\?:/g) ?? []).length === 1, '#158 Props declares fileNotice exactly once')
    assert(!/^\s*(fileName|rowCount|csvRows|limit)\??:/m.test(propsBlock), '#158 no per-fact sibling props on CsvEditor')
    const i18nSrc = readFileSync(new URL('../../renderer/src/i18n/i18n.ts', import.meta.url), 'utf8')
    assert(csvEditorSrc.includes("t(locale, 'editor.csv.keptOriginal')"), '#158 informational face says the original file is kept')
    assert(/"editor\.csv\.keptOriginal":\s*"已按原文件保留"/.test(i18nSrc) && /"editor\.csv\.keptOriginal":\s*"Kept as the original file"/.test(i18nSrc), '#158 i18n maps editor.csv.keptOriginal to zh/en kept-original copy')
    assert(/sheetFallbackKind\(draft, fileNotice\)/.test(csvEditorSrc), '#158 the component branches on sheetFallbackKind')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('officeIngest.selfcheck: all passed')
