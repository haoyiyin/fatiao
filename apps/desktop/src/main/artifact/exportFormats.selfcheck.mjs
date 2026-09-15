#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/exportFormats.selfcheck.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const ef = await jiti.import('./exportFormats.ts')
const { parseDoc } = await jiti.import('./parseDoc.ts')
const { parseSheet } = await jiti.import('./parseSheet.ts')
const { parseDeck } = await jiti.import('./parseDeck.ts')

let n=0
function ok(c,l){ assert.ok(c,l); n++; console.log('PASS',l) }

function tmpFile(buf, name){
  const dir = mkdtempSync(join(tmpdir(),'fatiao-x1-'))
  const p = join(dir,name)
  writeFileSync(p, buf)
  return p
}

// 1. md -> docx roundtrip via parseDoc (assert content not just zip shape)
{
  const md = `# Title\n\nHello **bold** world\n\n- item one\n- item two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n`
  const buf = await ef.markdownToDocxBuffer(md)
  ok(Buffer.isBuffer(buf) && buf.length>500, 'md->docx buffer')
  const p = tmpFile(buf,'md.docx')
  const model = await parseDoc(p)
  ok(model && model.blocks.length>=4, 'md->docx parseDoc blocks>=4')
  const texts = model.blocks.map(b=> b.kind==='table' ? b.rows.flat(2).map(r=>r.text).join(',') : (b.runs||[]).map(r=>r.text).join('')).join(' | ')
  ok(texts.includes('Title'), 'md->docx heading Title')
  ok(texts.includes('Hello'), 'md->docx paragraph Hello')
  ok(texts.includes('item one'), 'md->docx list item one')
  ok(model.blocks.some(b=>b.kind==='table'), 'md->docx table present')
}

// 2. csv -> xlsx roundtrip via parseSheet
{
  const csv = `a,b,c\n1,2,3\n"hello, world","a""b",\n`
  const buf = await ef.csvToXlsxBuffer(csv)
  ok(Buffer.isBuffer(buf) && buf.length>500, 'csv->xlsx buffer')
  const p = tmpFile(buf,'csv.xlsx')
  const model = await parseSheet(p)
  ok(model && model.sheets.length===1, 'csv->xlsx single sheet')
  const sheet = model.sheets[0]
  ok(sheet.cells.length>=6, 'csv->xlsx cells>=6')
  // check header values
  const byRef = new Map(sheet.cells.map(c=>[c.ref, c.value.v]))
  ok(byRef.get('A1')==='a' && byRef.get('B1')==='b' && byRef.get('C1')==='c', 'csv->xlsx header a,b,c')
  ok(byRef.get('A2')==='1', 'csv->xlsx A2=1')
  ok(byRef.get('A3')==='hello, world', 'csv->xlsx quoted comma')
  ok(byRef.get('B3')==='a"b', 'csv->xlsx escaped quote')
}

// 3. html -> pptx pagination consistency: 3 sections => 3 slides, texts present
{
  const html = `<section data-page="1"><h1>Page one</h1><p>hello one</p></section><section data-page="2"><h1>Page two</h1><table><tr><td>x</td><td>y</td></tr></table></section><section class="slide"><h1>Page three</h1><p>bye</p></section>`
  const secs = ef.htmlPaginationSections(html)
  ok(secs.length===3, 'html pagination 3 sections')
  const buf = await ef.htmlToPptxBuffer(html)
  ok(Buffer.isBuffer(buf) && buf.length>500, 'html->pptx buffer')
  const p = tmpFile(buf,'deck.pptx')
  const deck = await parseDeck(p)
  ok(deck && deck.slides.length===3, `html->pptx deck slides 3 got ${deck?.slides.length}`)
  const allText = deck.slides.flatMap(s=> s.blocks.flatMap(b=> b.lines)).join(' ')
  ok(allText.includes('Page one'), 'html->pptx slide1 text')
  ok(allText.includes('Page two'), 'html->pptx slide2 text')
  ok(allText.includes('Page three'), 'html->pptx slide3 text')
  // table cells in slide2
  const s2 = deck.slides[1]
  ok(s2.blocks.some(b=> b.kind==='table' && b.table?.cells?.flat().includes('x')), 'html->pptx table x present')
}

