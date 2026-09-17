/**
 * Run: cd /c/Users/example/fatiao-preview-fix/apps/desktop && node src/main/artifact/pptxOoxml.selfcheck.mjs
 */
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { createHash } from 'crypto'
import { createRequire } from 'module'
const require = createRequire(import.meta.url)

const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { deckToPptx } = await jiti.import('./pptxOoxml.ts')
const { parseDeck } = await jiti.import('./parseDeck.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL', label); process.exit(1) }
  console.log('PASS', label)
}

// XML well-formedness: @xmldom/xmldom when resolvable, else a tag-balance heuristic
async function parsesXmlAs(str, rootName) {
  try {
    const { DOMParser } = await import('@xmldom/xmldom')
    const doc = new DOMParser().parseFromString(str, 'application/xml')
    return !!doc && !!doc.documentElement && doc.documentElement.nodeName === rootName
  } catch {
    const open = (str.match(/<[^/!?][^>]*[^/]>/g) || []).length
    const close = (str.match(/<\/[^>]+>/g) || []).length
    const self = (str.match(/<[^>]*\/>/g) || []).length
    return str.trim().startsWith('<') && str.includes('<' + rootName) && open - close - self === 0
  }
}

function tmpPptx(buf, name = 't.pptx') {
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-pptx-'))
  const p = join(dir, name)
  writeFileSync(p, buf)
  return p
}

// 1. Required entries present
{
  const model = { version: 1, width: 1280, height: 720, slides: [{ bg: 'FF0000', fg: '#fff', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: ['hello'] }] }] }
  const buf = await deckToPptx(model)
  assert(Buffer.isBuffer(buf), '1 buffer')
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buf)
  const need = [
    '[Content_Types].xml',
    '_rels/.rels',
    'ppt/presentation.xml',
    'ppt/_rels/presentation.xml.rels',
    'ppt/slideMasters/slideMaster1.xml',
    'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    'ppt/slideLayouts/slideLayout1.xml',
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    'ppt/theme/theme1.xml',
    'ppt/viewProps.xml',
    'ppt/presProps.xml',
    'ppt/tableStyles.xml',
    'ppt/slides/slide1.xml',
    'ppt/slides/_rels/slide1.xml.rels',
  ]
  for (const e of need) assert(zip.file(e) != null, '1 has ' + e)
  const pres = await zip.file('ppt/presentation.xml').async('string')
  assert(pres.includes('sldIdLst'), '1 presentation has sldIdLst')
  const presRels = await zip.file('ppt/_rels/presentation.xml.rels').async('string')
  assert(presRels.includes('slides/slide1.xml'), '1 pres rels has slide1')
  assert(presRels.includes('slideMaster'), '1 pres rels has slideMaster')
  const slide1 = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(slide1.includes('<a:noFill/>'), '1 text shape has noFill so slide bg shows through')
  assert(slide1.includes('<a:effectLst/>'), '1 p:bgPr has empty effectLst')

  // 1a. Schema shapes PowerPoint actually enforces. A package can be structurally readable
  // (python-pptx parses it) yet schema-invalid — that is exactly what PowerPoint/WPS refuse to open.
  // CT_NormalViewProperties requires BOTH restoredLeft and restoredTop, and each CT_NormalViewPortion
  // has a required sz; a bare <p:normalViewPr/> made every exported deck unopenable.
  const viewProps = await zip.file('ppt/viewProps.xml').async('string')
  const normalView = (viewProps.match(/<p:normalViewPr>[\s\S]*?<\/p:normalViewPr>/) ?? [''])[0]
  assert(normalView.includes('<p:restoredLeft'), '1a viewProps normalViewPr has restoredLeft')
  assert(normalView.includes('<p:restoredTop'), '1a viewProps normalViewPr has restoredTop')
  assert(/<p:restoredLeft sz="\d+"\/>/.test(normalView), '1a restoredLeft carries required sz')
  assert(/<p:restoredTop sz="\d+"\/>/.test(normalView), '1a restoredTop carries required sz')

  // CT_SlideMaster: txStyles is expected by ECMA-376/PowerPoint, and the schema sequence puts it
  // after sldLayoutIdLst. CT_SlideMasterTextStyles children are all optional, so empty containers
  // are the minimal valid shape.
  const master = await zip.file('ppt/slideMasters/slideMaster1.xml').async('string')
  assert(master.includes('<p:txStyles>'), '1a master has txStyles')
  assert(master.includes('<p:titleStyle/>') && master.includes('<p:bodyStyle/>') && master.includes('<p:otherStyle/>'), '1a txStyles has titleStyle/bodyStyle/otherStyle')
  assert(master.indexOf('</p:sldLayoutIdLst>') < master.indexOf('<p:txStyles>'), '1a txStyles follows sldLayoutIdLst')

  // CT_StyleMatrix (dml-main.xsd): fillStyleLst / lnStyleLst / effectStyleLst / bgFillStyleLst all
  // declare minOccurs=3 — a single-entry list is schema-invalid.
  const theme = await zip.file('ppt/theme/theme1.xml').async('string')
  const countIn = (xml, listTag, entryRe) => {
    const i = xml.indexOf('<a:' + listTag + '>')
    if (i < 0) return -1
    const body = xml.slice(i, xml.indexOf('</a:' + listTag + '>', i))
    return (body.match(entryRe) ?? []).length
  }
  const FILL = /<a:(?:solidFill|gradFill|blipFill|pattFill|grpFill|noFill)>/g
  assert(countIn(theme, 'fillStyleLst', FILL) >= 3, '1a theme fillStyleLst has >=3 fills')
  assert(countIn(theme, 'lnStyleLst', /<a:ln[ >]/g) >= 3, '1a theme lnStyleLst has >=3 lines')
  assert(countIn(theme, 'effectStyleLst', /<a:effectStyle>/g) >= 3, '1a theme effectStyleLst has >=3 effects')
  assert(countIn(theme, 'bgFillStyleLst', FILL) >= 3, '1a theme bgFillStyleLst has >=3 fills')
}

// 2. Roundtrip: 2 slides x 2 blocks, chinese + special chars
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [
      { bg: '112233', fg: '#fff', blocks: [{ x: 5, y: 5, w: 90, h: 40, lines: ['hello 世界', 'a <b> & c'] }, { x: 10, y: 50, w: 80, h: 20, lines: ['second block "quote"'] }] },
      { bg: 'AABBCC', fg: '#111', blocks: [{ x: 8, y: 8, w: 84, h: 30, lines: ['slide2-1 中文'] }, { x: 8, y: 50, w: 84, h: 30, lines: ['slide2-2 <>&"'] }] },
    ],
  }
  const buf = await deckToPptx(model)
  const p = tmpPptx(buf, 'rt.pptx')
  const back = await parseDeck(p)
  assert(back !== null, '2 parse not null')
  assert(back.slides.length === 2, '2 slides 2')
  for (let si = 0; si < 2; si++) {
    assert(back.slides[si].blocks.length === 2, `2 slide ${si} blocks 2`)
    for (let bi = 0; bi < 2; bi++) {
      const expected = model.slides[si].blocks[bi].lines
      const got = back.slides[si].blocks[bi].lines
      assert(JSON.stringify(got) === JSON.stringify(expected), `2 slide ${si} block ${bi} lines ${JSON.stringify(got)} vs ${JSON.stringify(expected)}`)
    }
    const expBg = model.slides[si].bg.toUpperCase()
    assert(back.slides[si].bg.toUpperCase() === expBg, `2 slide ${si} bg ${back.slides[si].bg} vs ${expBg}`)
  }
}

