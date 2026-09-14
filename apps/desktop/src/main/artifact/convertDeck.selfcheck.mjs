/**
 * Run: node --import tsx apps/desktop/src/main/artifact/convertDeck.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { convertPptxToHtml } = await jiti.import('./convertDeck.ts')
const { deckToPptx } = await jiti.import('./pptxOoxml.ts')
const { default: JSZip } = await import('jszip')

function assert(cond, label) { if (!cond) { console.error('FAIL:', label); process.exit(1) } console.log('PASS:', label) }

async function tmpPptx(deck) {
  const buf = await deckToPptx(deck)
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-deck-'))
  const p = join(dir, 't.pptx')
  writeFileSync(p, buf)
  return p
}

// 1. content: headings + table-like text present, theme bg present
{
  const deck = { version:2, width:1280, height:720, slides:[
    { bg:'FF0000', fg:'#111', blocks:[
      {x:10,y:10,w:80,h:10, lines:['Title'], paras:[{runs:[{text:'Title', bold:true}]}]},
      {x:10,y:30,w:80,h:20, lines:['Hello'], paras:[{runs:[{text:'Hello'}]}]},
    ]},
    { bg:'00FF00', fg:'#111', blocks:[{x:10,y:10,w:80,h:20, lines:['Second'], kind:'text', paras:[{runs:[{text:'Second'}]}]}] },
  ]}
  const p = await tmpPptx(deck)
  const r = await convertPptxToHtml(p)
  assert(r.ok, '1 ok')
  assert(r.content.includes('Title'), '1 title present')
  assert(r.content.includes('Hello'), '1 hello present')
  assert(r.content.includes('Second'), '1 second slide present')
  assert(r.content.includes('#FF0000') || r.content.includes('FF0000'), '1 theme red bg present')
  assert(r.imagesInlined===0, '1 no images inlined')
}

// 2. structure: per-slide section with data-page, no script, inline style
{
  const deck = { version:2, width:1280, height:720, slides:[
    { bg:'FFFFFF', fg:'#111', blocks:[{x:5,y:5,w:90,h:10, lines:['A']}] },
    { bg:'FFFFFF', fg:'#111', blocks:[{x:5,y:5,w:90,h:10, lines:['B']}] },
    { bg:'FFFFFF', fg:'#111', blocks:[{x:5,y:5,w:90,h:10, lines:['C']}] },
  ]}
  const p = await tmpPptx(deck)
  const r = await convertPptxToHtml(p)
  const count = (r.content.match(/data-page="/g)||[]).length
  assert(count===3, `2 data-page count 3 got ${count}`)
  assert(r.content.includes('data-page="1"') && r.content.includes('data-page="2"') && r.content.includes('data-page="3"'), '2 data-page 1..3')
  assert(!/<script/i.test(r.content), '2 no script')
  assert(/style=\"/i.test(r.content), '2 inline style present')
}

// 3. malformed -> ok false not throw
{
  const r = await convertPptxToHtml('C:/no/such/file.pptx')
  assert(r.ok===false, '3 missing file ok false')
  assert(r.reason, '3 reason')
  const r2 = await convertPptxToHtml('C:/Users/example/fatiao/apps/desktop/src/main/artifact/parseDoc.ts')
  assert(r2.ok===false, '3 non-zip not throw')
}

// 4. native Office names images ppt/media/imageN.ext — convert must hash-match, not look up by sha1 filename
{
  const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
  const { refForBytes } = await jiti.import('./pptxMedia.ts')
  const realRef = refForBytes(tinyPng, 'a.png')
  assert(typeof realRef === 'string' && realRef.endsWith('.png'), '4 refForBytes')
  const deck = { version:2, width:1280, height:720, slides:[{ bg:'FFFFFF', fg:'#111', blocks:[{x:10,y:10,w:40,h:40, lines:[], kind:'image', mediaRef: realRef, alt:'tiny'}] }] }
  const buf0 = await deckToPptx(deck, { readMedia: async (ref) => ref === realRef ? tinyPng : null })
  const zip = await JSZip.loadAsync(buf0)
  const hashed = zip.file(`ppt/media/${realRef}`)
  assert(hashed, '4 writer stored hashed media name')
  const bytes = await hashed.async('nodebuffer')
  zip.file('ppt/media/image1.png', bytes)
  zip.remove(`ppt/media/${realRef}`)
  const relsPath = 'ppt/slides/_rels/slide1.xml.rels'
  const rels = await zip.file(relsPath).async('string')
  zip.file(relsPath, rels.replaceAll(`ppt/media/${realRef}`, 'ppt/media/image1.png').replaceAll(`media/${realRef}`, 'media/image1.png'))
  const renamed = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-deck-office-'))
  const p = join(dir, 'office-style.pptx')
  writeFileSync(p, renamed)
  const r = await convertPptxToHtml(p)
  assert(r.ok, '4 office-style name convert ok')
  assert(r.imagesInlined === 1, `4 inlined 1 got ${r.imagesInlined} skipped=${r.imagesSkipped} warn=${r.warnings.join(';')}`)
  assert(r.content.includes('data:image/png;base64,'), '4 data url present')
}

// 5. mutation: flip slide color -> html should change (writer break vs parse fidelity)
{
  const deckA = { version:2, width:1280, height:720, slides:[{ bg:'112233', fg:'#111', blocks:[{x:10,y:10,w:80,h:20, lines:['X']}] }] }
  const pA = await tmpPptx(deckA)
  const rA = await convertPptxToHtml(pA)
  const deckB = { version:2, width:1280, height:720, slides:[{ bg:'AABBCC', fg:'#111', blocks:[{x:10,y:10,w:80,h:20, lines:['X']}] }] }
  const pB = await tmpPptx(deckB)
  const rB = await convertPptxToHtml(pB)
  assert(rA.content.includes('112233') || rA.content.includes('#112233'), '5 A bg present')
  assert(rB.content.includes('AABBCC') || rB.content.includes('#AABBCC'), '5 B bg present')
  assert(rA.content!==rB.content, '5 mutated deck html differs')
}

console.log('convertDeck.selfcheck PASS')