// 3c. renderDeck-style absolute blocks keep geometry + slide bg (not stacked 5%/14%)
{
  const html = `<section data-page="1" class="slide" style="position:relative;width:1280px;height:720px;background:#0D1B3E;color:#fff"><div style="position:absolute;left:6.75%;top:29.3%;width:86%;height:20%"><h1>发条导入验收演示</h1></div><div style="position:absolute;left:6.75%;top:60%;width:86%;height:10%"><p>副标题</p></div></section>`
  const model = ef.htmlToDeckModel(html)
  ok(model.slides.length===1, 'positioned html → 1 slide')
  const s = model.slides[0]
  ok(s.bg === '#0D1B3E' || s.bg.toUpperCase() === '#0D1B3E', `positioned html keeps slide bg got ${s.bg}`)
  ok(s.blocks.some(b => (b.color||'').toUpperCase() === '#FFFFFF' || (b.color||'').toUpperCase() === '#FFF'), `positioned html inherits fg onto blocks got ${s.blocks.map(b=>b.color).join(',')}`)
  ok(s.blocks.length >= 2, `positioned html ≥2 blocks got ${s.blocks.length}`)
  const xs = s.blocks.map(b=>b.x)
  ok(xs.some(x => Math.abs(x - 6.75) < 0.2), `positioned x kept got ${xs.join(',')}`)
  const texts = s.blocks.flatMap(b=>b.lines).join(' ')
  ok(texts.includes('发条导入验收演示'), 'positioned html keeps CJK title')
  const buf = await ef.htmlToPptxBuffer(html)
  const deck = await parseDeck(tmpFile(buf, 'pos.pptx'))
  ok(deck && deck.slides.length===1, 'positioned html→pptx 1 slide')
  const all = deck.slides[0].blocks.flatMap(b=>b.lines).join(' ')
  ok(all.includes('发条导入验收演示'), 'positioned html→pptx keeps CJK')
}

// 3d. class + stylesheet gradient (templates/deck.html cover) survives html→deck
{
  const html = `<!doctype html><html><head><style>
    section[data-page]{background:#ffffff;color:#12181f}
    .cover{background:linear-gradient(135deg,#0d1b3e 0%,#1d4ed8 100%);color:#fff}
  </style></head><body>
  <section data-page="1" class="cover"><h1>封面</h1><p>副标题</p></section>
  <section data-page="2"><h2>内页</h2></section>
  </body></html>`
  const model = ef.htmlToDeckModel(html)
  ok(model.slides.length===2, 'class html → 2 slides')
  const cover = model.slides[0]
  ok((cover.bg||'').toUpperCase()==='#0D1B3E', `cover bg first stop got ${cover.bg}`)
  ok((cover.fg||'').toUpperCase()==='#FFFFFF' || (cover.fg||'').toUpperCase()==='#FFF', `cover fg white got ${cover.fg}`)
  ok(cover.blocks.some(b => b.fill && b.fill.kind==='gradient' && (b.fill.color||'').toUpperCase()==='#0D1B3E'), 'cover has full-slide gradient fill block')
  const coverTitle = cover.blocks.find(b => (b.lines||[]).some(l => String(l).includes('封面')))
  ok(coverTitle && coverTitle.size === 40, `cover h1 size 40 got ${coverTitle?.size}`)
  const coverBuf = await ef.htmlToPptxBuffer(html)
  const { default: JSZip } = await import('jszip')
  const coverZip = await JSZip.loadAsync(coverBuf)
  const coverSlide = await coverZip.file('ppt/slides/slide1.xml').async('string')
  ok(coverSlide.includes('<a:noFill/>'), 'class-cover pptx text shape is transparent')
  ok(coverSlide.includes('0D1B3E') || coverSlide.includes('0d1b3e'), 'class-cover pptx keeps navy')
  ok((model.slides[1].bg||'').toUpperCase()==='#FFFFFF', `inner page stays white got ${model.slides[1].bg}`)
}

