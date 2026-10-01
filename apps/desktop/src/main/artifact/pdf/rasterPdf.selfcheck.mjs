#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/pdf/rasterPdf.selfcheck.mjs
//
// Pure-part coverage for the raster PDF path (no Electron): the deck/vector decision, canvas resolution,
// first-deck slide scoping (the 14-vs-7 trap), the page-document assembly, the caps, plus the
// geometry helpers and first-frame retry helpers that back the fixed raster capture.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const raster = await jiti.import('./rasterPdf.ts')
const gen = await jiti.import('./generate.ts')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}
function near(a, b, eps = 1e-6) { return Math.abs(a - b) <= eps }

// ── the deck/vector decision lives in generate.ts (single decision site) and must agree with rasterPdf ──
const deckHtml = '<html><body><div class="deck"><section class="slide is-active" data-page="1">a</section><section class="slide" data-page="2">b</section></div></body></html>'
const docHtml = '<html><body><h1>doc</h1><p>no deck here</p></body></html>'

ok(typeof gen.isRasterPdfDeck === 'function', 'generate.ts exports isRasterPdfDeck (single decision site)')
ok(gen.isRasterPdfDeck(deckHtml, 'deck') === true, 'deck format always raster')
// A document is anything without a deck container: markdown/sheet/doc artifacts must keep the vector path.
ok(gen.isRasterPdfDeck(docHtml, 'doc') === false, 'doc does not raster')
ok(gen.isRasterPdfDeck(deckHtml, undefined) === true, 'deck html without format -> raster via html heuristic')
ok(gen.isRasterPdfDeck(docHtml, undefined) === false, 'plain html no deck -> no raster')
ok(gen.isRasterPdfDeck(docHtml, 'sheet') === false, 'sheet does not raster')
ok(gen.isRasterPdfDeck('<section class="slide">x</section>', undefined) === true, 'slide without deck wrapper -> raster (wrapper-less decks are supported)')
ok(gen.isRasterPdfDeck('<div class="deck"><p>x</p></div>', undefined) === false, 'deck without slide -> no raster')

// ── canvas ──
const canvas = raster.resolveCanvas(deckHtml)
ok(canvas && canvas.w > 0 && canvas.h > 0, `resolveCanvas returns positive dims (${JSON.stringify(canvas)})`)
ok(canvas.w === 1920 && canvas.h === 1080, 'resolveCanvas defaults to the html-ppt 1920x1080 canvas')
ok(raster.resolveCanvas('<div class="deck" data-w="1280" data-h="720"><section class="slide">x</section></div>').w === 1280, 'resolveCanvas honours data-w/data-h')
ok(raster.resolveCanvas('<div class="deck" style="--deck-h:1440px;--deck-w:1080px"><section class="slide">x</section></div>').w === 1080, 'resolveCanvas reads --deck-w/--deck-h regardless of order')

// ── first-deck slide scoping: the real artifact had 3 decks / 14 slides for a 7-slide deck ──
const slide = (p, extra = '') => `<section class="slide${extra}" data-page="${p}">s${p}</section>`
const oneDeck7 = `<div class="deck">${Array.from({ length: 7 }, (_, i) => slide(i + 1)).join('')}</div>`
const tripleDeck = `<div class="deck">${Array.from({ length: 7 }, (_, i) => slide(i + 1)).join('')}</div><div class="deck">${Array.from({ length: 4 }, (_, i) => slide(i + 1)).join('')}</div><div class="deck">${Array.from({ length: 3 }, (_, i) => slide(i + 1)).join('')}</div>`
ok(raster.firstDeckSlideCount(oneDeck7) === 7, 'firstDeckSlideCount counts a simple deck')
ok(raster.firstDeckSlideCount(tripleDeck) === 7, `firstDeckSlideCount scopes to the FIRST deck (14 total -> 7, got ${raster.firstDeckSlideCount(tripleDeck)})`)
ok(raster.firstDeckSlideCount('<div class="deck"><section class="slide">only</section></div>') === 1, 'single slide count 1')
ok(raster.firstDeckSlideCount('<section class="slide">stray</section><div class="deck"><section class="slide">b</section></div>') === 1, 'a stray wrapper-less slide before a .deck container does not inflate the count')
ok(raster.firstDeckSlideCount(docHtml) === null, 'no deck -> null')
// A real artifact's own CSS documentation contains a literal `<div class="deck" data-w="..">` example
// inside a comment. Matching that first made the counter return 0 on a 7-slide deck.
{
  const contaminated = `<!DOCTYPE html><html><head><style>/* Escape hatches:\n  <div class="deck" data-w=".." data-h="..">  -> custom canvas (e.g. 1080x1440 for 3:4)\n*/\n.deck{width:1920px}</style></head><body>${oneDeck7}</body></html>`
  ok(raster.firstDeckSlideCount(contaminated) === 7, `markup examples inside <style> are ignored (got ${raster.firstDeckSlideCount(contaminated)})`)
  ok(raster.resolveCanvas(contaminated).w === 1920, 'resolveCanvas ignores data-w=".." inside a CSS comment')
  const scriptContaminated = `<html><body><script>var t = '<div class="deck"><section class="slide">x</section></div>'</script>${oneDeck7}</body></html>`
  ok(raster.firstDeckSlideCount(scriptContaminated) === 7, 'markup strings inside <script> are ignored')
}
// a non-slide sibling must not be counted, and nested divs must not inflate the count
const mixed = '<div class="deck"><div class="wrapper"><section class="slide">nested</section></div><section class="slide">direct</section></div>'
ok(raster.firstDeckSlideCount(mixed) === 1, `direct children count 2 ignoring non-slide sibling (got ${raster.firstDeckSlideCount(mixed)}) — nested slide inside a wrapper is not a direct child`)