// 3. White slide not white-on-white (pickFg on read)
{
  const model = { version: 1, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: ['white bg'] }] }] }
  const buf = await deckToPptx(model)
  const p = tmpPptx(buf, 'white.pptx')
  const back = await parseDeck(p)
  assert(back !== null, '3 parse not null')
  assert(back.slides[0].bg.toUpperCase() === 'FFFFFF', '3 bg FFFFFF')
  const fg = back.slides[0].fg.toLowerCase()
  assert(fg !== '#fff' && fg !== '#ffffff', `3 fg not white (got ${fg})`)
}

// 4. XML escape roundtrip
{
  const raw = 'a <b> & "c" \' d'
  const model = { version: 1, width: 1280, height: 720, slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: [raw] }] }] }
  const buf = await deckToPptx(model)
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buf)
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(xml.includes('&lt;') && xml.includes('&amp;') && xml.includes('&quot;'), '4 xml escaped')
  assert(xml.includes('xml:space="preserve"'), '4 preserve attr')
  const p = tmpPptx(buf, 'esc.pptx')
  const back = await parseDeck(p)
  assert(back !== null, '4 parse not null')
  const line = back.slides[0].blocks[0].lines[0]
  assert(line === raw, `4 roundtrip got ${JSON.stringify(line)} vs ${JSON.stringify(raw)}`)
}

// 5. Empty slides: no throw, valid zip
{
  const model = { version: 1, width: 1280, height: 720, slides: [] }
  const buf = await deckToPptx(model)
  assert(Buffer.isBuffer(buf), '5 empty buffer')
  const JSZip = (await import('jszip')).default
  const zip = await JSZip.loadAsync(buf)
  assert(zip.file('[Content_Types].xml') != null, '5 has ct')
  assert(zip.file('ppt/presentation.xml') != null, '5 has presentation')
}

// 6. Real slide size: cx/cy follow model and block EMU scales
{
  const JSZip = (await import('jszip')).default
  // 1280x720
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 20, w: 50, h: 30, lines: ['hi'] }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const pres = await zip.file('ppt/presentation.xml').async('string')
    const cx = pres.match(/<p:sldSz[^>]*cx="([^"]+)"/)?.[1]
    const cy = pres.match(/<p:sldSz[^>]*cy="([^"]+)"/)?.[1]
    assert(cx === '12192000' && cy === '6858000', `6a 1280 sldSz cx/cy ${cx}/${cy}`)
    assert(pres.includes('type="screen16x9"'), '6a type screen16x9')
    const slide = await zip.file('ppt/slides/slide1.xml').async('string')
    const offs = [...slide.matchAll(/<a:off x="([^"]+)" y="([^"]+)"\/>/g)]
    const exts = [...slide.matchAll(/<a:ext cx="([^"]+)" cy="([^"]+)"\/>/g)]
    // last off/ext is the text shape (first is group)
    const off = offs[offs.length - 1], ext = exts[exts.length - 1]
    assert(off[1] === '1219200' && off[2] === '1371600', `6a off 10%/20% got ${off[1]}/${off[2]}`)
    assert(ext[1] === '6096000' && ext[2] === '2057400', `6a ext 50%/30% got ${ext[1]}/${ext[2]}`)
  }
  // 960x720 (4:3)
  {
    const model = { version: 2, width: 960, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 20, w: 50, h: 30, lines: ['hi'] }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const pres = await zip.file('ppt/presentation.xml').async('string')
    const cx = pres.match(/<p:sldSz[^>]*cx="([^"]+)"/)?.[1]
    const cy = pres.match(/<p:sldSz[^>]*cy="([^"]+)"/)?.[1]
    assert(cx === '9144000' && cy === '6858000', `6b 960 sldSz cx/cy ${cx}/${cy}`)
    assert(pres.includes('type="screen4x3"'), '6b type screen4x3')
    const slide = await zip.file('ppt/slides/slide1.xml').async('string')
    const offs = [...slide.matchAll(/<a:off x="([^"]+)" y="([^"]+)"\/>/g)]
    const exts = [...slide.matchAll(/<a:ext cx="([^"]+)" cy="([^"]+)"\/>/g)]
    const off = offs[offs.length - 1], ext = exts[exts.length - 1]
    assert(off[1] === '914400' && off[2] === '1371600', `6b off 10%/20% got ${off[1]}/${off[2]}`)
    assert(ext[1] === '4572000' && ext[2] === '2057400', `6b ext 50%/30% got ${ext[1]}/${ext[2]}`)
  }
  // unknown size omits type
  {
    const model = { version: 2, width: 1000, height: 700, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 0, y: 0, w: 10, h: 10, lines: ['x'] }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const pres = await zip.file('ppt/presentation.xml').async('string')
    const tag = pres.match(/<p:sldSz[^>]*\/>/)?.[0] ?? ''
    assert(!tag.includes('type='), `6c unknown size no type got ${tag}`)
  }
}

// 7. Paragraphs and runs: bold+italic, size 18, color #-normalised, underline
{
  const JSZip = (await import('jszip')).default
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 0, y: 0, w: 100, h: 100,
      lines: ['HelloWorld', 'Under'],
      paras: [
        { runs: [{ text: 'Hello', bold: true, italic: true }, { text: 'World', size: 18 }, { text: 'Red', color: '#ff0000' }] },
        { runs: [{ text: 'Under', underline: true, color: '#00FF00' }] },
      ],
      kind: 'text',
    }] }],
  }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  // bold+italic run
  assert(xml.includes('b="1"') && xml.includes('i="1"'), '7a bold+italic b/i present')
  // explicitly sized run sz 1800
  assert(xml.includes('sz="1350"'), '7b sz 1350 present (18 model px = 13.5pt)')
  // coloured run normalised #ff0000 -> FF0000
  assert(xml.includes('val="FF0000"'), '7c color #ff0000 normalised to FF0000')
  assert(xml.includes('val="00FF00"'), '7c2 color #00FF00 present')
  // underlined run
  assert(xml.includes('u="sng"'), '7d underline u sng present')
  // two paragraphs
  const paras = [...xml.matchAll(/<a:p>/g)]
  assert(paras.length === 2, `7e 2 paras got ${paras.length}`)
  // block-level fallback: run without size inherits block size; run without color inherits block color
  const model2 = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: ['x'], color: '#112233', size: 20,
      paras: [{ runs: [{ text: 'inherit' }] }],
    }] }],
  }
  const buf2 = await deckToPptx(model2)
  const zip2 = await JSZip.loadAsync(buf2)
  const xml2 = await zip2.file('ppt/slides/slide1.xml').async('string')
  assert(xml2.includes('sz="1500"'), '7f inherit block size 20 -> 1500 (20 model px = 15pt)')
  assert(xml2.includes('val="112233"'), '7g inherit block color')
  // no size anywhere -> omit sz
  const model3 = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: ['x'],
      paras: [{ runs: [{ text: 'plain' }] }],
    }] }],
  }
  const buf3 = await deckToPptx(model3)
  const zip3 = await JSZip.loadAsync(buf3)
  const xml3 = await zip3.file('ppt/slides/slide1.xml').async('string')
  const rPrs = [...xml3.matchAll(/<a:rPr[^>]*>/g)].map(m => m[0])
  assert(!rPrs.some(s => s.includes('sz=')), '7h no size -> no sz attr')
  // invalid color ignored (no solidFill from invalid)
  const model4 = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: ['x'],
      paras: [{ runs: [{ text: 'bad', color: 'not-a-color' }] }],
    }] }],
  }
  const buf4 = await deckToPptx(model4)
  const zip4 = await JSZip.loadAsync(buf4)
  const xml4 = await zip4.file('ppt/slides/slide1.xml').async('string')
  assert(!xml4.includes('not-a-color') && !xml4.includes('val="not'), '7i invalid color ignored')
  // empty run still emitted
  const model5 = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: [''],
      paras: [{ runs: [{ text: '', bold: true }, { text: 'after' }] }],
    }] }],
  }
  const buf5 = await deckToPptx(model5)
  const zip5 = await JSZip.loadAsync(buf5)
  const xml5 = await zip5.file('ppt/slides/slide1.xml').async('string')
  assert(xml5.includes('<a:t xml:space="preserve"></a:t>'), '7j empty run emitted')
}