// 3f. flow deck (html-deck skill) — dark bg, styled h1, cards with surface fill at distinct x
{
  const html = `<!doctype html><html><head><style>
:root{--bg:#1a1b26;--text-1:#c0caf5;--accent:#7aa2f7;--surface:#24283b;--grad:linear-gradient(135deg,#7aa2f7 0%,#bb9af7 100%);--radius:12px}
section{background:var(--bg);color:var(--text-1)}
.kicker{font-size:14px;color:var(--accent)}
h1{font-size:76px;color:var(--text-1)}
.grid.g3{display:grid;grid-template-columns:repeat(3,1fr)}
.card{background:var(--surface);border-radius:12px;border:1px solid rgba(0,0,0,.1)}
</style></head><body>
<div class="deck">
  <section class="slide" data-page="1">
    <p class="kicker">KICK</p>
    <h1>Big Title</h1>
    <div class="grid g3">
      <div class="card"><h3>A</h3><p>desc a</p></div>
      <div class="card"><h3>B</h3><p>desc b</p></div>
      <div class="card"><h3>C</h3><p>desc c</p></div>
    </div>
  </section>
  <section class="slide" data-page="2"><h2>Second</h2><p>hello</p></section>
</div>
</body></html>`
  const model = ef.htmlToDeckModel(html)
  ok(model.slides.length===2, `flow deck 2 slides got ${model.slides.length}`)
  const s0 = model.slides[0]
  ok((s0.bg||'').toUpperCase()==='#1A1B26', `flow deck slide bg dark navy got ${s0.bg}`)
  ok((s0.bg||'').toUpperCase()!=='#FFFFFF', 'flow deck bg not FFFFFF')
  const h1block = s0.blocks.find(b=> b.lines?.some(l=> l.includes('Big Title')))
  ok(!!h1block, 'flow deck h1 block present')
  ok(Math.abs(h1block.size - 50.7) < 0.2, `flow deck h1 size scaled to the 1280x720 model (76 * 720/1080) got ${h1block.size}`)
  ok((h1block.color||'').toUpperCase()==='#C0CAF5', `flow deck h1 color light got ${h1block.color}`)
  const fillBlocks = s0.blocks.filter(b=> b.fill && b.fill.kind==='solid' && (b.fill.color||'').toUpperCase()==='#24283B')
  ok(fillBlocks.length===3, `flow deck 3 card fills surface got ${fillBlocks.length} ${fillBlocks.map(b=>b.fill.color).join(',')}`)
  const xs = fillBlocks.map(b=>b.x).sort((a,b)=>a-b)
  ok(xs.length===3 && xs[0]<xs[1] && xs[1]<xs[2] && (xs[2]-xs[0])>10, `flow deck 3 distinct x ${xs.join(',')}`)
  for (const fb of fillBlocks) ok(fb.geom==='roundRect', `flow deck card geom roundRect got ${fb.geom}`)
}

// 3g. flow deck gradient cover asserts gradient fill block with two colours and non-zero angle
{
  const html = `<!doctype html><html><head><style>
:root{--bg:#1a1b26;--text-1:#c0caf5;--grad:linear-gradient(135deg,#7aa2f7 0%,#bb9af7 100%)}
section.cover{background:linear-gradient(135deg,#7aa2f7 0%,#bb9af7 100%);color:#fff}
section{background:var(--bg);color:var(--text-1)}
</style></head><body>
<div class="deck">
  <section class="slide cover" data-page="1"><h1>Cover</h1></section>
  <section class="slide" data-page="2"><h1>Next</h1></section>
</div></body></html>`
  const model = ef.htmlToDeckModel(html)
  ok(model.slides.length===2, 'flow gradient deck 2 slides')
  const cover = model.slides[0]
  const g = cover.blocks.find(b=> b.fill && b.fill.kind==='gradient')
  ok(!!g, 'flow gradient cover has gradient fill block')
  ok((g.fill.color||'').toUpperCase()==='#7AA2F7' && (g.fill.color2||'').toUpperCase()==='#BB9AF7', `flow gradient colours got ${g.fill.color}/${g.fill.color2}`)
  ok(typeof g.fill.angle==='number' && g.fill.angle!==0, `flow gradient angle non-zero got ${g.fill.angle}`)
  ok(g.x===0 && g.y===0 && g.w===100 && g.h===100, `flow gradient full-bleed 0,0,100,100 got ${g.x},${g.y},${g.w},${g.h}`)
}