// ── wrapper-less decks: renderDeck output / imported pptx-converted html have `section.slide` but no `.deck` ──
{
  const wrapperLess = '<!DOCTYPE html><html><head><style>@page{size:960px 720px;margin:0}</style></head><body><style data-deck-print></style><section class="slide" style="position:relative;width:960px;height:720px">a</section><section class="slide" style="position:relative;width:960px;height:720px">b</section><section class="slide" style="position:relative;width:960px;height:720px">c</section></body></html>'
  ok(raster.firstDeckSlideCount(wrapperLess) === 3, `wrapper-less deck counts top-level section.slide (got ${raster.firstDeckSlideCount(wrapperLess)})`)
  const c1 = raster.resolveCanvas(wrapperLess)
  ok(c1.w === 960 && c1.h === 720, `wrapper-less resolveCanvas reads the first section.slide inline size (got ${JSON.stringify(c1)})`)
  const pageOnly = '<!DOCTYPE html><html><head><style>@page{size:960px 720px;margin:0}</style></head><body><section class="slide">x</section></body></html>'
  const c2 = raster.resolveCanvas(pageOnly)
  ok(c2.w === 960 && c2.h === 720, `wrapper-less resolveCanvas falls back to the @page size (got ${JSON.stringify(c2)})`)
  const c3 = raster.resolveCanvas('<html><body><section class="slide">x</section></body></html>')
  ok(c3.w === 1920 && c3.h === 1080, `wrapper-less resolveCanvas without any size -> 1920x1080 default (got ${JSON.stringify(c3)})`)
  const nestedSlides = '<html><body><section class="slide">outer<section class="slide">inner</section></section><section class="slide">sibling</section></body></html>'
  ok(raster.firstDeckSlideCount(nestedSlides) === 2, `nested section.slide is counted once (got ${raster.firstDeckSlideCount(nestedSlides)})`)
  ok(raster.firstDeckSlideCount('<html><body><div class="wrapper"><p>x</p></div></body></html>') === null, 'no deck and no slide -> null')
  const contaminatedWrapperLess = `${wrapperLess.replace('</body>', '')}<script>var s = '<div class="deck"><section class="slide">x</section></div>'</script></body></html>`
  ok(raster.firstDeckSlideCount(contaminatedWrapperLess) === 3, 'wrapper-less count ignores markup-looking strings inside <script>')
}