// 8. Bullets / level / align
{
  const JSZip = (await import('jszip')).default
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: ['a', 'b', 'c'],
      paras: [
        { runs: [{ text: 'a' }], bullet: true },
        { runs: [{ text: 'b' }], bullet: false },
        { runs: [{ text: 'c' }] },
      ],
    }] }],
  }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  const pBlocks = [...xml.matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)].map(m => m[1])
  assert(pBlocks[0].includes('buChar'), '8a bullet true -> buChar')
  assert(pBlocks[1].includes('buNone'), '8b bullet false -> buNone')
  assert(!pBlocks[2].includes('buChar') && !pBlocks[2].includes('buNone'), '8c absent -> neither')
  // level and align
  const model2 = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: ['x'],
      paras: [{ runs: [{ text: 'x' }], level: 1, align: 'ctr' }],
    }] }],
  }
  const buf2 = await deckToPptx(model2)
  const zip2 = await JSZip.loadAsync(buf2)
  const xml2 = await zip2.file('ppt/slides/slide1.xml').async('string')
  assert(xml2.includes('lvl="1"'), '8d lvl 1')
  assert(xml2.includes('algn="ctr"'), '8e algn ctr')
}

// 9. Legacy fallback unchanged (no paras -> lines markup byte-identical-ish)
{
  const JSZip = (await import('jszip')).default
  const model = { version: 1, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: ['hello', 'world'], color: '#112233', size: 18 }] }] }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  const paras = [...xml.matchAll(/<a:p><a:r><a:rPr lang="en-US" sz="1350"><a:solidFill><a:srgbClr val="112233"\/><\/a:solidFill><\/a:rPr><a:t xml:space="preserve">(.*?)<\/a:t><\/a:r><\/a:p>/g)].map(m => m[1])
  assert(paras.length === 2 && paras[0] === 'hello' && paras[1] === 'world', `9 legacy lines paras ${JSON.stringify(paras)}`)
}

// 10. Image block with readMedia -> media part, p:pic, r:embed, rels, Content_Types
{
  const JSZip = (await import('jszip')).default
  // 1x1 png bytes (minimal valid png)
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')
  const ref = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png'
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 80, h: 60, lines: [], kind: 'image', mediaRef: ref, alt: 'my alt' }] }],
  }
  const buf = await deckToPptx(model, { readMedia: async (r) => r === ref ? png : null })
  const zip = await JSZip.loadAsync(buf)
  assert(zip.file(`ppt/media/${ref}`) != null, '10 has media part')
  const mediaBytes = await zip.file(`ppt/media/${ref}`).async('nodebuffer')
  assert(Buffer.compare(Buffer.from(mediaBytes), png) === 0, '10 media bytes match')
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(slideXml.includes('<p:pic>'), '10 slide has p:pic')
  // r:embed id
  const embedMatch = slideXml.match(/<a:blip[^>]*r:embed="([^"]+)"/)
  assert(embedMatch != null, '10 blip r:embed present')
  const rid = embedMatch[1]
  assert(rid !== 'rId1', '10 embed rid not rId1 (layout)')
  assert(slideXml.includes('descr="my alt"'), '10 alt descr present')
  // rels maps rid -> ../media/<ref>
  const relsXml = await zip.file('ppt/slides/_rels/slide1.xml.rels').async('string')
  assert(relsXml.includes(`Target="../media/${ref}"`), '10 rels has media target')
  assert(relsXml.includes(`Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"`), '10 rels has image type')
  // Content_Types png default
  const ct = await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('Extension="png"') && ct.includes('ContentType="image/png"'), '10 ct png')
  // geometry uses same percent->EMU path (check off/ext values for 5,5,80,60)
  assert(slideXml.includes('x="609600"') && slideXml.includes('y="342900"'), '10 pic off 5%/5%')
  assert(slideXml.includes('cx="9753600"') && slideXml.includes('cy="4114800"'), '10 pic ext 80%/60%')
}

// 11. Same ref used twice -> one media part, two pics, shared rel (dedup per slide)
{
  const JSZip = (await import('jszip')).default
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')
  const ref = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png'
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [
      { x: 0, y: 0, w: 40, h: 40, lines: [], kind: 'image', mediaRef: ref, alt: 'a' },
      { x: 50, y: 50, w: 40, h: 40, lines: [], kind: 'image', mediaRef: ref, alt: 'b' },
    ] }],
  }
  const buf = await deckToPptx(model, { readMedia: async (r) => r === ref ? png : null })
  const zip = await JSZip.loadAsync(buf)
  // exactly one media part for this ref (filter ppt/media/ entries)
  const mediaFiles = Object.keys(zip.files).filter(k => k.startsWith('ppt/media/') && !zip.files[k].dir)
  assert(mediaFiles.length === 1 && mediaFiles[0] === `ppt/media/${ref}`, `11 one media part got ${JSON.stringify(mediaFiles)}`)
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  const picCount = [...slideXml.matchAll(/<p:pic>/g)].length
  assert(picCount === 2, `11 two pics got ${picCount}`)
  const embeds = [...slideXml.matchAll(/r:embed="([^"]+)"/g)].map(m => m[1])
  assert(embeds.length === 2 && embeds[0] === embeds[1], `11 shared rId for same ref got ${JSON.stringify(embeds)}`)
  const relsXml = await zip.file('ppt/slides/_rels/slide1.xml.rels').async('string')
  const imageRels = [...relsXml.matchAll(/Type="http:\/\/schemas.openxmlformats.org\/officeDocument\/2006\/relationships\/image"/g)].length
  assert(imageRels === 1, `11 one image rel (shared) got ${imageRels}`)
}

// 12. Image with no readMedia / unresolvable -> placeholder text, no media part
{
  const JSZip = (await import('jszip')).default
  const ref = 'cccccccccccccccccccccccccccccccccccccccc.png'
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: [], kind: 'image', mediaRef: ref, alt: 'fallback alt' }] }],
  }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  assert(zip.file(`ppt/media/${ref}`) == null, '12 no media part')
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(!slideXml.includes('<p:pic>'), '12 no p:pic')
  assert(slideXml.includes('fallback alt'), '12 placeholder has alt text')
  // with readMedia returning null -> same fallback
  const buf2 = await deckToPptx(model, { readMedia: async () => null })
  const zip2 = await JSZip.loadAsync(buf2)
  assert(zip2.file(`ppt/media/${ref}`) == null, '12b no media part null readMedia')
  const slideXml2 = await zip2.file('ppt/slides/slide1.xml').async('string')
  assert(slideXml2.includes('fallback alt'), '12b placeholder alt')
}

// 13. jpg image -> Content_Types jpeg entry correct
{
  const JSZip = (await import('jszip')).default
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  const ref = 'dddddddddddddddddddddddddddddddddddddddd.jpg'
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 0, y: 0, w: 50, h: 50, lines: [], kind: 'image', mediaRef: ref }] }],
  }
  const buf = await deckToPptx(model, { readMedia: async (r) => r === ref ? jpgBytes : null })
  const zip = await JSZip.loadAsync(buf)
  assert(zip.file(`ppt/media/${ref}`) != null, '13 has jpg media')
  const ct = await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('Extension="jpg"') && ct.includes('ContentType="image/jpeg"'), '13 ct jpg jpeg')
  // also test that png+jpg together emits both defaults
  const pngBytes = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')
  const pngRef = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.png'
  const model2 = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [
      { x: 0, y: 0, w: 40, h: 40, lines: [], kind: 'image', mediaRef: pngRef },
      { x: 50, y: 50, w: 40, h: 40, lines: [], kind: 'image', mediaRef: ref },
    ] }],
  }
  const buf2 = await deckToPptx(model2, { readMedia: async (r) => r === pngRef ? pngBytes : r === ref ? jpgBytes : null })
  const zip2 = await JSZip.loadAsync(buf2)
  const ct2 = await zip2.file('[Content_Types].xml').async('string')
  assert(ct2.includes('Extension="png"') && ct2.includes('image/png'), '13b ct has png')
  assert(ct2.includes('Extension="jpg"') && ct2.includes('image/jpeg'), '13b ct has jpg')
}

