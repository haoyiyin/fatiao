#!/usr/bin/env node
// run: node apps/desktop/src/main/artifact/deckMeasureImages.selfcheck.mjs
//
// E2: measured <img> blocks must survive as DeckModel image blocks whose mediaRef is the same
// FULL data URL that exportFormats' byPrefix map is keyed by. The old 80-char prefix collided
// for images whose headers match (E2 review), so the key is now the whole URL.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const { measurementsToModel, MEASURE_JS } = await jiti.import('./deckMeasure.ts')
const { collectDataUrlImages } = await jiti.import('./exportFormats.ts')
const { deckToPptx } = await jiti.import('./pptxOoxml.ts')

let n = 0
function ok(c, l) { assert.ok(c, l); n++; console.log('PASS', l) }

const DATA_URL = 'data:image/png;base64,' + 'A'.repeat(300)
const pickFonts = (stack) => ({ latin: 'Arial', ea: 'Arial' })

// ── img block → kind image, mediaRef == the full data URL (byPrefix key) ──────
{
  const measured = {
    width: 1280,
    slides: [{
      bg: '#fff', fg: '#111',
      blocks: [
        {
          img: true, slide: 0, x: 10, y: 20, w: 30, h: 40,
          src: DATA_URL, alt: 'diagram',
          text: '', color: '', size: 0, bold: false, italic: false, align: 'left',
        },
        { x: 5, y: 5, w: 50, h: 10, text: 'hello', color: '#000', size: 16, bold: false, italic: false, align: 'left' },
      ],
    }],
  }
  const model = measurementsToModel(measured, pickFonts)
  const b = model.slides[0].blocks[0]
  ok(b.kind === 'image', `img block maps to kind image (got ${b.kind})`)
  ok(b.mediaRef === DATA_URL, 'mediaRef = the full data URL (the byPrefix key)')
  ok(String(b.mediaRef).length > 80 && String(b.mediaRef).startsWith('data:'), 'mediaRef is not truncated')
  ok(b.alt === 'diagram', 'alt carried onto the image block')
  ok(b.x === 10 && b.y === 20 && b.w === 30 && b.h === 40, 'image keeps block geometry')
  ok(b.lines.length === 0, 'image block has no text lines')
  ok(!('mediaRef' in model.slides[0].blocks[1]), 'text block untouched by the img branch')
  ok(model.slides[0].blocks[1].kind === 'text', 'following text block still a text block')
}

// ── no alt → no alt key (writer falls back to its own placeholder) ──────────
{
  const measured = {
    width: 1280,
    slides: [{ bg: '#fff', fg: '#111', blocks: [{ img: true, slide: 0, x: 1, y: 2, w: 3, h: 4, src: DATA_URL, alt: '', text: '' }] }],
  }
  const model = measurementsToModel(measured, pickFonts)
  ok(model.slides[0].blocks[0].kind === 'image', 'img without alt still maps to image')
  ok(!('alt' in model.slides[0].blocks[0]), 'empty alt omitted from the image block')
}

// ── MEASURE_JS source guard: an img branch must exist ──────────────────────
{
  ok(MEASURE_JS.includes("tag === 'img'"), 'MEASURE_JS walks img elements')
  ok(MEASURE_JS.includes('img: true'), 'MEASURE_JS pushes an img block')
  ok(MEASURE_JS.includes("kt === 'img'"), 'a wrapper with an img child is recognised')
  ok(MEASURE_JS.includes('hasImgKid') && MEASURE_JS.includes('ownText'), 'an img-only wrapper is descended into, a wrapper with its own text stays a leaf')
  ok(MEASURE_JS.includes("isrc.indexOf('data:') === 0"), 'non-data: images are skipped')
  ok(MEASURE_JS.includes('src: isrc'), 'img src carries the full data URL')
  ok(!MEASURE_JS.includes('isrc.slice(0, 80)'), 'img src is NOT truncated to an 80-char prefix')
  ok(MEASURE_JS.includes('ir.width >= 8 && ir.height >= 8'), 'tiny images are skipped')
}