// 3b. no marker => 1 page
{
  const html = `<p>just a webpage</p><p>second para</p>`
  const secs = ef.htmlPaginationSections(html)
  ok(secs.length===1, 'html no marker -> 1 section')
  const buf = await ef.htmlToPptxBuffer(html)
  const p = tmpFile(buf,'single.pptx')
  const deck = await parseDeck(p)
  ok(deck && deck.slides.length===1, 'html no marker -> 1 slide')
}

// 4. image decode + drawing wiring (mutation: removing decode/drawing must fail)
{
  const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
  const md = `# T\n\n![alt](data:image/png;base64,${tinyPngB64})\n\nhello`
  const buf = await ef.markdownToDocxBuffer(md)
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buf)
  const hasMedia = Object.keys(zip.files).some(k=>k.startsWith('word/media/'))
  ok(hasMedia, 'md image decoded -> word/media part present (mutation: removing decode must fail)')
  const docXml = await zip.file('word/document.xml').async('string')
  ok(docXml.includes('w:drawing'), 'md image -> word/document.xml has w:drawing (remove wiring must fail)')
  ok(docXml.includes('a:blip'), 'md image -> word/document.xml has a:blip')
  ok(docXml.includes('r:embed'), 'md image -> word/document.xml has r:embed')
  ok(docXml.includes('wp:extent'), 'md image -> word/document.xml has wp:extent')
  // rels points to media file
  const rels = await zip.file('word/_rels/document.xml.rels').async('string')
  const mediaName = Object.keys(zip.files).find(k=>k.startsWith('word/media/'))
  const mediaBase = mediaName ? mediaName.replace('word/media/','media/') : ''
  ok(rels.includes(mediaBase) && rels.includes('r:embed')===false || rels.includes(mediaBase), `md image -> rels points to ${mediaBase}`)
  ok(rels.includes('Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"'), 'md image -> rels has image relationship Type')
  const ct = await zip.file('[Content_Types].xml').async('string')
  ok(ct.includes('Extension="png"'), 'md image -> [Content_Types] has png Extension')
  // r:embed value matches an rId declared in rels
  const embedIds = [...docXml.matchAll(/r:embed="([^"]+)"/g)].map(m=>m[1])
  ok(embedIds.length>=1 && embedIds.some(id=> rels.includes(`Id="${id}"`)), `md image -> r:embed ${embedIds[0]} has matching rels Id`)
  // html image
  const html = `<section data-page="1"><img src="data:image/png;base64,${tinyPngB64}" alt="tiny" /></section>`
  const buf2 = await ef.htmlToPptxBuffer(html)
  const zip2 = await JSZip.loadAsync(buf2)
  const hasPptMedia = Object.keys(zip2.files).some(k=>k.startsWith('ppt/media/'))
  ok(hasPptMedia, 'html image decoded -> ppt/media part present')
  // collectDataUrlImages directly
  const { images } = ef.collectDataUrlImages(md)
  ok(images.length===1 && images[0].bytes.length>0, 'collectDataUrlImages finds 1')
  // dedup: same data URL twice -> single media part
  const dupMd = `# T\n\n![a](data:image/png;base64,${tinyPngB64})\n\n![a2](data:image/png;base64,${tinyPngB64})\n`
  const dupBuf = await ef.markdownToDocxBuffer(dupMd)
  const dupZip = await JSZip.loadAsync(dupBuf)
  const dupMedias = Object.keys(dupZip.files).filter(k=>k.startsWith('word/media/'))
  ok(dupMedias.length===1, `dedup sha: duplicate data URL -> single media part got ${dupMedias.length}`)
  // 2MB large image still fits budget and produces reasonable size
  const bigBytes = Buffer.alloc(2*1024*1024, 0x89) // 2 MiB
  const bigB64 = bigBytes.toString('base64')
  const bigMd = `# Big\n\n![big](data:image/png;base64,${bigB64})\n`
  const bigBuf = await ef.markdownToDocxBuffer(bigMd)
  const bigZip = await JSZip.loadAsync(bigBuf)
  const bigDoc = await bigZip.file('word/document.xml').async('string')
  ok(bigDoc.includes('w:drawing') && bigDoc.includes('a:blip'), '2MB image -> drawing still present')
  const bigMedia = Object.keys(bigZip.files).find(k=>k.startsWith('word/media/'))
  ok(!!bigMedia, '2MB image -> media part present')
  const bigEntry = bigZip.file(bigMedia)
  const bigRaw = await bigEntry.async('nodebuffer')
  ok(bigRaw.length === 2*1024*1024, `2MB image -> media bytes 2MiB got ${bigRaw.length}`)
  // zero-filled image compresses heavily: docx zip ~ a few KB, not ~2 MB. Just ensure it is non-trivial and media survived.
  ok(bigBuf.length > 2000 && bigBuf.length < 10*1024*1024, `2MB image -> docx total size reasonable ${bigBuf.length}`)
  // image docx still DEFLATE + no dir entries (OPC gate)
  const hasDir = Object.values(bigZip.files).some(e=>e.dir)
  ok(!hasDir, 'image docx opc: no dir entries')
  // budget: single >4MiB skipped -> no drawing/media for that image (still valid docx)
  const overBytes = Buffer.alloc(4*1024*1024+1, 0x00)
  const overB64 = overBytes.toString('base64')
  const overMd = `# Over\n\n![over](data:image/png;base64,${overB64})\n\nhello after`
  const overBuf = await ef.markdownToDocxBuffer(overMd)
  const overZip = await JSZip.loadAsync(overBuf)
  const overMedias = Object.keys(overZip.files).filter(k=>k.startsWith('word/media/'))
  ok(overMedias.length===0, `4MB+1 image skipped -> no media got ${overMedias.length}`)
}

