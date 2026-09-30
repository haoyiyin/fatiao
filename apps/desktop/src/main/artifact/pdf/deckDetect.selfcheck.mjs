#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/artifact/pdf/deckDetect.selfcheck.mjs
//
// The deck/vector decision (generate.ts isRasterPdfDeck) must be ELEMENT-level: only a real
// `section.slide` element means "there are slides to raster". The previous substring test
// (`html.includes('section')` + `\bslide\b` on the raw html) misread a plain html report as a deck —
// prose ("Section list"), a commented-out `<section class="slide">`, a `<style>` rule naming `.slide`
// and `slide-thumb`/`slide-item` prefix classes all matched — which dropped the pdf footer, injected a
// 1920x1080 @page and flattened the content. A real deck and a renderDeck deck must still be true.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const gen = await jiti.import('./generate.ts')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}

// ── the five inputs the bug was reproduced with (dbg: substring heuristic returned true for the first two) ──
const reportSectionList = '<section class="slide-thumb">x</section><p>Section list</p>'
ok(gen.isRasterPdfDeck(reportSectionList, undefined) === false,
  'a report with a slide-thumb section + "Section list" prose is NOT a deck')

const commentedSlide = '<!-- <section class="slide">old</section> --><p>hi</p>'
ok(gen.isRasterPdfDeck(commentedSlide, undefined) === false,
  'a commented-out `<section class="slide">` is NOT a deck')

const slideItemDiv = '<div class="slide-item">a</div>'
ok(gen.isRasterPdfDeck(slideItemDiv, undefined) === false,
  'a `slide-item` prefix class is NOT a deck')

ok(gen.isRasterPdfDeck('<section class="slide">x</section>', undefined) === true,
  'a real `<section class="slide">` IS a deck (wrapper-less decks are supported)')

const renderDeckOut = '<style data-deck-print>@page{size:1280px 720px;margin:0}@media print{.slide{break-after:page}}</style>'
  + '<section class="slide" data-bp-slide="0" style="position:relative;width:1280px;height:720px;box-sizing:border-box;overflow:hidden;background:#fff;color:#111">a</section>'
  + '<section class="slide" data-bp-slide="1" style="position:relative;width:1280px;height:720px;overflow:hidden;background:#fff;color:#111">b</section>'
ok(gen.isRasterPdfDeck(renderDeckOut, undefined) === true,
  'a renderDeck document (section.slide, no .deck wrapper) IS a deck')

// ── no regression on the shapes the caller depends on ──
ok(gen.isRasterPdfDeck('<div class="deck"><section class="slide is-active">a</section></div>', undefined) === true,
  'a .deck container with slides is a deck')
ok(gen.isRasterPdfDeck('<div class="deck"><p>x</p></div>', undefined) === false,
  'a .deck container with no slide is NOT a deck (bare container stays on the vector path)')
ok(gen.isRasterPdfDeck('<html><body><h1>doc</h1><p>no deck here</p></body></html>', undefined) === false,
  'a plain document is NOT a deck')
ok(gen.isRasterPdfDeck('<html><head><style>.slide{color:red} section{display:block}</style></head><body><p>hi</p></body></html>', undefined) === false,
  'a <style> rule naming .slide is NOT a deck')
// format:'deck' is an explicit override and must always raster, whatever the html says
ok(gen.isRasterPdfDeck(reportSectionList, 'deck') === true, "format:'deck' always rasters")
ok(gen.isRasterPdfDeck('', undefined) === false, 'empty html is NOT a deck')

console.log(`\nALL PASS (${n} assertions)`)