// ── collector parity: the in-page element set the capture reveals must equal what the string counter
// counts, or `total !== expected` silently falls back to vector printing (a wrapper-less
// `<div class="slides"><section class="slide">…` deck counted 2, the old capture found 0) ──
{
  ok(typeof raster.DECK_SLIDE_COLLECTOR_JS === 'string' && raster.DECK_SLIDE_COLLECTOR_JS.includes('querySelector'), 'rasterPdf exports the shared slide collector JS')
  let parseHTML = null
  try { ({ parseHTML } = await import('linkedom')) } catch { parseHTML = null }
  ok(typeof parseHTML === 'function', 'linkedom available to run the collector against a real DOM')
  if (parseHTML) {
    const collect = new Function('document', 'return ' + raster.DECK_SLIDE_COLLECTOR_JS)
    const domCount = (html) => { const { document } = parseHTML(html); return collect(document).length }
    const wrapperLess2 = '<html><body><section class="slide">a</section><section class="slide">b</section><section class="slide">c</section></body></html>'
    const cases = [
      [oneDeck7, 7, 'one .deck with 7 slides'],
      [tripleDeck, 7, 'three .deck containers -> first only'],
      ['<div class="slides"><section class="slide">a</section><section class="slide">b</section></div>', 2, 'wrapper-less <div class="slides"> deck (the silent-fallback regression)'],
      [wrapperLess2, 3, 'wrapper-less top-level sections'],
      ['<html><body><section class="slide">outer<section class="slide">inner</section></section><section class="slide">sibling</section></body></html>', 2, 'nested section.slide counted once'],
      [mixed, 1, 'non-slide sibling inside .deck ignored'],
      ['<section class="slide">stray</section><div class="deck"><section class="slide">b</section></div>', 1, 'stray wrapper-less slide before .deck'],
      ['<div class="deck"><div class="wrapper"><section class="slide">nested</section></div><section class="slide">direct</section></div>', 1, 'nested slide under a wrapper is not a .deck direct child'],
    ]
    for (const [html, exp, label] of cases) {
      const c1 = domCount(html)
      const c2 = raster.firstDeckSlideCount(html)
      ok(c1 === exp && c2 === exp, `collector parity (${label}): dom=${c1} counter=${c2} want=${exp}`)
    }
  }
}

// ── caps ──
ok(raster.RASTER_MAX_SLIDES === 200, 'cap slides 200')
ok(raster.RASTER_MAX_TOTAL_PNG_BYTES === 220 * 1024 * 1024, 'cap bytes 220MB')

// ── assembly ──
const png = Buffer.from('89504e470d0a1a0a', 'hex') // PNG magic; content is irrelevant for assembly
const html3 = raster.assembleRasterHtml([png, png, png], { w: 1920, h: 1080 })
ok((html3.match(/class="page"/g) || []).length === 3, 'assemble 3 pngs -> 3 page divs')
ok((html3.match(/data:image\/png;base64,/g) || []).length === 3, 'assemble 3 pngs -> 3 base64 imgs')
ok(html3.includes('@page{size:1920px 1080px;margin:0}'), 'assemble has @page 1920x1080')
ok(html3.includes('break-after:page'), 'assemble has break-after:page')
ok(html3.includes('.page:last-child{break-after:auto}'), 'assemble has last-child break fix')
ok(html3.includes('img{display:block;width:100%;height:auto}'), 'assemble has img rule')
const htmlCustom = raster.assembleRasterHtml([png], { w: 1280, h: 720 })
ok(htmlCustom.includes('@page{size:1280px 720px;margin:0}'), 'assemble custom canvas size')
ok((htmlCustom.match(/class="page"/g) || []).length === 1, 'assemble single png -> single page')
const htmlEmpty = raster.assembleRasterHtml([], { w: 1920, h: 1080 })
ok(typeof htmlEmpty === 'string' && htmlEmpty.includes('<html'), 'assemble empty -> still html')
ok(!htmlEmpty.includes('class="page"'), 'assemble empty -> no page div')

