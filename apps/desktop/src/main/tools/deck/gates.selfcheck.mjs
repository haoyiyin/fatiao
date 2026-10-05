#!/usr/bin/env node
// run: node --import tsx apps/desktop/src/main/tools/deck/gates.selfcheck.mjs
//
// Pure-part coverage for the deck gates (no Electron): every ported rule gets a positive and a
// negative fixture so the thresholds cannot silently drift. `evaluateStatic` runs on inline HTML;
// `evaluateComputed` runs on hand-built raw measurements. `runGates` must degrade (not throw) when
// the offscreen engine is unavailable — which is the case under plain node.
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const { createJiti } = require('jiti')
const jiti = createJiti(here)
const gates = await jiti.import('./gates.ts')

let n = 0
function ok(cond, label) {
  assert.ok(cond, label)
  n++
  console.log('PASS', label)
}
const has = (findings, rule, slide) => findings.some((f) => f.rule === rule && (slide === undefined || f.slide === slide))
const not = (findings, rule) => !has(findings, rule)

// ── fixtures ──
const slide = (n, family, inner, extra = '') =>
  `<section class="slide${extra}" data-page="${n}" data-family="${family}">${inner}</section>`
const deck = (slides) =>
  `<!doctype html><html><head><meta charset="utf-8"></head><body><div class="deck">${slides}</div></body></html>`
const distinct = [
  slide(1, 'cover-split', '<h1>把一件事讲清楚</h1><p>副标题在这里</p>'),
  slide(2, 'hero-number', '<div>42</div><p>关键数字</p><span>补充说明</span>'),
  slide(3, 'steps-vertical', '<ul><li>第一步</li><li>第二步</li><li>第三步</li></ul>'),
  slide(4, 'dual-compare', '<h2>新的做法</h2><p>对比说明</p>'),
]

// ── H5: deck canvas shape ──
{
  const good = gates.evaluateStatic(deck(distinct))
  ok(not(good, 'H5'), 'H5 positive: a proper deck canvas yields no H5')
  const noDeck = gates.evaluateStatic(`<html><body>${distinct.join('')}</body></html>`)
  ok(has(noDeck, 'H5'), 'H5 negative: no <div class="deck"> -> H5')
  const nested = gates.evaluateStatic(deck(`<div><section class="slide" data-page="1"><p>x</p></section></div>`))
  ok(has(nested, 'H5'), 'H5 negative: a slide nested in a wrapper is not a direct child -> H5')
  const noPage = gates.evaluateStatic(deck(`<section class="slide"><p>x</p></section>`))
  ok(has(noPage, 'H5'), 'H5 negative: a slide without data-page -> H5')
}

