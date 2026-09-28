#!/usr/bin/env node
// run: node apps/desktop/src/main/artifact/deckMeasureImages.selfcheck.mjs
//
// E2: measured <img> blocks must survive as DeckModel image blocks whose mediaRef is the same
// truncated data URL that exportFormats' byPrefix map is keyed by (dataUrl.slice(0, 80)).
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

// ── img block → kind image, mediaRef == first 80 chars (byPrefix key) ────────
{
  const measured = {
    width: 1280,
    slides: [{
      bg: '#fff', fg: '#111',
      blocks: [
        {
          img: true, slide: 0, x: 10, y: 20, w: 30, h: 40,
          src: DATA_URL.slice(0, 80), alt: 'diagram',
          text: '', color: '', size: 0, bold: false, italic: false, align: 'left',
        },
        { x: 5, y: 5, w: 50, h: 10, text: 'hello', color: '#000', size: 16, bold: false, italic: false, align: 'left' },
      ],
    }],
  }
  const model = measurementsToModel(measured, pickFonts)
  const b = model.slides[0].blocks[0]
  ok(b.kind === 'image', `img block maps to kind image (got ${b.kind})`)
  ok(b.mediaRef === DATA_URL.slice(0, 80), 'mediaRef = src.slice(0,80) (the byPrefix key)')
  ok(b.mediaRef.length === 80, 'mediaRef is exactly the truncated length byPrefix keys on')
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
    slides: [{ bg: '#fff', fg: '#111', blocks: [{ img: true, slide: 0, x: 1, y: 2, w: 3, h: 4, src: DATA_URL.slice(0, 80), alt: '', text: '' }] }],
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
  ok(MEASURE_JS.includes('isrc.slice(0, 80)'), 'img src is truncated to the byPrefix key length')
  ok(MEASURE_JS.includes('ir.width >= 8 && ir.height >= 8'), 'tiny images are skipped')
}

// ── the measured mediaRef must resolve through the REAL export contract ────
// exportFormats keys byPrefix on dataUrl.slice(0,80) and sha1-renames the block ref; a drift on
// either side silently drops the picture (REF_RE rejects a non-sha ref), so pin both ends here.
{
  const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const url = 'data:image/png;base64,' + TINY_PNG
  const html = `<!doctype html><div class="deck"><section class="slide"><div class="card"><img src="${url}" alt="diagram"></div></section></div>`
  const { images } = collectDataUrlImages(html)
  ok(images.length === 1, 'collectDataUrlImages finds the fixture image')
  const byPrefix = new Map(images.map((im) => [im.dataUrl.slice(0, 80), im.bytes]))
  const measured = {
    width: 1280,
    slides: [{ bg: '#fff', fg: '#111', blocks: [{ img: true, slide: 0, x: 1, y: 2, w: 30, h: 40, src: url.slice(0, 80), alt: 'diagram', text: '' }] }],
  }
  const model = measurementsToModel(measured, pickFonts)
  const block = model.slides[0].blocks[0]
  ok(byPrefix.has(block.mediaRef), 'measured mediaRef is a real byPrefix key (dataUrl.slice(0,80))')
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

console.log(`\nALL PASS (${n} assertions)`)