// 5. opc conventions + real export files to tmp_stubs/exports
{
  const dir = join(process.cwd(), 'tmp_stubs','exports')
  if (!existsSync(dir)) mkdirSync(dir, { recursive:true })
  const md = `# ExportTitle\n\nBody line with **bold**\n\n- a\n- b\n`
  const mdBuf = await ef.markdownToDocxBuffer(md)
  writeFileSync(join(dir,'x1-sample.docx'), mdBuf)
  const csvBuf = await ef.csvToXlsxBuffer(`h1,h2\nv1,v2\n`)
  writeFileSync(join(dir,'x1-sample.xlsx'), csvBuf)
  const htmlPptx = await ef.htmlToPptxBuffer(`<section data-page="1"><h1>H1</h1><p>para</p></section><section data-page="2"><p>page2</p></section>`)
  writeFileSync(join(dir,'x1-sample.pptx'), htmlPptx)
  ok(existsSync(join(dir,'x1-sample.docx')), 'export file docx written')
  ok(existsSync(join(dir,'x1-sample.xlsx')), 'export file xlsx written')
  ok(existsSync(join(dir,'x1-sample.pptx')), 'export file pptx written')
  // opc part B shape: no dirs, DEFLATE only (cheap check)
  const { default: JSZip2 } = await import('jszip')
  for (const name of ['x1-sample.docx','x1-sample.pptx','x1-sample.xlsx']) {
    const p = join(dir,name)
    const { readFileSync } = await import('node:fs')
    const b = readFileSync(p)
    const z = await JSZip2.loadAsync(b)
    const hasDir = Object.values(z.files).some((e)=> (e).dir)
    ok(!hasDir, `opc no dir entries in ${name}`)
  }
}

// 6. exportMenu ordering per spec
{
  const em = await jiti.import('./exportMenu.ts')
  const docMenu = em.exportMenuItemsFor({ format:'document' })
  ok(docMenu.mode==='menu' && docMenu.items[0]==='md' && docMenu.items[1]==='docx', 'exportMenu document md>docx')
  const sheetMenu = em.exportMenuItemsFor({ format:'sheet' })
  ok(sheetMenu.mode==='menu' && sheetMenu.items[0]==='csv' && sheetMenu.items[1]==='xlsx', 'exportMenu sheet csv>xlsx')
  const deckMenu = em.exportMenuItemsFor({ format:'deck' })
  ok(deckMenu.mode==='menu' && deckMenu.items[0]==='pdf' && deckMenu.items[1]==='pptx', 'exportMenu deck pdf>pptx')
  const htmlMenu = em.exportMenuItemsFor({ format:'html' })
  ok(htmlMenu.mode==='menu' && htmlMenu.items[0]==='pdf', 'exportMenu html pdf first')
}