// 14. 2x3 table -> a:tbl with 2 tr, 3 gridCol, cell text, null empty
{
  const JSZip = (await import('jszip')).default
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{
      x: 10, y: 10, w: 60, h: 40, lines: [], kind: 'table',
      table: { rows: 2, cols: 3, cells: [['a', 'b', null], ['c <>&"', 'd', 'e']] },
    }] }],
  }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(slideXml.includes('<p:graphicFrame>'), '14 has graphicFrame')
  assert(slideXml.includes('uri="http://schemas.openxmlformats.org/drawingml/2006/table"'), '14 table uri')
  assert(slideXml.includes('<a:tbl>'), '14 has a:tbl')
  const gridCols = [...slideXml.matchAll(/<a:gridCol\b/g)].length
  assert(gridCols === 3, `14 3 gridCol got ${gridCols}`)
  const trs = [...slideXml.matchAll(/<a:tr\b/g)].length
  assert(trs === 2, `14 2 tr got ${trs}`)
  assert(slideXml.includes('>a</a:t>') || slideXml.includes('>a<'), '14 cell a present')
  assert(slideXml.includes('&lt;') && slideXml.includes('&amp;') && slideXml.includes('&quot;'), '14 cell escaped')
  assert(!slideXml.includes('>null<'), '14 null not string null')
  // check empty cell produces empty t (not null text)
  const emptyCells = [...slideXml.matchAll(/<a:t xml:space="preserve"><\/a:t>/g)].length
  assert(emptyCells >= 1, `14 empty cell t got ${emptyCells}`)
  // geometry uses pct->EMU (already checked for image, also verify table frame uses same path)
  assert(slideXml.includes('<p:nvGraphicFramePr>'), '14 nvGraphicFramePr')
}

// 15. Chart block -> label in slide XML (roundedRect placeholder)
{
  const JSZip = (await import('jszip')).default
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 80, h: 60, lines: [], kind: 'chart', chartLabel: 'Sales 2024' }] }],
  }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(slideXml.includes('Sales 2024'), '15 chart label present')
  assert(slideXml.includes('roundRect'), '15 chart roundRect')
}

// 16. Regression: plain text block still same markup, legacy lines untouched
{
  const JSZip = (await import('jszip')).default
  const model = { version: 1, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: ['hello', 'world'], color: '#112233', size: 18 }] }] }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  const paras = [...xml.matchAll(/<a:p><a:r><a:rPr lang="en-US" sz="1350"><a:solidFill><a:srgbClr val="112233"\/><\/a:solidFill><\/a:rPr><a:t xml:space="preserve">(.*?)<\/a:t><\/a:r><\/a:p>/g)].map(m => m[1])
  assert(paras.length === 2 && paras[0] === 'hello' && paras[1] === 'world', `16 legacy ${JSON.stringify(paras)}`)
  // also ensure no p:pic/graphicFrame when only text
  assert(!xml.includes('<p:pic>'), '16 no pic')
  assert(!xml.includes('<p:graphicFrame>'), '16 no graphicFrame')
}

// 17. Shape fills/outlines/rot/geom/flip + order + picture fill + plain identity
{
  const JSZip = (await import('jszip')).default
  // helper to extract first p:sp's p:spPr inner
  function firstSpPr(xml) {
    const m = xml.match(/<p:sp>.*?<p:spPr>([\s\S]*?)<\/p:spPr>/)
    return m ? m[1] : null
  }
  // 17a solid fill
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], fill: { kind: 'solid', color: '#FF0000' } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert(spPr !== null, '17a spPr exists')
    assert(spPr.includes('<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'), '17a solid fill FF0000')
  }
  // 17b gradient with two stops + lin ang
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], fill: { kind: 'gradient', color: '#FF0000', color2: '#0000FF', angle: 90 } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert(spPr.includes('<a:gradFill>'), '17b gradFill present')
    const gsCount = [...spPr.matchAll(/<a:gs\b/g)].length
    assert(gsCount === 2, `17b two gs got ${gsCount}`)
    assert(spPr.includes('<a:lin ang="5400000"'), '17b lin ang 90*60000=5400000')
    assert(spPr.includes('val="FF0000"') && spPr.includes('val="0000FF"'), '17b grad colors')
  }
  // 17m: a translucent fill stays translucent. Dropping alpha painted a cover wash as an opaque block.
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], fill: { kind: 'solid', color: '#3366CC', alpha: 0.35 } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const spPr = firstSpPr(await zip.file('ppt/slides/slide1.xml').async('string'))
    assert(spPr.includes('<a:srgbClr val="3366CC"><a:alpha val="35000"/></a:srgbClr>'), '17m solid fill keeps alpha')
  }
  // 17n: per-stop alpha on a gradient
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], fill: { kind: 'gradient', color: '#FF0000', color2: '#0000FF', angle: 45, alpha: 0.2, alpha2: 0.9 } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const spPr = firstSpPr(await zip.file('ppt/slides/slide1.xml').async('string'))
    assert(spPr.includes('<a:gradFill>') && spPr.includes('<a:alpha val="20000"/>') && spPr.includes('<a:alpha val="90000"/>'), '17n gradient keeps both stop alphas')
  }
  // 17o: background-clip:text carries the glyph paint on the run, never as a shape fill
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['Fatiao'], color: '#123456', textFill: { kind: 'gradient', color: '#FF00AA', color2: '#00AAFF', angle: 90 } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert((spPr.match(/<a:gradFill>/g) || []).length === 0, '17o gradient text paints no shape fill')
    assert(/<a:rPr[^>]*>\s*<a:gradFill>/.test(xml), '17o run carries the gradient fill')
    assert(xml.includes('val="FF00AA"') && xml.includes('val="00AAFF"'), '17o gradient text colours survive')
  }
  // 17p: per-run fills (a coloured/gradient span inside a headline)
  {
    const model = {
      version: 2, width: 1280, height: 720,
      slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 60, h: 20, lines: ['AB'], paras: [{ runs: [{ text: 'A', color: '#111111' }, { text: 'B', fill: { kind: 'gradient', color: '#FF0000', color2: '#00FF00', angle: 0 } }] }] }] }],
    }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    assert(xml.includes('<a:solidFill><a:srgbClr val="111111"/></a:solidFill>'), '17p plain run keeps its colour')
    assert((xml.match(/<a:gradFill>/g) || []).length === 1, '17p exactly one gradient run')
    assert(xml.includes('val="FF0000"') && xml.includes('val="00FF00"'), '17p gradient run colours')
  }
  // 17c line with color/width/dash
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], line: { color: '#00FF00', width: 2, dash: 'dash' } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert(spPr.includes('<a:ln w="25400"'), '17c ln w 2*12700=25400')
    assert(spPr.includes('val="00FF00"'), '17c ln color 00FF00')
    assert(spPr.includes('<a:prstDash val="dash"'), '17c prstDash dash')
  }
  // 17d line none
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], line: { none: true } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert(spPr.includes('<a:ln><a:noFill/></a:ln>'), '17d ln noFill')
  }
  // 17e rot 270 + flipH
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], rot: 270, flipH: true }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert(spPr.includes('rot="16200000"'), '17e rot 270*60000=16200000')
    assert(spPr.includes('flipH="1"'), '17e flipH 1')
    // plain rot absence check: no rot attr when not set handled in 17g
  }
  // 17f element order xfrm -> prstGeom -> fill -> ln
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], geom: 'ellipse', fill: { kind: 'solid', color: '#FF0000' }, line: { color: '#00FF00', width: 1 }, rot: 10 }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    const ixXfrm = spPr.indexOf('<a:xfrm')
    const ixGeom = spPr.indexOf('<a:prstGeom')
    const ixFill = spPr.indexOf('<a:solidFill>')
    const ixLn = spPr.indexOf('<a:ln')
    assert(ixXfrm >= 0 && ixGeom >= 0 && ixFill >= 0 && ixLn >= 0, '17f all present for order')
    assert(ixXfrm < ixGeom && ixGeom < ixFill && ixFill < ixLn, `17f order xfrm(${ixXfrm})<geom(${ixGeom})<fill(${ixFill})<ln(${ixLn})`)
  }
  // 17g picture fill reuses media machinery
  {
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')
    const ref = 'ffffffffffffffffffffffffffffffffffffffff.png'
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], fill: { kind: 'picture', mediaRef: ref } }] }] }
    const buf = await deckToPptx(model, { readMedia: async (r) => r === ref ? png : null })
    const zip = await JSZip.loadAsync(buf)
    assert(zip.file(`ppt/media/${ref}`) != null, '17g picture fill media part')
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert(spPr.includes('<a:blipFill>'), '17g blipFill present')
    const m = spPr.match(/<a:blip[^>]*r:embed="([^"]+)"/)
    assert(m != null, '17g blip r:embed')
    const rid = m[1]
    const rels = await zip.file('ppt/slides/_rels/slide1.xml.rels').async('string')
    assert(rels.includes(`Target="../media/${ref}"`) && rels.includes(rid), '17g rels has picture fill media')
    const ct = await zip.file('[Content_Types].xml').async('string')
    assert(ct.includes('Extension="png"'), '17g ct png for picture fill')
  }
  // 17h plain block with no fill/line/rot still byte-identical fragment
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: ['plain'] }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    // expected exact spPr fragment for plain block: no rot/flip attrs, rect geom, explicit noFill (PowerPoint defaults missing fill to white)
    // x=10% -> 1219200, y=10% -> 685800, w=80% -> 9753600, h=20% -> 1371600 at 1280x720
    const expected = '<p:spPr><a:xfrm><a:off x="1219200" y="685800"/><a:ext cx="9753600" cy="1371600"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>'
    assert(xml.includes(expected), `17h plain spPr identical got ${xml.match(/<p:spPr>.*?<\/p:spPr>/)?.[0]?.slice(0,160)}`)
  }
  // 17i text-less decorated block moves to its own layout (round 8 / F1) with an empty txBody
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: [], fill: { kind: 'solid', color: '#FF0000' } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
    assert(!slideXml.includes('<p:sp><p:nvSpPr'), '17i text-less shape not in slide (moved to layout)')
    const layoutXml = await zip.file('ppt/slideLayouts/slideLayout1.xml').async('string')
    assert(layoutXml.includes('<p:txBody>'), '17i layout has txBody')
    assert(layoutXml.includes('<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'), '17i layout carries the decoration fill')
  }
  // 17j fill none emits noFill
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], fill: { kind: 'none' } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPr(xml)
    assert(spPr.includes('<a:noFill/>'), '17j fill none noFill')
  }
}