// ── the measured mediaRef must resolve through the REAL export contract ────
// exportFormats keys byPrefix on the full dataUrl and sha1-renames the block ref; a drift on
// either side silently drops the picture (REF_RE rejects a non-sha ref), so pin both ends here.
// Two DISTINCT images sharing the first 80 chars must stay two media parts (E2 review).
{
  const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const url = 'data:image/png;base64,' + TINY_PNG
  const html = `<!doctype html><div class="deck"><section class="slide"><div class="card"><img src="${url}" alt="diagram"></div></section></div>`
  const { images } = collectDataUrlImages(html)
  ok(images.length === 1, 'collectDataUrlImages finds the fixture image')
  const byPrefix = new Map(images.map((im) => [im.dataUrl, im.bytes]))
  const measured = {
    width: 1280,
    slides: [{ bg: '#fff', fg: '#111', blocks: [{ img: true, slide: 0, x: 1, y: 2, w: 30, h: 40, src: url, alt: 'diagram', text: '' }] }],
  }
  const model = measurementsToModel(measured, pickFonts)
  const block = model.slides[0].blocks[0]
  ok(byPrefix.has(block.mediaRef), 'measured mediaRef is a real byPrefix key (the full data URL)')
  const bytes = byPrefix.get(block.mediaRef)
  const sha = createHash('sha1').update(bytes).digest('hex')
  block.mediaRef = `${sha}.png`
  byPrefix.set(block.mediaRef, bytes)
  const pptx = await deckToPptx(model, { readMedia: async (ref) => byPrefix.get(ref) ?? null })
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(pptx)
  const media = Object.keys(zip.files).filter((n) => /^ppt\/media\//.test(n))
  ok(media.includes(`ppt/media/${sha}.png`), 'pptx embeds the measured image under the sha1 name')
  const slide1 = await zip.file('ppt/slides/slide1.xml').async('string')
  ok(slide1.includes('<p:pic>'), 'slide1.xml carries a picture for the measured image')
  const embedded = await zip.file(media[0]).async('nodebuffer')
  ok(embedded.equals(bytes), 'embedded bytes equal the data URL bytes')
}

// ── E2 review: two data URLs sharing the first 80 chars stay two media parts ──
// Synthetic payloads sharing an 80-char window, differing only past it: with the old prefix key
// both blocks resolved to the LAST registered bytes and one image vanished from the pptx.
{
  // Full base64 groups so the differing trailing chars survive decode (a 121-char payload would
  // drop the odd char and both images would decode to the SAME bytes).
  const shared = 'data:image/png;base64,' + 'A'.repeat(116)
  const urlA = shared + 'BBBB'
  const urlB = shared + 'CCCC'
  ok(urlA.slice(0, 80) === urlB.slice(0, 80), 'fixture really shares the old 80-char key')
  const measured = {
    width: 1280,
    slides: [{
      bg: '#fff', fg: '#111',
      blocks: [
        { img: true, slide: 0, x: 1, y: 2, w: 30, h: 40, src: urlA, alt: 'a', text: '' },
        { img: true, slide: 0, x: 1, y: 50, w: 30, h: 40, src: urlB, alt: 'b', text: '' },
      ],
    }],
  }
  const model = measurementsToModel(measured, pickFonts)
  const refs = model.slides[0].blocks.map((b) => b.mediaRef)
  ok(refs[0] !== refs[1], 'colliding data URLs keep distinct mediaRefs')
  // Build through the REAL exporter: same html in both blocks, two images.
  const { htmlToPptxBuffer } = await jiti.import('./exportFormats.ts')
  const html = '<!doctype html><div class="deck"><section class="slide"><img src="' + urlA + '" alt="a"><img src="' + urlB + '" alt="b"></section></div>'
  const buf = await htmlToPptxBuffer(html)
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(buf)
  const media = Object.keys(zip.files).filter((k) => /^ppt\/media\//.test(k))
  ok(media.length === 2, `two colliding-prefix images produce two ppt/media parts (got ${media.length})`)
}

console.log(`\nALL PASS (${n} assertions)`)