// 7. deck export fidelity: icon slots, inline gradient words, inherited colour, print page size
{
  const deck = `<html><head><style>
:root{--bg:#1a1b26;--text-1:#c0caf5;--text-2:#a9b1d6;--accent:#7aa2f7}
.card-accent{color:#bb9af7}
.gradient-text{background:linear-gradient(90deg,#7aa2f7,#bb9af7);-webkit-background-clip:text;color:transparent}
</style></head><body><div class="deck" style="--deck-w: 1920px; --deck-h: 1080px;">
<section class="slide" style="background:#1a1b26;color:#c0caf5">
<p class="kicker">K</p><h2>hi <span class="gradient-text">Fatiao</span></h2>
<div class="card card-accent"><div style="font-size:40px">\u{1F9E0}</div><h4>Head</h4><p>body</p></div>
<div class="grid g3"><div class="card"><div style="font-size:24px;color:var(--accent)">01</div><h4>One</h4><p>first</p></div></div>
</section></div></body></html>`
  const model = ef.htmlToDeckModel(deck)
  const allText = model.slides.flatMap((s) => s.blocks.flatMap((b) => b.lines || [])).join(' ')
  ok(allText.includes('\u{1F9E0}'), 'icon slot div survives into the deck model')
  ok(/\b01\b/.test(allText), 'step-number div survives into the deck model')
  const iconBlock = model.slides[0].blocks.find((b) => (b.lines || []).includes('\u{1F9E0}'))
  ok(!!iconBlock && iconBlock.size > 20, 'icon block keeps its own scaled font size')
  const stepBlock = model.slides[0].blocks.find((b) => (b.lines || []).includes('01'))
  ok(!!stepBlock && stepBlock.color === '#7AA2F7', 'step number keeps its inline var(--accent) colour')
  // gradient-clipped inline span -> its own run carrying the gradient's first stop
  const gradBlock = model.slides[0].blocks.find((b) => (b.lines || []).join('').includes('Fatiao'))
  const gradRuns = gradBlock?.paras?.[0]?.runs ?? []
  ok(gradRuns.length === 2 && gradRuns[1].text === 'Fatiao' && gradRuns[1].color === '#7AA2F7', 'gradient word becomes an accent-coloured run')
  // a colour set on an ancestor class must reach the child heading
  const headBlock = model.slides[0].blocks.find((b) => (b.lines || []).includes('Head'))
  ok(!!headBlock && headBlock.color === '#BB9AF7', 'ancestor class colour inherits into a child block')
  // Typefaces: webfont stacks must land on fonts the viewer actually has, and CJK needs an a:ea
  // entry or PowerPoint renders it in its Latin default.
  ok(headBlock?.latin === 'Segoe UI' && headBlock?.ea === 'Microsoft YaHei', 'webfont stack maps to Windows-safe latin/ea pair')
  const serifDeck = `<html><head><style>:root{--f:'Songti SC','Times New Roman',serif}</style></head><body><div class="deck" style="--deck-w: 1920px; --deck-h: 1080px;"><section class="slide" style="background:#fff;color:#111"><h2 style="font-family:var(--f)">Serif title</h2></section></div></body></html>`
  const serifModel = ef.htmlToDeckModel(serifDeck)
  const serifBlock = serifModel.slides[0].blocks.find((b) => (b.lines || []).join('').includes('Serif'))
  ok(serifBlock?.latin === 'Times New Roman' && serifBlock?.ea === 'SimSun', 'serif stack maps to Times/SimSun')
  // print page size comes from the deck canvas, not from Chromium's A4 default
  ok(String(ef.deckPrintCss(deck)).includes('@page{size:1920px 1080px'), 'deckPrintCss states the deck canvas as the page size')
  // A deck's slides are absolutely positioned with opacity 0 unless active and the templates ship no
  // print CSS, so without flattening the whole deck printed as ONE dark page (measured /Count 1).
  const pcss = String(ef.deckPrintCss(deck))
  ok(pcss.includes('@media print{') && /\.slide\{position:static!important/.test(pcss), 'deck print css flattens slides into flow')
  ok(pcss.includes('min-height:1080px!important') && /\.slide\{[^}]*opacity:1!important/.test(pcss), 'deck print css makes every slide visible at full canvas height')
  ok(/\.progress-bar,\.overview,\.notes-overlay,\.hint-bar\{display:none/.test(pcss), 'deck print css hides runtime chrome only')
  ok(ef.deckPrintCss('<html><body><section><h1>x</h1></section></body></html>') === null, 'deckPrintCss leaves non-deck html alone')
  ok(ef.deckPrintCss('<html><head><style>@page{size:A4 portrait}</style></head><body><section class="slide">x</section></body></html>') === null, 'deckPrintCss defers to an author @page size')
  ok(ef.injectHeadStyle('<html><head></head><body>x</body></html>', '<style>a</style>').includes('<style>a</style></head>'), 'injectHeadStyle puts the print css at the end of head')
}

// 8. measured-layout mapping (deckMeasure's Electron half is skipped here: plain node selfcheck)
{
  const dm = await jiti.import('./deckMeasure.ts')
  const measured = {
    width: 1920,
    height: 1080,
    slides: [
      {
        bg: '#1A1B26',
        fg: '#C0CAF5',
        blocks: [
          { x: 6.25, y: 10.5, w: 40, h: 8, text: '', color: '', size: 0, bold: false, italic: false, align: 'left', fill: { kind: 'solid', color: '#24283B' }, line: { color: '#7AA2F7', width: 1 }, radius: true },
          { x: 6.25, y: 12, w: 40, h: 4, text: 'Card head', color: '#C0CAF5', size: 24, bold: true, italic: false, align: 'left', fam: "'Inter','Noto Sans SC',Helvetica,Arial,sans-serif" },
          { x: 50, y: 60, w: 30, h: 6, text: 'centered', color: '#A9B1D6', size: 18, bold: false, italic: false, align: 'ctr', fam: 'Georgia,serif' },
        ],
      },
    ],
  }
  const model = dm.measurementsToModel(measured, ef.pickFonts)
  const bl = model.slides[0].blocks
  ok(bl.length === 3, 'measured rows map to one block each')
  // real geometry, not the CSS guess: a card at 6.25% must stay at 6.25%, not collapse to x=5/w=90
  ok(bl[1].x === 6.25 && bl[1].y === 12 && bl[1].w === 40 && bl[1].h === 4, 'measured box becomes the block geometry')
  ok(bl[0].fill && bl[0].fill.kind === 'solid' && bl[0].fill.color === '#24283B' && bl[0].geom === 'roundRect', 'measured shape keeps fill and radius')
  ok(!!bl[0].line && bl[0].line.color === '#7AA2F7', 'measured shape keeps its border colour')
  ok(bl[1].bold === undefined && Array.isArray(bl[1].paras) && bl[1].paras[0].runs[0].bold === true, 'bold measured run is emitted as a paragraph run')
  ok(bl[1].latin === 'Arial' && bl[1].ea === 'Microsoft YaHei', 'measured font stack maps to Windows-safe pair')
  ok(bl[2].paras[0].align === 'ctr' && bl[2].latin === 'Georgia' && bl[2].ea === 'SimSun', 'center alignment and serif stack survive measurement')
  // the measuring script must be a self-contained expression (no reliance on page globals we do not set)
  ok(typeof dm.MEASURE_JS === 'string' && dm.MEASURE_JS.startsWith('(function(){') && /section\.slide/.test(dm.MEASURE_JS), 'measure script targets real slides')
  ok(/getBoundingClientRect\(\)/.test(dm.MEASURE_JS) && /getComputedStyle/.test(dm.MEASURE_JS), 'measure script reads live boxes and computed styles')
  ok(/flex\|grid/.test(dm.MEASURE_JS), 'measure script descends into flex/grid rows so side-by-side spans stay separate')
}

console.log(`\nALL PASS (${n} assertions)`)