// 18. PowerPoint-class completeness: presProps/viewProps/tableStyles + docProps core/app fully wired
{
  const JSZip = (await import('jszip')).default
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')
  const ref = '1111111111111111111111111111111111111111.png'
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [
      { bg: 'FFFFFF', fg: '#111', blocks: [
        { x: 5, y: 5, w: 40, h: 40, lines: [], kind: 'image', mediaRef: ref, alt: 'img' },
        { x: 50, y: 50, w: 40, h: 40, lines: [], kind: 'table', table: { rows: 2, cols: 2, cells: [['a', 'b'], ['c', null]] } },
      ] },
      { bg: 'FFFFFF', fg: '#111', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['two'] }] },
    ],
  }
  const buf = await deckToPptx(model, { readMedia: async (r) => r === ref ? png : null })
  const zip = await JSZip.loadAsync(buf)

  // 18a five new parts present, declared with exact content type, parse as XML
  const newParts = {
    'ppt/presProps.xml': { ct: 'application/vnd.openxmlformats-officedocument.presentationml.presProps+xml', root: 'p:presentationPr' },
    'ppt/viewProps.xml': { ct: 'application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml', root: 'p:viewPr' },
    'ppt/tableStyles.xml': { ct: 'application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml', root: 'a:tblStyleLst' },
    'docProps/app.xml': { ct: 'application/vnd.openxmlformats-officedocument.extended-properties+xml', root: 'Properties' },
    'docProps/core.xml': { ct: 'application/vnd.openxmlformats-package.core-properties+xml', root: 'cp:coreProperties' },
  }
  const ct = await zip.file('[Content_Types].xml').async('string')
  for (const [name, meta] of Object.entries(newParts)) {
    assert(zip.file(name) != null, '18a has ' + name)
    assert(ct.includes(`PartName="/${name}" ContentType="${meta.ct}"`), `18b ct override ${name}`)
    const xml = await zip.file(name).async('string')
    assert(await parsesXmlAs(xml, meta.root), `18d parses ${name}`)
  }

  // 18e full declared <-> present set (both directions)
  const overrides = [...ct.matchAll(/<Override PartName="([^"]+)" ContentType="([^"]+)"/g)]
  const overrideParts = new Set(overrides.map(m => m[1].replace(/^\//, '')))
  assert(overrideParts.size === overrides.length, '18e no duplicate Override PartName')
  for (const part of overrideParts) assert(zip.file(part) != null, `18e Override part present: ${part}`)
  const defaults = new Set([...ct.matchAll(/<Default Extension="([^"]+)"/g)].map(m => m[1].toLowerCase()))
  for (const name of Object.keys(zip.files)) {
    const f = zip.files[name]
    if (f.dir || name.endsWith('/')) continue
    const ext = name.split('.').pop().toLowerCase()
    assert(overrideParts.has(name) || defaults.has(ext), `18e part declared: ${name}`)
  }

  // 18c relationship wiring + resolvability
  async function loadRels(relsPath, baseDir) {
    const xml = await zip.file(relsPath).async('string')
    assert(await parsesXmlAs(xml, 'Relationships'), '18c parses ' + relsPath)
    const rels = [...xml.matchAll(/<Relationship Id="([^"]+)" Type="([^"]+)" Target="([^"]+)"\/>/g)].map(m => ({ id: m[1], type: m[2], target: m[3] }))
    const ids = rels.map(r => r.id)
    assert(new Set(ids).size === ids.length, '18c distinct ids in ' + relsPath)
    for (const r of rels) {
      let resolved
      if (r.target.startsWith('/')) resolved = r.target.slice(1)
      else if (baseDir === '') resolved = r.target
      else {
        resolved = baseDir + '/' + r.target
        while (resolved.includes('/../')) resolved = resolved.replace(/[^/]+\/\.\.\//, '')
      }
      assert(zip.file(resolved) != null, `18c resolvable target ${relsPath} ${r.id} -> ${r.target} (${resolved})`)
    }
    return rels
  }

  const rootRels = await loadRels('_rels/.rels', '')
  const officeDoc = rootRels.find(r => r.type.endsWith('/officeDocument'))
  const coreProps = rootRels.find(r => r.type === 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties')
  const extProps = rootRels.find(r => r.type.endsWith('/extended-properties'))
  assert(officeDoc != null && officeDoc.target === 'ppt/presentation.xml', '18c root rels officeDocument')
  assert(coreProps != null && coreProps.target === 'docProps/core.xml', '18c root rels core-properties')
  assert(extProps != null && extProps.target === 'docProps/app.xml', '18c root rels extended-properties')
  assert(officeDoc.id !== coreProps.id, '18c officeDocument/core-properties distinct ids')

  const presRels = await loadRels('ppt/_rels/presentation.xml.rels', 'ppt')
  const presRel = presRels.find(r => r.type.endsWith('/presProps'))
  const viewRel = presRels.find(r => r.type.endsWith('/viewProps'))
  const tblRel = presRels.find(r => r.type.endsWith('/tableStyles'))
  assert(presRel != null && presRel.target === 'presProps.xml', '18c presProps rel')
  assert(viewRel != null && viewRel.target === 'viewProps.xml', '18c viewProps rel')
  assert(tblRel != null && tblRel.target === 'tableStyles.xml', '18c tableStyles rel')
  const slideMasterRel = presRels.find(r => r.type.endsWith('/slideMaster'))
  const themeRel = presRels.find(r => r.type.endsWith('/theme'))
  const newRelIds = [presRel.id, viewRel.id, tblRel.id]
  assert(new Set(newRelIds).size === 3, '18c presProps/viewProps/tableStyles distinct ids')
  for (const id of newRelIds) assert(id !== slideMasterRel.id && id !== themeRel.id, '18c no id collide with slideMaster/theme: ' + id)

  const appXml = await zip.file('docProps/app.xml').async('string')
  assert(appXml.includes('<Application>Fatiao</Application>'), '18c app Application Fatiao')
  assert(appXml.includes('<Slides>2</Slides>'), '18c app Slides=2')
  assert(appXml.indexOf('<Application>') < appXml.indexOf('<PresentationFormat>') && appXml.indexOf('<PresentationFormat>') < appXml.indexOf('<Slides>'), '18c app child order')
  const coreXml = await zip.file('docProps/core.xml').async('string')
  assert(coreXml.includes('xsi:type="dcterms:W3CDTF"'), '18c core W3CDTF timestamps')
  assert(!coreXml.includes('<dc:title>'), '18c core omits title (no title in model)')

  // 18f regression: image media part + rels + Default entry, table frame intact
  assert(zip.file(`ppt/media/${ref}`) != null, '18f image media part')
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(slideXml.includes('<p:pic>'), '18f slide has p:pic')
  assert(slideXml.includes('<p:graphicFrame>'), '18f slide has graphicFrame')
  const slideRels = await zip.file('ppt/slides/_rels/slide1.xml.rels').async('string')
  assert(slideRels.includes(`Target="../media/${ref}"`), '18f slide rels media target')
  assert(ct.includes('Extension="png"') && ct.includes('ContentType="image/png"'), '18f ct png default')
}

// 19. Slide background picture (bgMediaRef) round-trips: media part + p:bg blipFill + rels + parseDeck reads same ref back
{
  const JSZip = (await import('jszip')).default
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082', 'hex')
  const ref = `${createHash('sha1').update(png).digest('hex')}.png`
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [
      { bg: 'FF0000', fg: '#111', bgMediaRef: ref, blocks: [{ x: 5, y: 5, w: 80, h: 20, lines: ['over bg pic'] }] },
    ],
  }
  const buf = await deckToPptx(model, { readMedia: async (r) => r === ref ? png : null })
  const zip = await JSZip.loadAsync(buf)
  // media part present and byte-identical
  assert(zip.file(`ppt/media/${ref}`) != null, '19 has bg media part')
  const mediaBytes = await zip.file(`ppt/media/${ref}`).async('nodebuffer')
  assert(Buffer.compare(Buffer.from(mediaBytes), png) === 0, '19 bg media bytes match')
  // slide XML emits p:bg -> p:bgPr -> a:blipFill with r:embed, not the solid fill
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(slideXml.includes('<p:bg><p:bgPr><a:blipFill>'), '19 slide p:bg blipFill present')
  const bgEmbed = slideXml.match(/<p:bg><p:bgPr><a:blipFill><a:blip[^>]*r:embed="([^"]+)"/)?.[1]
  assert(bgEmbed != null, '19 bg blip r:embed present')
  assert(bgEmbed !== 'rId1', '19 bg embed rid not rId1 (layout)')
  assert(!slideXml.includes('<a:solidFill><a:srgbClr val="FF0000"/>'), '19 bg solid fill FF0000 replaced by picture')
  // slide rels point rId -> ../media/<ref> with image type
  const relsXml = await zip.file('ppt/slides/_rels/slide1.xml.rels').async('string')
  assert(relsXml.includes(`Target="../media/${ref}"`), '19 rels has bg media target')
  assert(relsXml.includes(`Id="${bgEmbed}"`), `19 rels has bg rId ${bgEmbed}`)
  assert(relsXml.includes('Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"'), '19 rels bg image type')
  // Content_Types png default (media part declared)
  const ct = await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('Extension="png"') && ct.includes('ContentType="image/png"'), '19 ct png default')
  // round-trip: parseDeck reads the same bgMediaRef back
  const p = tmpPptx(buf, 'bg.pptx')
  const back = await parseDeck(p)
  assert(back !== null && back.slides.length === 1, '19 roundtrip parse')
  assert(back.slides[0].bgMediaRef === ref, `19 roundtrip bgMediaRef ${ref} got ${back.slides[0].bgMediaRef}`)
  // picture bg has no solid colour channel (p:bgPr holds a single fill); parseDeck falls back to the master's FFFFFF — the FF0000 solid bg is intentionally dropped because the picture wins.
  assert(back.slides[0].bg.toUpperCase() === 'FFFFFF', `19 roundtrip bg FFFFFF (master fallback) got ${back.slides[0].bg}`)
}

// 20. bgMediaRef with no media available -> solid fill fallback, no blipFill, no bgMediaRef on roundtrip
{
  const JSZip = (await import('jszip')).default
  const ref = '9999999999999999999999999999999999999999.png'
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '112233', fg: '#111', bgMediaRef: ref, blocks: [{ x: 0, y: 0, w: 50, h: 50, lines: ['no bg media'] }] }],
  }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  assert(zip.file(`ppt/media/${ref}`) == null, '20 no media part for unresolved bgMediaRef')
  const slideXml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(!slideXml.includes('<a:blipFill>'), '20 no blipFill for unresolved bgMediaRef')
  assert(slideXml.includes('<p:bg><p:bgPr><a:solidFill><a:srgbClr val="112233"/>'), '20 solid fill fallback preserved')
  assert(slideXml.includes('<a:effectLst/>'), '20 p:bgPr has effectLst')
  const p = tmpPptx(buf, 'bgfallback.pptx')
  const back = await parseDeck(p)
  assert(back !== null && back.slides.length === 1, '20 roundtrip parse')
  assert(back.slides[0].bg.toUpperCase() === '112233', '20 roundtrip bg 112233')
  assert(back.slides[0].bgMediaRef === undefined, `20 roundtrip no bgMediaRef got ${back.slides[0].bgMediaRef}`)
}