// ── H2: self-contained resources + inlined images + no animation ──
{
  const link = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><link rel="stylesheet" href="x.css"><p>x</p></section>`))
  ok(has(link, 'H2'), 'H2 negative: external <link rel=stylesheet> -> H2')
  const script = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><script src="x.js"></script><p>x</p></section>`))
  ok(has(script, 'H2'), 'H2 negative: external <script src> -> H2')
  const canvas = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><canvas></canvas><p>x</p></section>`))
  ok(has(canvas, 'H2'), 'H2 negative: <canvas> -> H2')
  const remote = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><img src="https://example.com/a.png"><p>x</p></section>`))
  ok(has(remote, 'H2'), 'H2 negative: remote image -> H2')
  const inlined = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><img src="data:image/png;base64,AAAA"><p>x</p></section>`))
  ok(not(inlined, 'H2'), 'H2 positive: data: image is accepted')
  const cssUrl = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><div style="background:url(a.png)"></div><p>x</p></section>`))
  ok(has(cssUrl, 'H2'), 'H2 negative: CSS url() image reference -> H2')
  const anim = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><span class="anim-fade">x</span></section>`))
  ok(has(anim, 'H2'), 'H2 negative: anim-* class -> H2')
  const inlineAnim = gates.evaluateStatic(deck(`<section class="slide" data-page="1"><span style="animation: fade 1s">x</span></section>`))
  ok(has(inlineAnim, 'H2'), 'H2 negative: inline animation -> H2')
}

// ── Q3: diversity / density ──
{
  const dupFam = gates.evaluateStatic(
    deck([
      slide(1, 'cover-split', '<h1>a</h1>'),
      slide(2, 'hero-number', '<div>1</div>'),
      slide(3, 'hero-number', '<div>2</div><p>different length body copy here</p>'),
    ]),
  )
  ok(has(dupFam, 'Q3'), 'Q3 negative: repeated family -> Q3')
  const adjacent = gates.evaluateStatic(
    deck([
      slide(1, 'cover-split', '<h1>a</h1>'),
      slide(2, 'steps-vertical', '<ul><li>x</li></ul>'),
      slide(3, 'steps-vertical', '<ul><li>y</li><li>z</li></ul>'),
    ]),
  )
  ok(has(adjacent, 'Q3'), 'Q3 negative: adjacent twin family -> Q3')
  const grids = gates.evaluateStatic(
    deck([
      slide(1, 'a', '<div class="grid g3"><div class="card">1</div><div class="card">2</div></div>'),
      slide(2, 'b', '<p>plain page one</p>'),
      slide(3, 'c', '<div class="grid g3"><div class="card">3</div><div class="card">4</div></div>'),
    ]),
  )
  ok(has(grids, 'Q3'), 'Q3 negative: equal-card grid twice -> Q3')
  const kickers = gates.evaluateStatic(
    deck([
      slide(1, 'a', '<p class="kicker">A</p><p>one</p>'),
      slide(2, 'b', '<p class="kicker">B</p><p>two two</p>'),
      slide(3, 'c', '<p class="kicker">C</p><p>three three three</p>'),
    ]),
  )
  ok(has(kickers, 'Q3'), 'Q3 negative: >2 kickers -> Q3')
  const clean = gates.evaluateStatic(deck(distinct))
  ok(not(clean, 'Q3'), 'Q3 positive: distinct families/kickers -> no Q3')
}

// ── Q3 catalog conformance (only when a block catalog is supplied) ──
{
  const catalog = { 'cover-split': 'cover', 'hero-number': 'body', 'steps-vertical': 'body', 'dual-compare': 'body', 'cta-closing': 'closing', 'quote-large': 'body' }
  const good = gates.evaluateStatic(deck(distinct), catalog)
  ok(not(good, 'Q3'), 'Q3 catalog positive: catalog blocks in role order -> no Q3')
  // Without a catalog the legacy signature gate still applies, unchanged.
  ok(not(gates.evaluateStatic(deck(distinct)), 'Q3'), 'Q3 without a catalog: legacy behaviour unchanged')

  const bodyCover = gates.evaluateStatic(
    deck([
      slide(1, 'hero-number', '<div>1</div><p>body family on the cover</p>'),
      slide(2, 'steps-vertical', '<ul><li>x</li></ul>'),
      slide(3, 'dual-compare', '<p>three three three</p>'),
    ]),
    catalog,
  )
  ok(has(bodyCover, 'Q3', 1), 'Q3 catalog negative: cover page uses a body block -> Q3')

  const unknown = gates.evaluateStatic(
    deck([
      slide(1, 'cover-split', '<h1>a</h1>'),
      slide(2, 'hand-written-layout', '<p>two two two</p>'),
      slide(3, 'steps-vertical', '<ul><li>x</li></ul>'),
    ]),
    catalog,
  )
  ok(has(unknown, 'Q3', 2), 'Q3 catalog negative: a family not in the catalog -> Q3')

  const missing = gates.evaluateStatic(
    deck([
      slide(1, 'cover-split', '<h1>a</h1>'),
      `<section class="slide" data-page="2"><p>no data-family here</p></section>`,
      slide(3, 'steps-vertical', '<ul><li>x</li></ul>'),
    ]),
    catalog,
  )
  ok(has(missing, 'Q3', 2), 'Q3 catalog negative: a page with no data-family -> Q3')

  const coverMid = gates.evaluateStatic(
    deck([
      slide(1, 'cover-split', '<h1>a</h1>'),
      slide(2, 'quote-large', '<p>a quote body page</p>'),
      slide(3, 'cover-split', '<h1>second cover mid-deck</h1>'),
    ]),
    catalog,
  )
  ok(has(coverMid, 'Q3', 3), 'Q3 catalog negative: a cover block mid-deck -> Q3')
}

// ── Q4: content lint ──
{
  const filler = gates.evaluateStatic(deck([slide(1, 'a', '<p>我们要赋能业务</p>')]))
  ok(has(filler, 'Q4'), 'Q4 negative: filler word -> Q4')
  const growth = gates.evaluateStatic(deck([slide(1, 'a', '<p>收入增长 37.2%</p>')]))
  ok(has(growth, 'Q4'), 'Q4 negative: unsourced decimal growth -> Q4')
  const sourced = gates.evaluateStatic(deck([slide(1, 'a', '<p>收入增长 37.2%（来源：年报）</p>')]))
  ok(not(sourced, 'Q4'), 'Q4 positive: sourced decimal growth is accepted')
  const topic = gates.evaluateStatic(deck([slide(1, 'a', '<h1>关于产品路线</h1>')]))
  ok(has(topic, 'Q4'), 'Q4 negative: topic-label title -> Q4')
  const concrete = gates.evaluateStatic(deck([slide(1, 'a', '<h1>路线图在 Q3 交付</h1>')]))
  ok(not(concrete, 'Q4'), 'Q4 positive: a concrete title passes')
}

// ── computed gates ──
const el = (o = {}) => ({
  sel: o.sel ?? 'p.x',
  tag: o.tag ?? 'p',
  classes: o.classes ?? [],
  text: o.text ?? 'hello',
  x: 0, y: 0, w: 100, h: 20,
  fontSize: o.fontSize ?? 16,
  lineHeight: o.lineHeight ?? null,
  letterSpacingEm: o.letterSpacingEm ?? null,
  fontFamily: o.fontFamily ?? 'Inter, sans-serif',
  color: o.color ?? [0, 0, 0, 1],
  bg: o.bg ?? [255, 255, 255, 1],
  bgGradient: false,
  hollow: o.hollow ?? false,
  textAutospace: o.textAutospace ?? null,
  isHeading: o.isHeading ?? false,
  isCaption: o.isCaption ?? false,
  overflow: o.overflow ?? false,
  overflowPx: o.overflowPx ?? 0,
  textLength: (o.text ?? 'hello').length,
  cjk: o.cjk ?? false,
  cjkAdjacent: o.cjkAdjacent ?? false,
  cjkCount: o.cjkCount ?? 0,
})
const page = (elements, o = {}) => ({
  page: o.page ?? 1,
  family: o.family ?? 'sig:p',
  slideRect: o.slideRect ?? { x: 0, y: 0, w: 1920, h: 1080 },
  elements,
  overflowBlocks: o.overflowBlocks ?? [],
  occupancy: o.occupancy ?? { blankBands: [], richness: 3 },
  density: o.density ?? [3, 3],
  fontsReady: true,
})
const measure = (pages) => ({ pages, deckSlides: pages.length, fontsReady: true, canvas: { w: 1920, h: 1080 } })

{
  // Q1 contrast
  ok(has(gates.evaluateComputed(measure([page([el({ color: [210, 210, 210, 1] })])])), 'Q1'), 'Q1 negative: low contrast -> Q1')
  ok(not(gates.evaluateComputed(measure([page([el({ color: [0, 0, 0, 1] })])])), 'Q1'), 'Q1 positive: high contrast passes')
  ok(not(gates.evaluateComputed(measure([page([el({ color: [150, 150, 150, 1], isCaption: true })])])), 'Q1'), 'Q1: captions are exempt')
  // Q2 type scale
  ok(has(gates.evaluateComputed(measure([page([el({ fontSize: 12 })])])), 'Q2'), 'Q2 negative: 12px body -> Q2')
  ok(not(gates.evaluateComputed(measure([page([el({ fontSize: 16 })])])), 'Q2'), 'Q2 positive: 16px body passes')
  ok(has(gates.evaluateComputed(measure([page([el({ fontSize: 10, isCaption: true })])])), 'Q2'), 'Q2 negative: 10px caption -> Q2')
  // Q5-Q8 CJK
  ok(has(gates.evaluateComputed(measure([page([el({ cjk: true, text: '中文正文', lineHeight: 1.2 })])])), 'Q5'), 'Q5 negative: CJK line-height 1.2 -> Q5')
  ok(not(gates.evaluateComputed(measure([page([el({ cjk: true, text: '中文正文', lineHeight: 1.6 })])])), 'Q5'), 'Q5 positive: CJK line-height 1.6 passes')
  ok(
    has(gates.evaluateComputed(measure([page([el({ cjk: true, text: '中文标题', isHeading: true, fontSize: 32, letterSpacingEm: -0.02, cjkCount: 4 })])])), 'Q6'),
    'Q6 negative: negative tracking CJK title -> Q6',
  )
  ok(
    not(gates.evaluateComputed(measure([page([el({ cjk: true, text: '中文标题', isHeading: true, fontSize: 32, letterSpacingEm: 0, cjkCount: 4 })])])), 'Q6'),
    'Q6 positive: zero tracking passes',
  )
  ok(has(gates.evaluateComputed(measure([page([el({ cjk: true, text: '中文正文', fontFamily: 'Inter, sans-serif' })])])), 'Q7'), 'Q7 negative: no CJK family -> Q7')
  ok(
    not(gates.evaluateComputed(measure([page([el({ cjk: true, text: '中文正文', fontFamily: '"Noto Sans SC", sans-serif' })])])), 'Q7'),
    'Q7 positive: Noto Sans SC passes',
  )
  ok(
    has(gates.evaluateComputed(measure([page([el({ cjk: true, cjkAdjacent: true, text: 'Fatiao 发条', fontSize: 40, textAutospace: 'no-autospace' })])])), 'Q8'),
    'Q8 negative: mixed CJK/Latin without autospace -> Q8',
  )
  ok(
    not(gates.evaluateComputed(measure([page([el({ cjk: true, cjkAdjacent: true, text: 'Fatiao 发条', fontSize: 40, textAutospace: 'normal' })])])), 'Q8'),
    'Q8 positive: text-autospace normal passes',
  )
  // render-derived
  ok(has(gates.evaluateComputed(measure([page([el()], { overflowBlocks: ['p.x'] })])), 'R1'), 'R1 negative: overflowing block -> R1')
  ok(has(gates.evaluateComputed(measure([page([el()], { occupancy: { blankBands: [{ top: 100, bottom: 700, height: 600 }], richness: 3 } })])), 'R2'), 'R2 negative: large blank band -> R2')
  ok(has(gates.evaluateComputed(measure([page([el({ hollow: true, text: '' })])])), 'R3'), 'R3 negative: hollow card -> R3')
  ok(not(gates.evaluateComputed(measure([page([el()])])), 'R1'), 'R1 positive: contained blocks pass')
}

// ── runGates degrades instead of throwing (no Electron under plain node) ──
{
  const res = await gates.runGates(deck(distinct), { canvas: { w: 1920, h: 1080 } })
  ok(res.degraded === true, 'runGates degrades without Electron')
  ok(typeof res.reason === 'string' && res.reason.length > 0, 'runGates gives a degrade reason')
  ok(Array.isArray(res.findings), 'runGates still returns the static findings')
}

console.log(`\n${n} checks passed`)