// ── source guards: rasterPdf must not be reachable without Electron, and must keep its isolation flags ──
{
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('./rasterPdf.ts', import.meta.url), 'utf8')
  ok(/sandbox:\s*true/.test(src) && /contextIsolation:\s*true/.test(src) && /nodeIntegration:\s*false/.test(src), 'capture window is sandboxed (sandbox + contextIsolation + no nodeIntegration)')
  ok(/javascript:\s*true/.test(src), 'capture window keeps javascript on (capturePage needs a live renderer)')
  // P0-B7 之后临时页不再直接落在共享 tmpdir（改成每次渲染一个私有目录，由 withPrivateTempDir 的 finally 删），
  // 所以这里断言的是**意图**：窗口在 finally 里销毁 + 临时页只写在私有目录里 + 不再碰共享 tmpdir。
  ok(/finally \{[\s\S]{0,160}win\?\.destroy\(\)/.test(src), 'capture window is destroyed in finally')
  ok(
    /withPrivateTempDir\('fatiao-raster-'/.test(src) && /join\(dir, 'capture\.html'\)/.test(src) && /writeFileSync\(tmp, injected/.test(src),
    'the capture page is written into the per-render private dir (removed in a finally) instead of a bare tmp file',
  )
  ok(!/tmpdir\(\)/.test(src) && !/randomBytes/.test(src), 'rasterPdf no longer touches the shared tmpdir or a random tmp name')
  ok(/partition:\s*'fatiao-raster:memory'/.test(src), 'capture window uses its own memory partition')
  ok(!/displayHeaderFooter:\s*true/.test(src), 'raster assembly never asks for a header/footer over a full-bleed slide')
  ok(/setContentSize/.test(src), 'capture path grows the window after loadFile (setContentSize after load)')
  ok((src.match(/querySelector\("\.deck"\)\s*\|\|\s*document\.body/g) || []).length === 1, 'only the fit-scale step still falls back to document.body when there is no .deck container')
  ok((src.match(/DECK_SLIDE_COLLECTOR_JS/g) || []).length === 3, 'slide count and raster reveal both use the shared collector (same element set as firstDeckSlideCount)')
  ok(/height:\$\{canvas\.h\}px!important/.test(src) && /width:\$\{canvas\.w\}px!important/.test(src), 'freeze css pins html/body to the canvas size (fit-scale transform on a wrapper-less body must not collapse the slides)')
  ok(/nativeImage/.test(src) && /resize/.test(src), 'capture upscales a clamped PNG back to canvas with nativeImage.resize (no new dep)')
}

// ── fit-scale helper ──
{
  ok(typeof raster.computeFitScale === 'function', 'computeFitScale exported')
  const fit = raster.computeFitScale({ w: 1920, h: 1080 }, { w: 1424, h: 813 })
  const expectedScale = Math.min(1424 / 1920, 813 / 1080)
  ok(near(fit.scale, expectedScale, 1e-9), `fit scale for clamped area is ${expectedScale} (got ${fit.scale})`)
  ok(fit.fitted.w === Math.floor(1920 * expectedScale) && fit.fitted.h === Math.floor(1080 * expectedScale),
    `fitted size is ${Math.floor(1920 * expectedScale)}x${Math.floor(1080 * expectedScale)} (got ${fit.fitted.w}x${fit.fitted.h})`)
  const big = raster.computeFitScale({ w: 1920, h: 1080 }, { w: 2000, h: 1200 })
  ok(big.scale === 1 && big.fitted.w === 1920 && big.fitted.h === 1080, 'fit scale is identity when area is big enough')
  const exact = raster.computeFitScale({ w: 1920, h: 1080 }, { w: 1920, h: 1080 })
  ok(exact.scale === 1 && exact.fitted.w === 1920 && exact.fitted.h === 1080, 'fit scale is identity when area exactly matches')
  const half = raster.computeFitScale({ w: 1920, h: 1080 }, { w: 960, h: 540 })
  ok(near(half.scale, 0.5, 1e-9) && half.fitted.w === 960 && half.fitted.h === 540, 'fit scale 0.5 for half-size area')
}

// ── resize decision ──
{
  ok(typeof raster.needsUpscale === 'function', 'needsUpscale exported')
  ok(typeof raster.resolveUpscaledSize === 'function', 'resolveUpscaledSize exported')
  ok(raster.needsUpscale({ w: 1424, h: 813 }, { w: 1920, h: 1080 }) === true, 'smaller capture needs upscale')
  ok(raster.needsUpscale({ w: 1920, h: 1080 }, { w: 1920, h: 1080 }) === false, 'exact capture needs no upscale')
  const up = raster.resolveUpscaledSize({ w: 1424, h: 813 }, { w: 1920, h: 1080 })
  ok(up.w === 1920 && up.h === 1080, `upscaled size is exactly canvas 1920x1080 (got ${up.w}x${up.h})`)
  const same = raster.resolveUpscaledSize({ w: 1920, h: 1080 }, { w: 1920, h: 1080 })
  ok(same.w === 1920 && same.h === 1080, 'upscaled size is unchanged when already exact')
}

// ── first-frame retry helper ──
{
  ok(typeof raster.pickFirstPaintedFrame === 'function', 'pickFirstPaintedFrame exported')
  ok(typeof raster.isUniformVariance === 'function', 'isUniformVariance exported')
  ok(raster.isUniformVariance(0) === true, 'variance 0 is uniform')
  ok(raster.isUniformVariance(0.5) === true, 'variance 0.5 is uniform')
  ok(raster.isUniformVariance(5) === false, 'variance 5 is not uniform')
  // sequence starts uniform then paints
  {
    const r = raster.pickFirstPaintedFrame([0, 0, 12, 30])
    ok(r.index === 2 && r.attempts === 3 && r.variance === 12, `retry stops on first non-uniform (index ${r.index}, attempts ${r.attempts})`)
  }
  // already painted on first attempt
  {
    const r = raster.pickFirstPaintedFrame([20, 25, 30])
    ok(r.index === 0 && r.attempts === 1, 'retry stops immediately when first frame is painted')
  }
  // never paints within maxAttempts -> bounded fallback to last attempt
  {
    const r = raster.pickFirstPaintedFrame([0, 0, 0, 0, 0, 0, 0], 1, 6)
    ok(r.attempts === 6 && r.index === 5, `retry is bounded at maxAttempts (attempts ${r.attempts}, index ${r.index})`)
  }
  // maxAttempts caps the walk even if variances array is longer
  {
    const r = raster.pickFirstPaintedFrame([0, 0, 0, 0, 0, 0, 99], 1, 6)
    ok(r.attempts === 6 && r.variance === 0, 'variances beyond maxAttempts are ignored')
  }
  // empty sequence
  {
    const r = raster.pickFirstPaintedFrame([])
    ok(r.attempts === 0, 'empty variance sequence returns 0 attempts')
  }
}

// ── stale-frame helpers ──
{
  ok(typeof raster.sameFrame === 'function', 'sameFrame exported')
  ok(typeof raster.shouldRetryCapture === 'function', 'shouldRetryCapture exported')
  ok(typeof raster.pickStaleAwareIndex === 'function', 'pickStaleAwareIndex exported')
  const A = Buffer.from([1, 2, 3])
  const B = Buffer.from([1, 2, 3])
  const C = Buffer.from([4, 5, 6])
  const D = Buffer.from([1, 2, 3, 4])
  ok(raster.sameFrame(A, B) === true, 'sameFrame identical buffers')
  ok(raster.sameFrame(A, C) === false, 'sameFrame different bytes')
  ok(raster.sameFrame(A, D) === false, 'sameFrame different length')
  ok(raster.sameFrame(A, A) === true, 'sameFrame identity')
  // acceptance logic
  ok(raster.shouldRetryCapture(false, false) === false, 'shouldRetryCapture differs -> accept')
  ok(raster.shouldRetryCapture(false, true) === true, 'shouldRetryCapture sameAsPrev -> retry')
  ok(raster.shouldRetryCapture(true, false) === true, 'shouldRetryCapture uniform -> retry')
  ok(raster.shouldRetryCapture(true, true) === true, 'shouldRetryCapture uniform+stale -> retry')
  // pickStaleAwareIndex: identical first then painted
  {
    const r = raster.pickStaleAwareIndex([{ isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: false }])
    ok(r.index === 2 && r.attempts === 3, `pickStaleAwareIndex rejects stale then accepts (index ${r.index})`)
  }
  // differs immediately
  {
    const r = raster.pickStaleAwareIndex([{ isUniform: false, sameAsPrev: false }])
    ok(r.index === 0 && r.attempts === 1, 'pickStaleAwareIndex accepts differing first frame')
  }
  // blank must still be retried even when previous blank was also uniform (same bytes but uniform gate dominates)
  {
    const r = raster.pickStaleAwareIndex([{ isUniform: true, sameAsPrev: true }, { isUniform: false, sameAsPrev: false }])
    ok(r.index === 1 && r.attempts === 2, 'pickStaleAwareIndex blank retried even when stale (uniform gate)')
  }
  // uniform alone without stale
  {
    const r = raster.pickStaleAwareIndex([{ isUniform: true, sameAsPrev: false }, { isUniform: false, sameAsPrev: false }])
    ok(r.index === 1 && r.attempts === 2, 'pickStaleAwareIndex uniform retried')
  }
  // every attempt looks stale -> bounded accept of last (genuinely identical consecutive slides)
  {
    const r = raster.pickStaleAwareIndex(Array.from({ length: 7 }, () => ({ isUniform: false, sameAsPrev: true })), 6)
    ok(r.index === 5 && r.attempts === 6, `pickStaleAwareIndex exhausting bound accepts last (index ${r.index})`)
  }
  // cap even when attempts array longer
  {
    const r = raster.pickStaleAwareIndex([{ isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: true }, { isUniform: false, sameAsPrev: false }], 6)
    ok(r.index === 5 && r.attempts === 6, 'pickStaleAwareIndex caps at maxAttempts even if differs beyond')
  }
  // empty
  {
    const r = raster.pickStaleAwareIndex([])
    ok(r.attempts === 0, 'pickStaleAwareIndex empty returns 0')
  }
  // all uniform stale -> still bounded accept
  {
    const r = raster.pickStaleAwareIndex(Array.from({ length: 3 }, () => ({ isUniform: true, sameAsPrev: true })))
    ok(r.index === 2 && r.attempts === 3, 'pickStaleAwareIndex all uniform stale exhausts')
  }
}

console.log(`\nALL PASS (${n} assertions)`)
