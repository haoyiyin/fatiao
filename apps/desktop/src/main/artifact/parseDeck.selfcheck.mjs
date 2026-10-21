/**
 * Run: node apps/desktop/src/main/artifact/parseDeck.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { createHash } from 'crypto'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { parseDeck } = await jiti.import('./parseDeck.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function approx(a, b, eps = 0.02) { return Math.abs(a - b) <= eps }

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'

async function buildPptxAdvanced(opts) {
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
  const slides = opts.slides
  const sldIdOrder = opts.sldIdOrder
  const cx = opts.cx ?? 12192000
  const cy = opts.cy ?? 6858000
  const hasSldSz = opts.hasSldSz !== false
  const sldSzTag = hasSldSz ? `<p:sldSz cx="${cx}" cy="${cy}"/>` : ''
  const sldIdXml = (sldIdOrder ?? slides.map((_, i) => `rId${i + 1}`)).map((rid, i) => `<p:sldId id="${256 + i}" r:id="${rid}"/>`).join('')
  zip.file('ppt/presentation.xml', `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}">${sldSzTag}<p:sldIdLst>${sldIdXml}</p:sldIdLst></p:presentation>`)
  const rels = slides.map((_, i) => {
    const rid = sldIdOrder ? sldIdOrder[i] : `rId${i + 1}`
    let targetSlideNum
    if (sldIdOrder) { const m = /^rId(\d+)$/.exec(rid); targetSlideNum = m ? parseInt(m[1], 10) : i + 1 } else targetSlideNum = i + 1
    return `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${targetSlideNum}.xml"/>`
  }).join('')
  zip.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`)
  for (let i = 0; i < slides.length; i++) {
    const s = opts.slides[i]
    zip.file(`ppt/slides/slide${i + 1}.xml`, typeof s === 'string' ? s : s.xml)
    // per-slide rels
    const customRels = opts.slides[i] && typeof opts.slides[i] === 'object' && opts.slides[i].rels ? opts.slides[i].rels : null
    if (customRels) {
      zip.file(`ppt/slides/_rels/slide${i + 1}.xml.rels`, customRels)
    } else {
      zip.file(`ppt/slides/_rels/slide${i + 1}.xml.rels`, `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`)
    }
    // optional media files for image tests
    if (opts.slides[i] && typeof opts.slides[i] === 'object' && opts.slides[i].media) {
      for (const mm of opts.slides[i].media) zip.file(mm.path, mm.bytes)
    }
  }
  // layouts
  const layoutXml = opts.layoutXml ?? `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldLayout>`
  const layoutAlt = opts.layoutXmlAlt ?? null
  zip.file('ppt/slideLayouts/slideLayout1.xml', layoutXml)
  if (layoutAlt) zip.file('ppt/slideLayouts/slideLayout2.xml', layoutAlt)
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`)
  const masterXml = opts.masterXml ?? `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldMaster>`
  zip.file('ppt/slideMasters/slideMaster1.xml', masterXml)
  if (opts.themeXml !== undefined) {
    if (opts.themeXml !== null) zip.file('ppt/theme/theme1.xml', opts.themeXml)
  } else {
    zip.file('ppt/theme/theme1.xml', `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:accent1><a:srgbClr val="FF0000"/></a:accent1></a:clrScheme></a:themeElements></a:theme>`)
  }
  // extra media at ppt/media
  if (opts.extraMedia) for (const mm of opts.extraMedia) zip.file(mm.path, mm.bytes)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pd-'))
  const p = join(dir, 'test.pptx')
  writeFileSync(p, buf)
  return p
}

function tmpFile(name, buf) {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pd-'))
  const p = join(dir, name)
  writeFileSync(p, buf)
  return p
}

function slideXmlSimple({ bg, texts, fontColor }) {
  const bgBlock = bg ? `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bg}"/></a:solidFill></p:bgPr></p:bg>` : ''
  const spBlocks = (texts ?? []).map((t, idx) => {
    const fc = fontColor ? `<a:solidFill><a:srgbClr val="${fontColor}"/></a:solidFill>` : ''
    return `<p:sp><p:nvSpPr><p:cNvPr id="${2 + idx}" name="Text ${idx}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${548640 + idx * 1000}" y="${320040 + idx * 10000}"/><a:ext cx="2000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1200">${fc}</a:rPr><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp>`
  }).join('')
  return `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld>${bgBlock}<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>${spBlocks}</p:spTree></p:cSld></p:sld>`
}

function hexLum(hex) {
  let h = hex.replace(/^#/, '').toUpperCase()
  if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2]
  const r = parseInt(h.slice(0, 2), 16); const g = parseInt(h.slice(2, 4), 16); const b = parseInt(h.slice(4, 6), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

// ── 1. Real slide size 16:9 + 4:3 and version===2 ──
{
  const xml = slideXmlSimple({ bg: 'FFFFFF', texts: ['hi'] })
  const p16 = await buildPptxAdvanced({ slides: [xml], cx: 12192000, cy: 6858000 })
  const m16 = await parseDeck(p16)
  assert(m16 !== null && m16.version === 2, `1a version 2 got ${m16?.version}`)
  assert(m16.width === 1280 && m16.height === 720, `1b 16:9 1280x720 got ${m16.width}x${m16.height}`)
  const p43 = await buildPptxAdvanced({ slides: [xml], cx: 9144000, cy: 6858000 })
  const m43 = await parseDeck(p43)
  assert(m43.width === 960 && m43.height === 720, `1c 4:3 960x720 got ${m43.width}x${m43.height}`)
  const pDef = await buildPptxAdvanced({ slides: [xml], hasSldSz: false })
  const mDef = await parseDeck(pDef)
  assert(mDef.width === 1280 && mDef.height === 720, `1d fallback 1280x720 got ${mDef.width}x${mDef.height}`)
}

// ── 2. paras with runs/bullets, lines consistent ──
{
  const sld = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="12192000" cy="6858000"/></a:xfrm></p:spPr>
  <p:txBody><a:bodyPr/><a:lstStyle/>
    <a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:rPr b="1" sz="1800"/><a:t>Hello</a:t></a:r><a:r><a:rPr i="1"/><a:t>World</a:t></a:r></a:p>
    <a:p><a:pPr lvl="1" algn="ctr"><a:buNone/></a:pPr><a:r><a:rPr/><a:t>Second</a:t></a:r></a:p>
  </p:txBody></p:sp>
  </p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [sld] })
  const m = await parseDeck(p)
  assert(m !== null && m.slides.length === 1, '2a parses')
  const b = m.slides[0].blocks[0]
  assert(b.paras && b.paras.length === 2, `2b 2 paras got ${b.paras?.length}`)
  assert(b.paras[0].runs[0].text === 'Hello' && b.paras[0].runs[0].bold === true, `2c run bold`)
  assert(b.paras[0].runs[1].italic === true, `2d italic`)
  assert(b.paras[0].bullet === true && b.paras[0].level === 0, `2e bullet lvl0`)
  assert(b.paras[1].align === 'ctr', `2f align ctr got ${b.paras[1]?.align}`)
  const expectedLines = b.paras.map(pr => pr.runs.map(r => r.text).join(''))
  assert(JSON.stringify(b.lines) === JSON.stringify(expectedLines), `2g lines consistent got ${JSON.stringify(b.lines)} vs ${JSON.stringify(expectedLines)}`)
  assert(b.lines[0] === 'HelloWorld' && b.lines[1] === 'Second', `2h lines content`)
}

// ── 3. placeholder with no text, layout placeholder has text → layout text is NOT slide content ──
{
  // slide has placeholder title with empty txBody, layout has title with text.
  // OOXML inherits placeholder FORMATTING, not text: layout placeholder literals are PowerPoint's
  // editing prompts and must never become blocks (E5 fix; sections 18/19 cover the prompt shapes).
  const slidePlaceholderEmpty = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t></a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld></p:sld>`
  const layoutWithTitle = `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>LayoutTitleText</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>`
  const p = await buildPptxAdvanced({ slides: [slidePlaceholderEmpty], layoutXml: layoutWithTitle })
  const m = await parseDeck(p)
  assert(m !== null, '3a parses')
  const allText = m.slides[0].blocks.flatMap(b => b.lines).join(' ')
  assert(!allText.includes('LayoutTitleText'), `3b layout placeholder text not inherited got ${JSON.stringify(allText)}`)
}

// ── 4. placeholder with no explicit box → geometry resolved (concrete percents) ──
{
  const offExt = `<a:off x="1524000" y="685800"/><a:ext cx="6096000" cy="1714500"/>`
  const layoutGeom = `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm>${offExt}</a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>BodyLayout</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sldLayout>`
  // slide placeholder without spPr/xfrm at all
  const slideNoBox = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>HelloFromSlide</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [slideNoBox], layoutXml: layoutGeom })
  const m = await parseDeck(p)
  assert(m !== null && m.slides[0].blocks.length >= 1, '4a has block')
  const b = m.slides[0].blocks[0]
  // 1524000/12192000*100=12.5, 685800/6858000*100=10, 6096000/12192000*100=50, 1714500/6858000*100=25
  assert(approx(b.x, 12.5) && approx(b.y, 10) && approx(b.w, 50) && approx(b.h, 25), `4b percents 12.5/10/50/25 got ${b.x.toFixed(2)}/${b.y.toFixed(2)}/${b.w.toFixed(2)}/${b.h.toFixed(2)}`)
}

// ── 5. group containing text shape → appears exactly once ──
{
  const grpSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
  <p:sp><p:nvSpPr><p:cNvPr id="2" name="TopText"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2000000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>TopLevel</a:t></a:r></a:p></p:txBody></p:sp>
  <p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>
    <p:sp><p:nvSpPr><p:cNvPr id="3" name="GroupedShape"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="500" y="0"/><a:ext cx="200" cy="200"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>GroupedHello</a:t></a:r></a:p></p:txBody></p:sp>
  </p:grpSp>
  </p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [grpSlide] })
  const m = await parseDeck(p)
  const texts = m.slides[0].blocks.flatMap(b => b.lines).join('|')
  const countGrouped = (texts.match(/GroupedHello/g) || []).length
  assert(countGrouped === 1, `5 grouped exactly once got ${countGrouped} in ${JSON.stringify(texts)}`)
  assert(texts.includes('TopLevel'), '5 top still present')
}

// ── 6. table + chart ──
{
  const tableSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>
  <p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="10" name="tbl"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="1000"/><a:gridCol w="1000"/></a:tblGrid><a:tr><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>A</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>B</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr><a:tr><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>C</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>D</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>
  <p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>MyChart</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></a:graphicData></a:graphic></p:graphicFrame>
  </p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [tableSlide] })
  const m = await parseDeck(p)
  const tbl = m.slides[0].blocks.find(b => b.kind === 'table')
  assert(tbl && tbl.table && tbl.table.rows === 2 && tbl.table.cols === 2, `6a table 2x2 got ${tbl?.table?.rows}x${tbl?.table?.cols}`)
  assert(tbl.table.cells[0][0] === 'A' && tbl.table.cells[1][1] === 'D', `6b cells got ${JSON.stringify(tbl.table.cells)}`)
  const cht = m.slides[0].blocks.find(b => b.kind === 'chart')
  assert(cht && cht.kind === 'chart' && cht.chartLabel === 'MyChart', `6c chart got ${JSON.stringify(cht?.chartLabel)}`)
}

// ── 7. image with 40-hex mediaRef and alt ──
{
  const imgBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xAA, 0xBB])
  const sha1 = createHash('sha1').update(imgBytes).digest('hex')
  const pngRef = `${sha1}.png`
  const picSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>
  <p:pic><p:nvPicPr><p:cNvPr id="2" name="Pic" descr="MyAlt"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr></p:pic>
  </p:spTree></p:cSld></p:sld>`
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>`
  const p = await buildPptxAdvanced({ slides: [{ xml: picSlide, rels }], extraMedia: [{ path: 'ppt/media/image1.png', bytes: imgBytes }] })
  const m = await parseDeck(p)
  const img = m.slides[0].blocks.find(b => b.kind === 'image')
  assert(img && img.kind === 'image', `7a image block got ${img?.kind}`)
  assert(typeof img.mediaRef === 'string' && /^[0-9a-f]{40}\./.test(img.mediaRef), `7b 40hex ref got ${img.mediaRef}`)
  assert(img.mediaRef === pngRef, `7c sha1 matches got ${img.mediaRef} vs ${pngRef}`)
  assert(img.alt === 'MyAlt', `7d alt got ${JSON.stringify(img.alt)}`)
  // geometry from xdr:off/xdr:ext path is same a:off/a:ext — already tested via box present
  assert(Number.isFinite(img.x) && Number.isFinite(img.w), `7e geometry finite ${img.x}/${img.w}`)
}

// ── 7f. XDR oneCellAnchor uses ext dimensions and from offsets ──
// Cell anchoring now resolves the cell ORIGIN from the slide's own table grid (7g), so the fixture
// carries a grid; the anchor sits in cell (0,0) so the offsets below are still the whole position
// and every assertion here stays exactly as it was (10% / 10%, ext 50% / 25%).
{
  const imgBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xAA, 0xBB])
  const cell7f = `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>c</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`
  const grid7f = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="g"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="1219200" cy="685800"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="1000000"/><a:gridCol w="100000"/></a:tblGrid><a:tr h="600000">${cell7f}${cell7f}</a:tr><a:tr h="85800">${cell7f}${cell7f}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  const slide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${grid7f}<xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>1219200</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>685800</xdr:rowOff></xdr:from><xdr:ext cx="6096000" cy="1714500"/><p:pic><p:nvPicPr><p:cNvPr id="2" name="anchored" descr="XDR"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill></p:pic><xdr:clientData/></xdr:oneCellAnchor></p:spTree></p:cSld></p:sld>`
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>`
  const p = await buildPptxAdvanced({ slides: [{ xml: slide, rels }], extraMedia: [{ path: 'ppt/media/image1.png', bytes: imgBytes }] })
  const m = await parseDeck(p)
  const img = m.slides[0].blocks.find(b => b.kind === 'image')
  assert(img && img.kind === 'image', '7f XDR image found')
  assert(approx(img.x, 10) && approx(img.y, 10), `7f XDR from offsets map to percent got ${img.x}/${img.y}`)
  assert(approx(img.w, 50) && approx(img.h, 25), `7f XDR ext controls dimensions got ${img.w}/${img.h}`)
  const twoCell = slide.replace('oneCellAnchor', 'twoCellAnchor').replace('</xdr:from><xdr:ext', '</xdr:from><xdr:to><xdr:col>0</xdr:col><xdr:row>0</xdr:row></xdr:to><xdr:ext')
  const twoPath = await buildPptxAdvanced({ slides: [{ xml: twoCell, rels }], extraMedia: [{ path: 'ppt/media/image1.png', bytes: imgBytes }] })
  const twoModel = await parseDeck(twoPath)
  const twoImg = twoModel.slides[0].blocks.find(b => b.kind === 'image')
  assert(twoImg && approx(twoImg.w, 50) && approx(twoImg.h, 25), '7f same-cell twoCellAnchor uses ext dimensions')
}

// ── 7g. D1: a cell anchor's origin comes from the slide's own a:tbl grid ──
// a:tblGrid/a:gridCol/@w is EMU per column and a:tr/@h EMU per row; the cumulative sum of the
// preceding widths/heights is the anchored cell's top-left, so two files differing only in
// <xdr:col> must NOT parse to the same x (the old code set x = colOff, i.e. 0 for both).
{
  const imgBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xAA, 0xBB])
  const rels7g = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>`
  // 6 columns x 3000000 EMU = 18000000 EMU table (== slide width); 3 rows: first declared,
  // the next two have NO a:tr/@h -> they must inherit the previous resolved height, never NaN.
  const COLS = 6
  const COL_W = 3000000
  const ROW_H = 500000
  const SLIDE_W = COLS * COL_W
  const SLIDE_H = 3 * ROW_H
  const tc = `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>c</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`
  const grid = `<a:tblGrid>${`<a:gridCol w="${COL_W}"/>`.repeat(COLS)}</a:tblGrid>`
  const trs = `<a:tr h="${ROW_H}">${tc.repeat(COLS)}</a:tr><a:tr>${tc.repeat(COLS)}</a:tr><a:tr>${tc.repeat(COLS)}</a:tr>`
  const tblFrame = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="g"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="${SLIDE_W}" cy="${SLIDE_H}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/>${grid}${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  const anchorXml = ({ col, row, colOff = 0, rowOff = 0 }) => `<xdr:oneCellAnchor><xdr:from><xdr:col>${col}</xdr:col><xdr:colOff>${colOff}</xdr:colOff><xdr:row>${row}</xdr:row><xdr:rowOff>${rowOff}</xdr:rowOff></xdr:from><xdr:ext cx="609600" cy="250000"/><p:pic><p:nvPicPr><p:cNvPr id="2" name="anchored" descr="XDR"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill></p:pic><xdr:clientData/></xdr:oneCellAnchor>`
  const slide7g = (anchor) => `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${tblFrame}${anchor}</p:spTree></p:cSld></p:sld>`
  const tblFrameAt = (ox, oy) => `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="g"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${ox}" y="${oy}"/><a:ext cx="${SLIDE_W}" cy="${SLIDE_H}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/>${grid}${trs}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  const slide7gAt = (anchor, ox, oy) => `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${tblFrameAt(ox, oy)}${anchor}</p:spTree></p:cSld></p:sld>`
  const parse7gAt = async (anchor, ox, oy) => {
    const p = await buildPptxAdvanced({ slides: [{ xml: slide7gAt(anchor, ox, oy), rels: rels7g }], cx: SLIDE_W, cy: SLIDE_H, extraMedia: [{ path: 'ppt/media/image1.png', bytes: imgBytes }] })
    const m = await parseDeck(p)
    return m.slides[0].blocks.find(b => b.kind === 'image')
  }

  // EMU -> percent of the slide, the same arithmetic parseDeck uses. parseSlideSize round-trips
  // sldSz through whole px (EMU_PER_PX = 914400/96 = 9525), so the denominator is the round-tripped
  // slide width/height, not the raw table width — the cell origin itself is never rounded.
  const EMU_PER_PX = 914400 / 96
  const slideWEmu = Math.round(SLIDE_W / EMU_PER_PX) * EMU_PER_PX
  const slideHEmu = Math.round(SLIDE_H / EMU_PER_PX) * EMU_PER_PX
  const pctX = (emu) => (emu / slideWEmu) * 100
  const pctY = (emu) => (emu / slideHEmu) * 100

  // col=5, colOff=0 -> origin(5) = 5 * 3000000 EMU = 5/6 of the 18000000 EMU table width
  const parse7g = (anchor) => parse7gAt(anchor, 0, 0)
  const imgCol5 = await parse7g(anchorXml({ col: 5, row: 0 }))
  const imgCol0 = await parse7g(anchorXml({ col: 0, row: 0 }))
  assert(imgCol5 && approx(imgCol5.x, pctX(5 * COL_W), 0.01), `7g table-grid col=5 anchor x = 5/6 of table width got ${imgCol5?.x} want ${pctX(5 * COL_W)}`)
  assert(imgCol5 && imgCol0 && imgCol5.x > 0 && imgCol5.x > imgCol0.x, `7g table-grid col=5 x exceeds col=0 x got col5=${imgCol5?.x} col0=${imgCol0?.x}`)
  assert(imgCol0 && imgCol0.x === 0, `7g table-grid col=0 anchor x is only colOff got ${imgCol0?.x}`)

  // exact arithmetic: x = (origin(5) + colOff) / slideW * 100 — not a range
  const COL_OFF = 123456
  const imgOff = await parse7g(anchorXml({ col: 5, row: 0, colOff: COL_OFF }))
  const wantOff = pctX(5 * COL_W + COL_OFF)
  assert(imgOff && imgOff.x === wantOff, `7g table-grid col=5 + colOff x is exact EMU->percent arithmetic got ${imgOff?.x} want ${wantOff}`)

  // rows 1 and 2 have no a:tr/@h -> inherit the previous resolved row height (500000), never NaN
  const imgRow2 = await parse7g(anchorXml({ col: 0, row: 2 }))
  assert(imgRow2 && Number.isFinite(imgRow2.y) && approx(imgRow2.y, pctY(2 * ROW_H), 0.01), `7g missing a:tr/@h inherits previous row height got ${imgRow2?.y} want ${pctY(2 * ROW_H)}`)

  // the table need not sit at the slide origin. p:xfrm/a:off moves the whole table, and a cell anchor is
  // relative to the TABLE — so a table at (ox,oy) must shift the image by exactly (ox,oy). Without the frame
  // origin the table-at-origin and table-inset fixtures parse identically (that is how this gap was found).
  const OX = 2345678
  const OY = 1234567
  const imgInset = await parse7gAt(anchorXml({ col: 5, row: 0 }), OX, OY)
  const imgInsetOrigin = await parse7gAt(anchorXml({ col: 0, row: 0 }), OX, OY)
  assert(imgInset && imgInsetOrigin, `7g frame-offset fixtures parse to an image got ${JSON.stringify([imgInset, imgInsetOrigin])}`)
  assert(imgInset && imgInset.x === pctX(OX + 5 * COL_W) && imgInset.y === pctY(OY), `7g table frame origin is added to the cell origin got (${imgInset?.x},${imgInset?.y}) want (${pctX(OX + 5 * COL_W)},${pctY(OY)})`)
  // the frame offset must not silently re-enter through colOff: the delta between col0 and col5 stays one column
  assert(imgInset && imgInsetOrigin && imgInset.x - imgInsetOrigin.x === pctX(5 * COL_W) - pctX(0), `7g frame offset shifts every cell equally got delta ${imgInset && imgInsetOrigin && (imgInset.x - imgInsetOrigin.x)} want ${pctX(5 * COL_W)}`)

  // anchor on a slide with NO table: never invent (0,0) — box null so fallbackGeom places it
  const slideNoTbl = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${anchorXml({ col: 0, row: 0 })}</p:spTree></p:cSld></p:sld>`
  const pNoTbl = await buildPptxAdvanced({ slides: [{ xml: slideNoTbl, rels: rels7g }], extraMedia: [{ path: 'ppt/media/image1.png', bytes: imgBytes }] })
  let gridWarned = false
  const origWarn7g = console.warn
  console.warn = (...a) => { if (String(a[0]).includes('[parseDeck] cell anchor without a table grid; using fallback geometry')) gridWarned = true; origWarn7g(...a) }
  let mNoTbl
  try { mNoTbl = await parseDeck(pNoTbl) } finally { console.warn = origWarn7g }
  const imgNoTbl = mNoTbl.slides[0].blocks.find(b => b.kind === 'image')
  // fallbackGeom(0) = {x:8,y:6,w:84,h:8} — proof the anchor contributed no invented geometry
  assert(imgNoTbl && imgNoTbl.x === 8 && imgNoTbl.y === 6 && imgNoTbl.w === 84 && imgNoTbl.h === 8, `7g anchor without table grid leaves box null (fallback geometry) got ${JSON.stringify(imgNoTbl && { x: imgNoTbl.x, y: imgNoTbl.y, w: imgNoTbl.w, h: imgNoTbl.h })}`)
  assert(gridWarned === true, `7g anchor without table grid warns got ${gridWarned}`)
}

// ── 7h. two tables on ONE slide: an anchor maps against the CLOSEST PRECEDING table ──
// PowerPoint serialises an Excel paste as p:graphicFrame(table) followed by the xdr anchor carrying the
// pasted pictures, so one slide can hold two table+anchor runs. Resolving the grid once per slide (the old
// behaviour) mapped EVERY anchor against the first table: table B's col=1 landed on table A's column 1.
{
  const imgBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x11, 0x22])
  const rels7h = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>`
  // 12192000 x 6858000 EMU == 1280 x 720 px, so parseSlideSize round-trips sldSz unchanged and the
  // percent denominator below is the raw slide EMU (unlike 7g's deliberately odd sizes).
  const SLIDE_W = 12192000
  const SLIDE_H = 6858000
  const COL_W = 1000000
  const ROW_H = 500000
  const A_OX = 0
  const B_OX = 5000000
  const tc = `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>c</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`
  const tblAt = (ox) => `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="9" name="g"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${ox}" y="0"/><a:ext cx="${2 * COL_W}" cy="${2 * ROW_H}"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="${COL_W}"/><a:gridCol w="${COL_W}"/></a:tblGrid><a:tr h="${ROW_H}">${tc}${tc}</a:tr><a:tr h="${ROW_H}">${tc}${tc}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  const anchor7h = `<xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="500000" cy="250000"/><p:pic><p:nvPicPr><p:cNvPr id="2" name="anch" descr="TWOTABLE"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill></p:pic><xdr:clientData/></xdr:oneCellAnchor>`
  const slide7h = (...parts) => `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${parts.join('')}</p:spTree></p:cSld></p:sld>`
  const parse7h = async (...parts) => {
    const p = await buildPptxAdvanced({ slides: [{ xml: slide7h(...parts), rels: rels7h }], cx: SLIDE_W, cy: SLIDE_H, extraMedia: [{ path: 'ppt/media/image1.png', bytes: imgBytes }] })
    const m = await parseDeck(p)
    return m.slides[0].blocks.find(b => b.kind === 'image')
  }
  const pctX = (emu) => (emu / SLIDE_W) * 100
  const pct6 = (v) => Math.round(v * 1e6) / 1e6
  const wantA = pctX(A_OX + COL_W) // table A column 1 = 8.202099...%
  const wantB = pctX(B_OX + COL_W) // table B column 1 = 49.212598...%

  const single = await parse7h(tblAt(A_OX), anchor7h)
  assert(single && pct6(single.x) === pct6(wantA), `7h single-table col=1 baseline got ${single?.x} want ${wantA}`)

  const afterB = await parse7h(tblAt(A_OX), tblAt(B_OX), anchor7h)
  assert(afterB && pct6(afterB.x) === pct6(wantB), `7h two tables, anchor after table B resolves table B column 1 got ${afterB?.x} want ${wantB}`)
  assert(afterB && pct6(afterB.x) !== pct6(wantA), `7h anchor after table B is NOT table A column 1 got ${afterB?.x} (table A = ${wantA})`)
  assert(afterB && single && single.x !== afterB.x, `7h two-table anchor differs from the single-table anchor got ${afterB?.x} vs ${single?.x}`)

  // guard against "always take the LAST table": the anchor between the two tables still belongs to A
  const afterA = await parse7h(tblAt(A_OX), anchor7h, tblAt(B_OX))
  assert(afterA && pct6(afterA.x) === pct6(wantA), `7h two tables, anchor after table A resolves table A column 1 got ${afterA?.x} want ${wantA}`)

  // anchor BEFORE every table: no grid to map into — warn and stay on fallback geometry (fallbackGeom(0))
  let warned7h = false
  const origWarn7h = console.warn
  let imgBefore
  console.warn = (...a) => { if (String(a[0]).includes('[parseDeck] cell anchor without a table grid; using fallback geometry')) warned7h = true; origWarn7h(...a) }
  try { imgBefore = await parse7h(anchor7h, tblAt(A_OX), tblAt(B_OX)) } finally { console.warn = origWarn7h }
  assert(imgBefore && imgBefore.x === 8 && imgBefore.y === 6 && imgBefore.w === 84 && imgBefore.h === 8, `7h anchor before every table leaves box null (fallback geometry) got ${JSON.stringify(imgBefore && { x: imgBefore.x, y: imgBefore.y, w: imgBefore.w, h: imgBefore.h })}`)
  assert(warned7h === true, `7h anchor before every table warns got ${warned7h}`)
}

// ── 8. garbage slide XML skipped without throwing ──
{
  const good = slideXmlSimple({ bg: 'FFFFFF', texts: ['GoodSlide'] })
  const garbage = `<<< not xml at all >>>`
  const p = await buildPptxAdvanced({ slides: [garbage, good] })
  let m
  try { m = await parseDeck(p) } catch (e) { assert(false, `8 should not throw got ${e}`) }
  assert(m !== null && m.slides.length === 2, `8a 2 slides got ${m.slides?.length}`)
  // first is garbage -> empty blocks, second has GoodSlide
  assert(m.slides[1].blocks.some(b => b.lines.join(' ').includes('GoodSlide')), `8b good slide preserved got ${JSON.stringify(m.slides[1].blocks.map(b=>b.lines))}`)
  // first should be empty but not crash
  assert(Array.isArray(m.slides[0].blocks), '8c garbage is empty-content slide')
}

// ── 9. namespace-prefix robustness ──
{
  const Xp = P, Xa = A
  const altSlide = `<?xml version="1.0"?><x:sld xmlns:x="${Xp}" xmlns:y="${Xa}" xmlns:r="${R}"><x:cSld><x:spTree><x:nvGrpSpPr><x:cNvPr id="1" name=""/><x:cNvGrpSpPr/><x:nvPr/></x:nvGrpSpPr><x:grpSpPr><y:xfrm><y:off x="0" y="0"/><y:ext cx="0" cy="0"/></y:xfrm></x:grpSpPr><x:sp><x:nvSpPr><x:cNvPr id="2" name="Alt"/><x:cNvSpPr/><x:nvPr/></x:nvSpPr><x:spPr><y:xfrm><y:off x="3048000" y="1714500"/><y:ext cx="6096000" cy="3429000"/></y:xfrm></x:spPr><x:txBody><y:bodyPr/><y:lstStyle/><y:p><y:r><y:t>AltPrefixText</y:t></y:r></y:p></x:txBody></x:sp></x:spTree></x:cSld></x:sld>`
  const p = await buildPptxAdvanced({ slides: [altSlide], cx: 12192000, cy: 6858000, themeXml: `<?xml version="1.0"?><y:theme xmlns:y="${Xa}"><y:themeElements><y:clrScheme name="Office"><y:accent1><y:srgbClr val="112233"/></y:accent1></y:clrScheme></y:themeElements></y:theme>` })
  const m = await parseDeck(p)
  assert(m !== null && m.slides[0].blocks.length >= 1, '9a alt prefix parses')
  const txt = m.slides[0].blocks.flatMap(b => b.lines).join(' ')
  assert(txt.includes('AltPrefixText'), `9b alt text got ${JSON.stringify(txt)}`)
}

// ── 10. old guarantees still hold (bg scope, order, fallback, corrupt null) ──
{
  // bg scope: stray before bg not picked
  const xml = slideXmlSimple({ bg: '112233', texts: ['hi'] })
  // fallback
  const xmlNoBg = slideXmlSimple({ bg: null, texts: ['fallback test'] })
  const p = await buildPptxAdvanced({ slides: [xmlNoBg] })
  const m = await parseDeck(p)
  assert(m.slides[0].bg === 'FFFFFF', `10a fallback FFFFFF got ${m.slides[0].bg}`)
  // order
  const s1 = slideXmlSimple({ bg: 'FFFFFF', texts: ['SLIDE_A'] })
  const s2 = slideXmlSimple({ bg: 'FFFFFF', texts: ['SLIDE_B'] })
  const s3 = slideXmlSimple({ bg: 'FFFFFF', texts: ['SLIDE_C'] })
  const p2 = await buildPptxAdvanced({ slides: [s1, s2, s3], sldIdOrder: ['rId3', 'rId1', 'rId2'] })
  const m2 = await parseDeck(p2)
  const texts = m2.slides.map(s => s.blocks[0]?.lines[0] ?? '')
  assert(texts[0] === 'SLIDE_C' && texts[1] === 'SLIDE_A' && texts[2] === 'SLIDE_B', `10b order got ${texts.join(',')}`)
  // corrupt null
  const bad = tmpFile('notzip.bin', Buffer.from('not a zip'))
  const r1 = await parseDeck(bad)
  assert(r1 === null, '10c corrupt null')
  const JSZip = (await import('jszip')).default
  const z = new JSZip()
  z.file('ppt/slides/slide1.xml', slideXmlSimple({ bg: 'FFFFFF', texts: ['hi'] }))
  const buf = await z.generateAsync({ type: 'nodebuffer' })
  const p3 = tmpFile('nopres.pptx', buf)
  const r3 = await parseDeck(p3)
  assert(r3 === null, '10d missing presentation null')
}

// 11. group table before top-level chart — positional desync regression + absolute Target order + caps warn + rejected ext placeholder
{
  // absolute Target order
  {
    const sA = slideXmlSimple({ bg: 'FFFFFF', texts: ['AAA'] })
    const sB = slideXmlSimple({ bg: 'FFFFFF', texts: ['BBB'] })
    const JSZip2 = (await import('jszip')).default
    const zip = new JSZip2()
    zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`)
    zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
    zip.file('ppt/presentation.xml', `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>`)
    zip.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide1.xml"/></Relationships>`)
    zip.file('ppt/slides/slide1.xml', sB)
    zip.file('ppt/slides/slide2.xml', sA)
    zip.file('ppt/slides/_rels/slide1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`)
    zip.file('ppt/slides/_rels/slide2.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`)
    zip.file('ppt/slideLayouts/slideLayout1.xml', `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldLayout>`)
    zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`)
    zip.file('ppt/slideMasters/slideMaster1.xml', `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldMaster>`)
    zip.file('ppt/theme/theme1.xml', `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1></a:clrScheme></a:themeElements></a:theme>`)
    const buf = await zip.generateAsync({ type: 'nodebuffer' })
    const pp = tmpFile('abs.pptx', buf)
    const mm = await parseDeck(pp)
    assert(mm && mm.slides[0].blocks[0]?.lines[0]==='AAA' && mm.slides[1].blocks[0]?.lines[0]==='BBB', `11a absolute Target order AAA/BBB got ${mm?.slides.map(s=>s.blocks[0]?.lines[0]).join('/')}`)
  }
  // group table before top-level chart — chart keeps its geometry/label
  {
    const grpTbl = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="20" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr><p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="21" name="tblInGrp"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="3048000" cy="1714500"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="1000"/></a:tblGrid><a:tr><a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>GTcell</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame></p:grpSp>`
    const chartTop = `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="6096000" y="0"/><a:ext cx="3048000" cy="1714500"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>TopChart</a:t></a:r></a:p></c:rich></c:tx></c:title></c:chart></a:graphicData></a:graphic></p:graphicFrame>`
    const slideGF = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${grpTbl}${chartTop}</p:spTree></p:cSld></p:sld>`
    const p = await buildPptxAdvanced({ slides: [slideGF] })
    const m = await parseDeck(p)
    const charts = m.slides[0].blocks.filter(b=>b.kind==='chart')
    assert(charts.length===1 && charts[0].chartLabel==='TopChart', `11b chart kept label got ${JSON.stringify(charts.map(c=>c.chartLabel))}`)
    assert(approx(charts[0].x,50,0.5), `11c chart x 50 got ${charts[0].x}`)
    const tables = m.slides[0].blocks.filter(b=>b.kind==='table')
    assert(tables.length===0, `11d group table not leaked to top-level got ${tables.length}`)
  }
  // rejected extension -> placeholder (no bad ref)
  {
    const badBytes = Buffer.from([1,2,3,4])
    const picSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:pic><p:nvPicPr><p:cNvPr id="2" name="Pic" descr="Alt"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr></p:pic></p:spTree></p:cSld></p:sld>`
    const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/bad.tif"/></Relationships>`
    const pp = await buildPptxAdvanced({ slides: [{ xml: picSlide, rels }], extraMedia: [{ path: 'ppt/media/bad.tif', bytes: badBytes }] })
    const mm = await parseDeck(pp)
    const blk = mm.slides[0].blocks[0]
    assert(!blk.mediaRef || !blk.mediaRef.endsWith('.tif'), `11e tif not emitted as mediaRef got ${blk.mediaRef}`)
    assert(blk.kind!=='image' || !blk.mediaRef, `11f rejected ext no bad ref`)
  }
  // caps warn (exercise path, assert output has blocks)
  {
    const many = Array.from({length:210}, (_,i)=> `<p:sp><p:nvSpPr><p:cNvPr id="${10+i}" name="S${i}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>T${i}</a:t></a:r></a:p></p:txBody></p:sp>`).join('')
    const bigSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${many}</p:spTree></p:cSld></p:sld>`
    const p = await buildPptxAdvanced({ slides: [bigSlide] })
    let warned=false
    const origWarn=console.warn; console.warn=(...a)=>{ if(String(a[0]).includes('MAX_BLOCKS')) warned=true; origWarn(...a) }
    const m = await parseDeck(p)
    console.warn=origWarn
    assert(m.slides[0].blocks.length===200, `11g cap 200 got ${m.slides[0].blocks.length}`)
    assert(warned===true, `11h warn emitted`)
  }
}

// 12. text-less decoration shape with solid fill + geom still produces a block (user complaint)
{
  const deco = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Deco"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="123456"/></a:solidFill></p:spPr></p:sp>`
  const decoSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${deco}</p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [decoSlide] })
  const m = await parseDeck(p)
  assert(m.slides[0].blocks.length===1, `12a text-less deco one block got ${m.slides[0].blocks.length}`)
  const bl = m.slides[0].blocks[0]
  assert(bl.fill && bl.fill.kind==='solid' && bl.fill.color==='#123456', `12b fill got ${JSON.stringify(bl.fill)}`)
  assert(bl.geom==='rect', `12c geom rect got ${bl.geom}`)
  assert(Array.isArray(bl.lines) && bl.lines.length===0, `12d lines empty got ${JSON.stringify(bl.lines)}`)
}

// 13. group text-less shape inherits transform/fill
{
  const grpDeco = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="3" name="InnerDeco"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="500" cy="500"/></a:xfrm><a:solidFill><a:srgbClr val="AABBCC"/></a:solidFill></p:spPr></p:sp></p:grpSp>`
  const slideG = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${grpDeco}</p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [slideG] })
  const m = await parseDeck(p)
  assert(m.slides[0].blocks.length===1, `13a group deco one block got ${m.slides[0].blocks.length}`)
  assert(m.slides[0].blocks[0].fill && m.slides[0].blocks[0].fill.color==='#AABBCC', `13b group fill got ${JSON.stringify(m.slides[0].blocks[0].fill)}`)
}

// 14. clrMap: bg1 role remapped to accent1 via slideMaster clrMap resolves gradFill schemeClr val="bg1" to theme hex FF9900
{
  const themeXml = `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="FF9900"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2></a:clrScheme></a:themeElements></a:theme>`
  const masterXml = `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:clrMap bg1="accent1" tx1="dk1" bg2="lt1" tx2="dk1" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:cSld><p:spTree></p:spTree></p:cSld></p:sldMaster>`
  const gradDeco = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="GradDeco"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></a:xfrm><a:gradFill><a:gsLst><a:gs pos="0"><a:schemeClr val="bg1"/></a:gs><a:gs pos="100000"><a:schemeClr val="bg1"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill></p:spPr></p:sp>`
  const sld = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${gradDeco}</p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [sld], themeXml, masterXml })
  const m = await parseDeck(p)
  assert(m && m.slides.length === 1, '14a clrMap grad parse')
  const blk = m.slides[0].blocks[0]
  assert(blk && blk.fill && blk.fill.kind === 'gradient', `14b gradient fill got ${JSON.stringify(blk?.fill)}`)
  assert(blk.fill.color === '#FF9900', `14c bg1->accent1 #FF9900 got ${blk.fill.color}`)
  assert(blk.fill.color2 === '#FF9900', `14d second stop also #FF9900 got ${blk.fill.color2}`)
}

// 15. bg picture (p:bg p:bgPr a:blipFill r:embed) -> bgMediaRef resolved via rels (DOM helper, not regex)
{
  const imgBytes = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0xCC, 0xDD])
  const sha1 = createHash('sha1').update(imgBytes).digest('hex')
  const expectedRef = `${sha1}.png`
  const bgPicSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></a:blipFill></p:bgPr></p:bg><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld></p:sld>`
  const rels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image1.png"/></Relationships>`
  const p = await buildPptxAdvanced({ slides: [{ xml: bgPicSlide, rels }], extraMedia: [{ path: 'ppt/media/image1.png', bytes: imgBytes }] })
  const m = await parseDeck(p)
  assert(m && m.slides.length === 1, '15a bg pic parse')
  assert(m.slides[0].bgMediaRef === expectedRef, `15b bgMediaRef ${expectedRef} got ${m.slides[0].bgMediaRef}`)
}

// 16. attribute-order robustness: r:id AFTER id in p:sldId AND .rels attributes in shuffled order (DOM parse, not regex)
{
  const sA = slideXmlSimple({ bg: 'FFFFFF', texts: ['AAA'] })
  const sB = slideXmlSimple({ bg: 'FFFFFF', texts: ['BBB'] })
  const JSZip16 = (await import('jszip')).default
  const zip = new JSZip16()
  zip.file('[Content_Types].xml', `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>`)
  // r:id AFTER id; .rels Id AFTER Type/Target (first) and Target/Id/Type shuffled (second)
  zip.file('ppt/presentation.xml', `<?xml version="1.0"?><p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:sldSz cx="12192000" cy="6858000"/><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>`)
  zip.file('ppt/_rels/presentation.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="/ppt/slides/slide2.xml" Id="rId2"/><Relationship Target="/ppt/slides/slide1.xml" Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide"/></Relationships>`)
  zip.file('ppt/slides/slide1.xml', sB)
  zip.file('ppt/slides/slide2.xml', sA)
  zip.file('ppt/slides/_rels/slide1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`)
  zip.file('ppt/slides/_rels/slide2.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`)
  zip.file('ppt/slideLayouts/slideLayout1.xml', `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldLayout>`)
  zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels', `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`)
  zip.file('ppt/slideMasters/slideMaster1.xml', `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree></p:spTree></p:cSld></p:sldMaster>`)
  zip.file('ppt/theme/theme1.xml', `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1></a:clrScheme></a:themeElements></a:theme>`)
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  const pp = tmpFile('attrorder.pptx', buf)
  const mm = await parseDeck(pp)
  const order = mm?.slides.map(s => s.blocks[0]?.lines[0]).join('/')
  assert(order === 'AAA/BBB', `16 attribute-order slide order AAA/BBB got ${order}`)
}

// ── 17. fallback a:t extraction decodes non-BMP numeric char refs (no blocks path) ──
{
  // Empty spTree (no sp/pic/graphicFrame) → main path yields zero blocks → legacy generic
  // <a:t> regex fallback runs. A stray <a:t> carrying an astral emoji numeric char ref must
  // decode to the real codepoint, not String.fromCharCode-truncated U+F5A5.
  const slide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><mc:AlternateContent><mc:Choice Requires="a"><a:t>&#128421;&#65039;</a:t></mc:Choice></mc:AlternateContent></p:sld>`
  const p = await buildPptxAdvanced({ slides: [slide] })
  const m = await parseDeck(p)
  assert(m !== null, '17a fallback slide parses')
  const allLines = m.slides[0].blocks.flatMap(b => b.lines)
  assert(allLines.length === 1, `17b fallback extracted exactly 1 line got ${JSON.stringify(allLines)}`)
  assert(allLines[0] === '🖥️', `17c fallback astral emoji decoded (got ${JSON.stringify(allLines[0])}, codepoints ${Array.from(allLines[0]).map(c => 'U+' + c.codePointAt(0).toString(16).toUpperCase()).join(' ')})`)
}

// ── 18. master/layout placeholder prompt text must never leak into the slide (E5) ──
{
  const phSp = (id, type, text) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${type}"/><p:cNvSpPr/><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`
  const decoSp = `<p:sp><p:nvSpPr><p:cNvPr id="99" name="Brand"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="6000000"/><a:ext cx="6096000" cy="500000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="123456"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>LAYOUT_BRAND</a:t></a:r></a:p></p:txBody></p:sp>`
  const foreignNsDecoSp = `<p:sp><p:nvSpPr><p:cNvPr id="98" name="NsDeco"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="500000"/></a:xfrm><x:ph xmlns:x="http://example.com/ext"/></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>NS_DECO_TEXT</a:t></a:r></a:p></p:txBody></p:sp>`
  const layoutXml = `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${phSp(2, 'title', 'Click to edit layout title')}${phSp(3, 'body', 'Click to edit layout text styles')}${decoSp}${foreignNsDecoSp}</p:spTree></p:cSld></p:sldLayout>`
  const masterXml = `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${phSp(2, 'title', 'Click to edit Master title style')}${phSp(3, 'body', 'Click to edit Master text styles')}</p:spTree></p:cSld></p:sldMaster>`
  const slide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Real Slide Title</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [slide], layoutXml, masterXml })
  const m = await parseDeck(p)
  assert(m !== null && m.slides.length === 1, '18a parses')
  const all = m.slides[0].blocks.flatMap(b => b.lines).join(' | ')
  assert(all.includes('Real Slide Title'), `18b real title kept got ${JSON.stringify(all)}`)
  assert(!all.includes('Click to edit'), `18c master/layout prompt text dropped got ${JSON.stringify(all)}`)
  assert(all.includes('LAYOUT_BRAND'), `18d non-placeholder layout shape still merged got ${JSON.stringify(all)}`)
  assert(all.includes('NS_DECO_TEXT'), `18e foreign-namespace <x:ph/> descendant does not mark shape as placeholder got ${JSON.stringify(all)}`)
  // alternate prefix bound to the presentationml namespace must still drop placeholder shapes (xmlns-resolved)
  const altLayoutXml = `<?xml version="1.0"?><q:sldLayout xmlns:q="${P}"><q:cSld><q:spTree><q:sp><q:nvSpPr><q:cNvPr id="2" name="Title"/><q:cNvSpPr/><q:nvPr><q:ph type="title"/></q:nvPr></q:nvSpPr><q:spPr><a:xfrm xmlns:a="${A}"><a:off x="0" y="0"/><a:ext cx="6096000" cy="1000000"/></a:xfrm></q:spPr><q:txBody><q:bodyPr/><q:lstStyle/><q:p><q:r><q:t>ALT_PREFIX_PROMPT</q:t></q:r></q:p></q:txBody></q:sp></q:spTree></q:cSld></q:sldLayout>`
  const pa = await buildPptxAdvanced({ slides: [slide], layoutXml: altLayoutXml, masterXml })
  const ma = await parseDeck(pa)
  assert(ma !== null && ma.slides.length === 1, '18f parses')
  const allA = ma.slides[0].blocks.flatMap(b => b.lines).join(' | ')
  assert(!allA.includes('ALT_PREFIX_PROMPT'), `18f alt-prefix layout placeholder dropped got ${JSON.stringify(allA)}`)
}

// ── 19. real-template placeholder prompts must not reach slide content (E5 round-2 review) ──
// PowerPoint's default template carries the prompt literals in the LAYOUT placeholders (grep
// '<a:t>Click to edit' hits default-template slideLayouts 1-6 / 8-11) and real decks type their
// placeholders explicitly (subTitle always, body as type="body" idx="1"), so the layout
// TEXT-INHERITANCE path leaked them. Live python-pptx repro of the two fixtures below used to return
// ["PYPPTX REAL TITLE","Click to edit Master subtitle style"] and
// ["CONTENT TITLE","Click to edit Master text styles","Second level",...]. ──
{
  const phSpTexts = (id, type, idx, texts) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${type}${idx}"/><p:cNvSpPr/><p:nvPr><p:ph type="${type}"${idx ? ` idx="${idx}"` : ''}/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>${texts.map((t) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`
  const phSpEmpty = (id, type, idx) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${type}${idx}"/><p:cNvSpPr/><p:nvPr><p:ph type="${type}"${idx ? ` idx="${idx}"` : ''}/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></p:txBody></p:sp>`
  const masterXml = `<?xml version="1.0"?><p:sldMaster xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${phSpTexts(2, 'title', null, ['Click to edit Master title style'])}${phSpTexts(3, 'body', null, ['Click to edit Master text styles', 'Second level', 'Third level'])}</p:spTree></p:cSld></p:sldMaster>`
  // case A: title slide — filled ctrTitle + empty explicit subTitle (real layout 0 shape)
  const layout1 = `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${phSpTexts(2, 'ctrTitle', null, ['Click to edit Master title style'])}${phSpTexts(3, 'subTitle', 1, ['Click to edit Master subtitle style'])}</p:spTree></p:cSld></p:sldLayout>`
  const titleSlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${phSpTexts(2, 'ctrTitle', null, ['PYPPTX REAL TITLE'])}${phSpEmpty(3, 'subTitle', 1)}</p:spTree></p:cSld></p:sld>`
  const p1 = await buildPptxAdvanced({ slides: [titleSlide], layoutXml: layout1, masterXml })
  const m1 = await parseDeck(p1)
  assert(m1 !== null && m1.slides.length === 1, '19a parses')
  const all1 = m1.slides[0].blocks.flatMap(b => b.lines).join(' | ')
  assert(all1.includes('PYPPTX REAL TITLE'), `19b real title kept got ${JSON.stringify(all1)}`)
  assert(!all1.includes('Click to edit'), `19c layout subTitle prompt not inherited got ${JSON.stringify(all1)}`)
  // case B: content slide — filled title + empty explicitly typed body placeholder (real layout 1 shape)
  const layout2 = `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${phSpTexts(2, 'title', null, ['Click to edit Master title style'])}${phSpTexts(3, 'body', 1, ['Click to edit Master text styles', 'Second level', 'Third level', 'Fourth level', 'Fifth level'])}</p:spTree></p:cSld></p:sldLayout>`
  const bodySlide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${phSpTexts(2, 'title', null, ['CONTENT TITLE'])}${phSpEmpty(3, 'body', 1)}</p:spTree></p:cSld></p:sld>`
  const p2 = await buildPptxAdvanced({ slides: [bodySlide], layoutXml: layout2, masterXml })
  const m2 = await parseDeck(p2)
  assert(m2 !== null && m2.slides.length === 1, '19d parses')
  const all2 = m2.slides[0].blocks.flatMap(b => b.lines).join(' | ')
  assert(all2.includes('CONTENT TITLE'), `19e real title kept got ${JSON.stringify(all2)}`)
  assert(!all2.includes('Second level') && !all2.includes('Click to edit'), `19f layout body prompt paras not inherited got ${JSON.stringify(all2)}`)
}

// ── 20. a master/layout placeholder that is ALSO a filled shape keeps its fill (the regression
// dropped the whole shape once it carried p:ph) while its prompt text stays out of the deck (E5) ──
{
  const phFilled = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="1122AA"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FF00FF"/></a:solidFill></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Click to edit Master title style</a:t></a:r></a:p></p:txBody></p:sp>`
  const layoutXml = `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${phFilled}</p:spTree></p:cSld></p:sldLayout>`
  const slide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="1000000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>REAL TITLE</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [slide], layoutXml })
  const m = await parseDeck(p)
  assert(m !== null && m.slides.length === 1, '20a parses')
  const lines = m.slides[0].blocks.flatMap(b => b.lines).join(' | ')
  assert(lines.includes('REAL TITLE'), `20b slide title kept got ${JSON.stringify(lines)}`)
  assert(!lines.includes('Click to edit'), `20c filled layout placeholder prompt dropped got ${JSON.stringify(lines)}`)
  const fills = m.slides[0].blocks.map(b => b.fill).filter(Boolean)
  assert(fills.some(f => f.kind === 'solid' && f.color === '#1122AA'), `20d filled placeholder shape kept (fill #1122AA) got ${JSON.stringify(fills)}`)
  assert(m.slides[0].blocks.length >= 2, `20e author title + layout placeholder shape both present got ${m.slides[0].blocks.length}`)
}

// ── 21. a p:grpSp in the layout that contains a placeholder must not take the whole group (and its
// non-placeholder siblings) down; only the placeholder's own prompt text is removed ──
{
  const grpPh = `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="400" cy="200"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Click to edit Master text styles</a:t></a:r></a:p></p:txBody></p:sp>`
  const grpSibling = `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Chip"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="500" y="0"/><a:ext cx="400" cy="200"/></a:xfrm><a:solidFill><a:srgbClr val="445566"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>GROUP_SIBLING</a:t></a:r></a:p></p:txBody></p:sp>`
  const grp = `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/><a:chOff x="0" y="0"/><a:chExt cx="1000" cy="1000"/></a:xfrm></p:grpSpPr>${grpPh}${grpSibling}</p:grpSp>`
  const layoutXml = `<?xml version="1.0"?><p:sldLayout xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${grp}</p:spTree></p:cSld></p:sldLayout>`
  const slide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [slide], layoutXml })
  const m = await parseDeck(p)
  assert(m !== null && m.slides.length === 1, '21a parses')
  const lines = m.slides[0].blocks.flatMap(b => b.lines).join(' | ')
  assert(lines.includes('GROUP_SIBLING'), `21b non-placeholder sibling inside the layout group kept got ${JSON.stringify(lines)}`)
  assert(!lines.includes('Click to edit'), `21c group placeholder prompt dropped got ${JSON.stringify(lines)}`)
  const fills = m.slides[0].blocks.map(b => b.fill).filter(Boolean)
  assert(fills.some(f => f.kind === 'solid' && f.color === '#445566'), `21d sibling fill kept got ${JSON.stringify(fills)}`)
}

// ── 22. declared typefaces (a:latin/a:ea/a:cs) reach the model: literals pass, theme refs resolve
// through ppt/theme/themeN.xml fontScheme, run-level beats block/theme, absent stays undefined ──
{
  const themeXml = `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:srgbClr val="000000"/></a:dk1></a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="宋体"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`
  const shape1 = `<p:sp><p:nvSpPr><p:cNvPr id="2" name="F1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle><a:defPPr><a:defRPr><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/></a:defRPr></a:defPPr></a:lstStyle><a:p><a:r><a:rPr><a:latin typeface="微软雅黑"/><a:ea typeface="SimSun"/></a:rPr><a:t>EXPLICIT</a:t></a:r></a:p><a:p><a:r><a:rPr><a:latin typeface="+mj-lt"/></a:rPr><a:t>MAJORREF</a:t></a:r></a:p><a:p><a:r><a:rPr><a:cs typeface="Arial"/></a:rPr><a:t>CSONLY</a:t></a:r></a:p><a:p><a:r><a:rPr/><a:t>THEMEREF</a:t></a:r></a:p></p:txBody></p:sp>`
  const shape2 = `<p:sp><p:nvSpPr><p:cNvPr id="3" name="F2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="3429000"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr/><a:t>NOFACE</a:t></a:r></a:p></p:txBody></p:sp>`
  const slide = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${shape1}${shape2}</p:spTree></p:cSld></p:sld>`
  const p = await buildPptxAdvanced({ slides: [slide], themeXml })
  const m = await parseDeck(p)
  assert(m !== null && m.slides[0].blocks.length === 2, `22a two text blocks got ${m?.slides[0].blocks.length}`)
  const b1 = m.slides[0].blocks[0]
  const b2 = m.slides[0].blocks[1]
  const rExplicit = b1.paras[0].runs[0]
  // literal family passes through; ea independent of latin
  assert(rExplicit.latin === '微软雅黑', `22b explicit latin 微软雅黑 got ${rExplicit.latin}`)
  assert(rExplicit.ea === 'SimSun', `22c explicit ea SimSun got ${rExplicit.ea}`)
  // run-level explicit beats the shape-level theme ref
  assert(b1.latin === 'Calibri', `22d block latin theme minor resolved Calibri got ${b1.latin}`)
  assert(b1.ea === '宋体', `22e block ea theme minor resolved 宋体 got ${b1.ea}`)
  // `+mj-lt` resolves via majorFont latin
  assert(b1.paras[1].runs[0].latin === 'Calibri Light', `22f +mj-lt -> Calibri Light got ${b1.paras[1].runs[0].latin}`)
  // a:cs alone kept; latin falls back to the shape theme ref
  assert(b1.paras[2].runs[0].cs === 'Arial', `22g cs Arial got ${b1.paras[2].runs[0].cs}`)
  assert(b1.paras[2].runs[0].latin === 'Calibri', `22h cs-only run latin falls back to theme got ${b1.paras[2].runs[0].latin}`)
  // no run-level face -> shape theme ref resolves
  assert(b1.paras[3].runs[0].latin === 'Calibri' && b1.paras[3].runs[0].ea === '宋体', `22i theme-ref run got ${b1.paras[3].runs[0].latin}/${b1.paras[3].runs[0].ea}`)
  // regression: a shape declaring no typeface anywhere keeps the run/block fields undefined
  assert(b2.paras[0].runs[0].latin === undefined && b2.paras[0].runs[0].ea === undefined && b2.paras[0].runs[0].cs === undefined, `22j no-face run undefined got ${b2.paras[0].runs[0].latin}/${b2.paras[0].runs[0].ea}/${b2.paras[0].runs[0].cs}`)
  assert(b2.latin === undefined && b2.ea === undefined, `22k no-face block undefined got ${b2.latin}/${b2.ea}`)
  // unknown `+token` must not be mistaken for a family name
  const shape3 = `<p:sp><p:nvSpPr><p:cNvPr id="4" name="F3"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:latin typeface="+xx-yy"/></a:rPr><a:t>UNKNOWN</a:t></a:r></a:p></p:txBody></p:sp>`
  const slide3 = `<?xml version="1.0"?><p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></a:xfrm></p:grpSpPr>${shape3}</p:spTree></p:cSld></p:sld>`
  const m3 = await parseDeck(await buildPptxAdvanced({ slides: [slide3], themeXml }))
  assert(m3.slides[0].blocks[0].paras[0].runs[0].latin === undefined, `22l unknown +token not a family name got ${m3.slides[0].blocks[0].paras[0].runs[0].latin}`)
}

// ── 23. speaker notes: `ppt/notesSlides/notesSlideN.xml` reached through the SLIDE's own rels,
// one entry per slide in slide order, chrome placeholders (sldImg/sldNum/…) excluded ──
{
  const notesXml = `<?xml version="1.0"?><p:notes xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>
<p:sp><p:nvSpPr><p:cNvPr id="2" name="Slide Image Placeholder 1"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldImg" idx="2"/></p:nvPr></p:nvSpPr><p:spPr/></p:sp>
<p:sp><p:nvSpPr><p:cNvPr id="3" name="Notes Placeholder 2"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="3"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>NOTE-ONE</a:t></a:r></a:p><a:p><a:r><a:t>NOTE-TWO</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:nvSpPr><p:cNvPr id="4" name="Slide Number Placeholder 3"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="sldNum" idx="5"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:fld id="SLIDE_NUMBER" type="slidenum"><a:rPr/><a:t>SLIDENUMCHROME</a:t></a:fld></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:notes>`
  const withNotesRels = `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>`
  const p = await buildPptxAdvanced({
    slides: [
      slideXmlSimple({ texts: ['NO-NOTES-SLIDE'] }),
      { xml: slideXmlSimple({ texts: ['HAS-NOTES-SLIDE'] }), rels: withNotesRels },
    ],
    extraMedia: [{ path: 'ppt/notesSlides/notesSlide1.xml', bytes: notesXml }],
  })
  const m = await parseDeck(p)
  assert(m !== null && m.slides.length === 2, `23a two slides got ${m?.slides.length}`)
  assert(Array.isArray(m.notes) && m.notes.length === 2, `23b notes aligned per slide got ${JSON.stringify(m.notes)}`)
  assert(m.notes[0] === '', `23c slide without a notesSlide yields an empty slot got ${JSON.stringify(m.notes[0])}`)
  assert(m.notes[1].includes('NOTE-ONE') && m.notes[1].includes('NOTE-TWO'), `23d both note paragraphs collected got ${JSON.stringify(m.notes[1])}`)
  assert(!m.notes[1].includes('SLIDENUMCHROME'), `23e slide-number placeholder is chrome, not notes got ${JSON.stringify(m.notes[1])}`)
  // notes are NOT slide content: nothing from the notes part may land in the slide's blocks
  const slideText = m.slides.flatMap(s => s.blocks.flatMap(b => b.lines)).join('|')
  assert(!slideText.includes('NOTE-ONE'), `23f notes never leak into slide blocks got ${JSON.stringify(slideText)}`)
  // a deck with no notes at all stays undefined (no empty array noise in the model)
  const bare = await parseDeck(await buildPptxAdvanced({ slides: [slideXmlSimple({ texts: ['BARE'] })] }))
  assert(bare.notes === undefined, `23g notes absent when no notesSlide exists got ${JSON.stringify(bare.notes)}`)
}

console.log('ALL PASS')