// 21. Decoration→layout (round 8 / F1): background decorations move to their own layout, foreground
// overlays stay in the slide, empty layouts get an invisible fallback, and the wiring lists all N layouts.
{
  const JSZip = (await import('jszip')).default
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [
      {
        bg: 'FFFFFF', fg: '#111',
        blocks: [
          { x: 0, y: 0, w: 100, h: 100, lines: [], fill: { kind: 'solid', color: '#FF0000' } }, // bg decoration (before text)
          { x: 10, y: 10, w: 80, h: 20, lines: ['title'] }, // text
        ],
      },
      {
        bg: 'FFFFFF', fg: '#111',
        blocks: [
          { x: 10, y: 10, w: 80, h: 20, lines: ['overlaid'] }, // text (index 0)
          { x: 10, y: 10, w: 80, h: 20, lines: [], fill: { kind: 'solid', color: '#00FF00' } }, // fg decoration overlapping text AFTER it → stays
        ],
      },
    ],
  }
  const buf = await deckToPptx(model)
  const zip = await JSZip.loadAsync(buf)
  const s1 = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(!s1.includes('val="FF0000"'), '21 slide1 has no decor fill')
  assert(s1.includes('>title</a:t>'), '21 slide1 keeps text')
  const l1 = await zip.file('ppt/slideLayouts/slideLayout1.xml').async('string')
  assert(l1.includes('<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'), '21 layout1 carries bg decoration')
  const s2 = await zip.file('ppt/slides/slide2.xml').async('string')
  assert(s2.includes('val="00FF00"'), '21 slide2 keeps foreground decoration')
  assert(s2.includes('>overlaid</a:t>'), '21 slide2 keeps text')
  const l2 = await zip.file('ppt/slideLayouts/slideLayout2.xml').async('string')
  assert(l2.includes('<a:noFill/>'), '21 layout2 fallback has noFill')
  assert(l2.includes('<a:ln><a:noFill/></a:ln>'), '21 layout2 fallback has no line')
  const master = await zip.file('ppt/slideMasters/slideMaster1.xml').async('string')
  const sldLayoutIds = [...master.matchAll(/<p:sldLayoutId /g)].length
  assert(sldLayoutIds === 2, `21 master sldLayoutIdLst has 2 entries got ${sldLayoutIds}`)
  assert(master.includes('r:id="rId1"') && master.includes('r:id="rId2"'), '21 master rId1/rId2 layout refs')
  const masterRels = await zip.file('ppt/slideMasters/_rels/slideMaster1.xml.rels').async('string')
  assert(masterRels.includes('Target="../slideLayouts/slideLayout1.xml"'), '21 master rels → layout1')
  assert(masterRels.includes('Target="../slideLayouts/slideLayout2.xml"'), '21 master rels → layout2')
  assert(masterRels.includes('relationships/theme'), '21 master rels → theme')
  const l1Rels = await zip.file('ppt/slideLayouts/_rels/slideLayout1.xml.rels').async('string')
  assert(l1Rels.includes('slideMaster'), '21 layout1 rels → master')
  const s1Rels = await zip.file('ppt/slides/_rels/slide1.xml.rels').async('string')
  assert(s1Rels.includes('Target="../slideLayouts/slideLayout1.xml"'), '21 slide1 rels → layout1')
  const s2Rels = await zip.file('ppt/slides/_rels/slide2.xml.rels').async('string')
  assert(s2Rels.includes('Target="../slideLayouts/slideLayout2.xml"'), '21 slide2 rels → layout2')
  const ct = await zip.file('[Content_Types].xml').async('string')
  assert(ct.includes('/ppt/slideLayouts/slideLayout1.xml') && ct.includes('/ppt/slideLayouts/slideLayout2.xml'), '21 ct has both layout overrides')
}

