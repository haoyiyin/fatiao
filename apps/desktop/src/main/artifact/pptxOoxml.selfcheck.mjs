/**
 * Run: cd /c/Users/example/fatiao-preview-fix/apps/desktop && node src/main/artifact/pptxOoxml.selfcheck.mjs
 */
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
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
    'ppt/slides/slide1.xml',
    'ppt/slides/_rels/slide1.xml.rels',
  ]
  for (const e of need) assert(zip.file(e) != null, '1 has ' + e)
  const pres = await zip.file('ppt/presentation.xml').async('string')
  assert(pres.includes('sldIdLst'), '1 presentation has sldIdLst')
  const presRels = await zip.file('ppt/_rels/presentation.xml.rels').async('string')
  assert(presRels.includes('slides/slide1.xml'), '1 pres rels has slide1')
  assert(presRels.includes('slideMaster'), '1 pres rels has slideMaster')
}

// 2. Roundtrip: 2 slides x 2 blocks, chinese + special chars
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [
      { bg: '112233', fg: '#fff', blocks: [{ x: 5, y: 5, w: 90, h: 40, lines: ['hello 世界', 'a <b> & c'] }, { x: 10, y: 50, w: 80, h: 20, lines: ['second block \"quote\"'] }] },
      { bg: 'AABBCC', fg: '#111', blocks: [{ x: 8, y: 8, w: 84, h: 30, lines: ['slide2-1 中文'] }, { x: 8, y: 50, w: 84, h: 30, lines: ['slide2-2 <>&\"'] }] },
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
  const raw = 'a <b> & \"c\" \' d'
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

console.log('pptxOoxml.selfcheck: all passed')
