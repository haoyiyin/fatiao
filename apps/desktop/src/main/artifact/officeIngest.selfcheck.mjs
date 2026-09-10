/**
 * Run: node apps/desktop/src/main/artifact/officeIngest.selfcheck.mjs
 * Pure sanitize + exceljs parse. No electron / officecli.
 */
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import ExcelJS from 'exceljs'
import {
  sanitizeOfficeHtml,
  ensurePptxDeck,
  parseXlsxFirstSheet,
} from './officeHtmlSanitize.ts'
import { ingestOfficeHtml } from './officeIngest.ts'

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

console.log('officeIngest.selfcheck: all passed')