// 22. embedded webfonts: parts + rels + content type + a schema-ordered p:embeddedFontLst
{
  const JSZip = (await import('jszip')).default
  const model = {
    version: 2,
    width: 1280,
    height: 720,
    slides: [{ bg: '#FDF7FB', fg: '#3A1F33', blocks: [{ x: 5, y: 5, w: 60, h: 10, lines: ['Inter run'], kind: 'text', latin: 'Inter', ea: 'Microsoft YaHei' }] }],
  }
  const fontBytes = Buffer.alloc(2048, 1)
  const buf = await deckToPptx(model, { fonts: [{ family: 'Inter', bytes: fontBytes, weight: '400', style: 'normal' }] })
  const zip = await JSZip.loadAsync(buf)
  const pres = await zip.file('ppt/presentation.xml').async('string')
  assert(pres.includes('<p:embeddedFontLst>') && pres.includes('<p:font typeface="Inter"'), '22 presentation carries p:embeddedFontLst with the family')
  // CT_Presentation order: embeddedFontLst comes after notesSz (before custShowLst/defaultTextStyle)
  assert(pres.indexOf('<p:embeddedFontLst>') > pres.indexOf('<p:notesSz'), '22 embeddedFontLst sits after p:notesSz')
  const rels = await zip.file('ppt/_rels/presentation.xml.rels').async('string')
  assert(/relationships\/font" Target="fonts\/embeddedFont1\.fntdata"/.test(rels), '22 presentation rels point at the font part')
  const ct = await zip.file('[Content_Types].xml').async('string')
  assert(/<Default Extension="fntdata" ContentType="application\/x-fontdata"\/>/.test(ct), '22 content types declare fntdata')
  const part = await zip.file('ppt/fonts/embeddedFont1.fntdata').async('nodebuffer')
  assert(part.length === fontBytes.length, '22 font part carries the bytes')
  assert(Object.keys(zip.files).every((n) => !n.endsWith('/')), '22 no directory entries with embedded fonts')
  const noFonts = await deckToPptx(model)
  const zipNo = await JSZip.loadAsync(noFonts)
  const presNo = await zipNo.file('ppt/presentation.xml').async('string')
  assert(!presNo.includes('embeddedFontLst'), '22 no fonts option leaves the presentation unchanged')
}

// 23. model px -> pt conversion and measured-box body properties.
// The deck canvas is authored in px (a 1920x1080 deck uses 72px headings) on a 1280x720 model whose
// slide is 960x540pt, so 1 model px = 0.75pt. Emitting px as pt made text exactly 2x too large on a
// 1920px deck and it overflowed every box in PowerPoint and third-party viewers.
{
  const JSZip = (await import('jszip')).default
  // build the model directly (parseDeck reads a real pptx file, not a model object)
  const mkModel = (size) => ({
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '#FFFFFF', fg: '#111111', blocks: [{ x: 0, y: 0, w: 50, h: 10, lines: ['x'], kind: 'text', size }] }],
  })
  const szOf = async (size) => {
    const zip = await JSZip.loadAsync(await deckToPptx(mkModel(size)))
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    return /sz="(\d+)"/.exec(xml)?.[1]
  }
  assert(await szOf(72) === '5400', '23 a 72 model px heading is 54pt, not 72pt')
  assert(await szOf(48) === '3600', '23 a 48 model px heading is 36pt')
  assert(await szOf(96) === '7200', '23 a 96 model px display line is 72pt')
  const zip = await JSZip.loadAsync(await deckToPptx(mkModel(20)))
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  assert(/<a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"\/>/.test(xml),
    '23 measured text boxes zero the OOXML insets (defaults are 0.1in/0.05in and swallowed tight boxes)')
}

// 24. B1 line alpha: line with alpha writes <a:alpha>, without keeps opaque
{
  const JSZip = (await import('jszip')).default
  function firstSpPrLine(xml) {
    const m = xml.match(/<p:sp>.*?<p:spPr>([\s\S]*?)<\/p:spPr>/)
    return m ? m[1] : ''
  }
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], line: { color: '#C0CAF5', width: 1, alpha: 0.12 } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPrLine(xml)
    assert(spPr.includes('<a:solidFill><a:srgbClr val="C0CAF5"><a:alpha val="12000"/></a:srgbClr></a:solidFill>'), '24a line alpha 0.12 -> alpha val 12000')
  }
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hi'], line: { color: '#C0CAF5', width: 1 } }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    const spPr = firstSpPrLine(xml)
    assert(spPr.includes('<a:solidFill><a:srgbClr val="C0CAF5"/></a:solidFill>'), '24b line without alpha stays opaque')
    assert(!spPr.includes('<a:alpha'), '24b no alpha tag for opaque line')
  }
}

// 25. B2 line height: text block with lnSpcPct writes a:pPr > a:lnSpc > a:spcPct
{
  const JSZip = (await import('jszip')).default
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hello'], lnSpcPct: 115000 }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    assert(/<a:pPr><a:lnSpc><a:spcPct val="115000"\/><\/a:lnSpc><\/a:pPr>/.test(xml), '25a lnSpcPct 115000 -> a:pPr with lnSpc/spcPct')
  }
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hello'], paras: [{ runs: [{ text: 'hello' }], align: 'ctr' }] }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    // paras with lnSpc: lnSpc must be FIRST child of a:pPr before buChar/algn handling
    const model2 = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['x'], lnSpcPct: 120000, paras: [{ runs: [{ text: 'x' }], bullet: true }] }] }] }
    const buf2 = await deckToPptx(model2)
    const zip2 = await JSZip.loadAsync(buf2)
    const xml2 = await zip2.file('ppt/slides/slide1.xml').async('string')
    const pPrMatch = xml2.match(/<a:pPr[^>]*>([\s\S]*?)<\/a:pPr>/)
    assert(pPrMatch != null, '25b para with lnSpc+bullet has pPr')
    const inner = pPrMatch[1]
    assert(inner.indexOf('<a:lnSpc>') < inner.indexOf('<a:buChar'), '25b lnSpc comes before buChar inside a:pPr')
  }
  {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 40, h: 20, lines: ['hello'] }] }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    const xml = await zip.file('ppt/slides/slide1.xml').async('string')
    assert(!xml.includes('<a:lnSpc>'), '25c no lnSpc when lnSpcPct absent')
  }
}


// 26. export-fidelity gaps: hard breaks become <a:br/>, single-line blocks stop wrapping, thin rules
// stay. All three were found by rendering a real pptx next to the preview and diffing (a caption's
// last character dropped to a line of its own; two authored lines merged into one; every divider gone).
{
  const JSZip = (await import('jszip')).default
  const slideOf = async (blocks) => {
    const model = { version: 2, width: 1280, height: 720, slides: [{ bg: 'FFFFFF', fg: '#111111', blocks }] }
    const buf = await deckToPptx(model)
    const zip = await JSZip.loadAsync(buf)
    return zip.file('ppt/slides/slide1.xml').async('string')
  }

  // 26a gap 1 — plain lines path
  {
    const xml = await slideOf([{ x: 10, y: 10, w: 40, h: 20, lines: ['第一行\n第二行'] }])
    assert(xml.includes('<a:br>'), '26a a \n in a line becomes <a:br/>')
    assert(xml.includes('第一行') && xml.includes('第二行'), '26a both halves survive')
    assert(!xml.includes('第一行\n第二行'), '26a the raw newline is not left inside a:t (viewers collapse it)')
  }
  // 26b gap 1 — rich-run (paras) path
  {
    const xml = await slideOf([{ x: 10, y: 10, w: 40, h: 20, lines: ['A\nB'], paras: [{ runs: [{ text: 'A\nB', bold: true }] }] }])
    assert(xml.includes('<a:br>'), '26b paras path also emits <a:br/>')
    assert(/<a:br><a:rPr[^>]*b="1"/.test(xml), '26b the break carries the run properties')
  }
  // 26c gap 3 — noWrap
  {
    const off = await slideOf([{ x: 10, y: 10, w: 40, h: 4, lines: ['一行文字'] }])
    assert(off.includes('wrap="square"'), '26c default body still wraps (wrap="square")')
    const on = await slideOf([{ x: 10, y: 10, w: 40, h: 4, lines: ['一行文字'], noWrap: true }])
    assert(on.includes('wrap="none"'), '26c noWrap block writes wrap="none"')
    assert(!on.includes('wrap="square"'), '26c noWrap block does not also write wrap="square"')
  }
  // 26d gap 2 — a hairline rule is a real shape AND keeps its thickness.
  // Background decorations are emitted into slideLayoutN.xml (they must paint under the text), so both
  // files have to be searched; the first version of this check read only ppt/slides and "failed" on
  // perfectly correct output.
  {
    const JSZip2 = (await import('jszip')).default
    const model = {
      version: 2, width: 1280, height: 720,
      slides: [{
        bg: 'FFFFFF', fg: '#111111',
        blocks: [
          { x: 5, y: 10, w: 40, h: 8, lines: ['a heading'], size: 24 },
          { x: 5, y: 50, w: 48, h: 0.09, lines: [], fill: { kind: 'solid', color: '#2A2E3F' } },
          { x: 5, y: 60, w: 5, h: 0.28, lines: [], fill: { kind: 'solid', color: '#7AA2F7' } },
        ],
      }],
    }
    const buf = await deckToPptx(model)
    const zip = await JSZip2.loadAsync(buf)
    const all =
      (await zip.file('ppt/slides/slide1.xml').async('string')) +
      (await zip.file('ppt/slideLayouts/slideLayout1.xml').async('string'))
    assert(all.includes('2A2E3F') && all.includes('7AA2F7'), '26d thin rules keep their fill (slide or layout)')
    assert((all.match(/<p:sp>/g) ?? []).length >= 3, '26d both rules and the heading are real shapes')

    const emuH = 720 * 9525
    const cys = [...all.matchAll(/<a:ext cx="\d+" cy="(\d+)"\/>/g)].map((m) => Number(m[1]))
    const thin = cys.filter((cy) => cy > 0 && cy < emuH * 0.01)
    assert(thin.length >= 2, '26d hairlines keep a sub-1% height (a 1% floor inflated them ~11x)')
    assert(Math.max(...thin) < emuH * 0.006, `26d hairline stays thin (largest ${Math.max(...thin)} EMU of ${emuH})`)
  }
}


// 27. B1: a measured graphic arrives as kind:'image' + a mediaRef, and the writer embeds it as a
// picture. Without the media map entry the writer falls back to a placeholder text box, which is why
// the ref has to be resolvable (see the plan/model agreement check in exportFormats.selfcheck).
{
  const JSZip = (await import('jszip')).default
  const PNG_1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64',
  )
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{
      bg: 'FFFFFF', fg: '#111111',
      blocks: [
        { x: 5, y: 10, w: 40, h: 8, lines: ['heading'], size: 24 },
        { x: 5, y: 40, w: 60, h: 25, lines: [], kind: 'image', mediaRef: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', alt: 'pipeline diagram' },
      ],
    }],
  }
  const buf = await deckToPptx(model, { readMedia: async (ref) => (ref === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png' ? PNG_1x1 : null) })
  const zip = await JSZip.loadAsync(buf)
  const xml = await zip.file('ppt/slides/slide1.xml').async('string')
  const media = Object.keys(zip.files).filter((n) => n.startsWith('ppt/media/'))
  assert((xml.match(/<p:pic>/g) ?? []).length === 1, '27a a graphic with a resolvable ref becomes <p:pic>')
  assert(media.length === 1, '27a the image part is written (ppt/media)')
  assert(xml.includes('pipeline diagram'), '27a alt text is carried onto the picture descr')
  assert(xml.includes('<p:extLst>') === false, '27a no stray extension list')

  // and when the capture failed, the writer degrades to a labelled placeholder instead of nothing
  const buf2 = await deckToPptx(model, { readMedia: async () => null })
  const zip2 = await JSZip.loadAsync(buf2)
  const xml2 = await zip2.file('ppt/slides/slide1.xml').async('string')
  assert(xml2.includes('pipeline diagram'), '27b an unresolvable graphic degrades to its alt text, not to nothing')
  assert(!xml2.includes('<p:pic>'), '27b no picture without bytes')
}

console.log('pptxOoxml.selfcheck: all passed')