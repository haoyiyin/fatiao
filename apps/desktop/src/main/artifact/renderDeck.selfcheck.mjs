/**
 * Run: node apps/desktop/src/main/artifact/renderDeck.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
import { readFileSync } from 'fs'
import { dirname } from 'path'
import { fileURLToPath } from 'url'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)
const { renderDeck, renderSlide } = await jiti.import('./renderDeck.ts')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

function countTag(html, tag) {
  const re = new RegExp('<' + tag + '(?:\\s|>|/)', 'gi')
  return (html.match(re) || []).length
}

// 1) 2 slides x 2 blocks each
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [
      { bg: 'FF0000', fg: '#fff', blocks: [{ x: 10, y: 5, w: 80, h: 30, lines: ['hello'] }, { x: 10, y: 40, w: 80, h: 30, lines: ['world'] }] },
      { bg: '0000FF', fg: '#111', blocks: [{ x: 5, y: 5, w: 90, h: 20, lines: ['a'] }, { x: 5, y: 30, w: 90, h: 20, lines: ['b'] }] },
    ]
  }
  const html = renderDeck(model)
  assert(countTag(html, 'section') === 2, `1 sections 2 got ${countTag(html, 'section')}`)
  assert(html.includes('class="slide"'), '1 has class slide')
}

// 2) bg/fg reflect model
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [
      { bg: '112233', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['x'] }] },
      { bg: 'AABBCC', fg: '#111', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['y'] }] },
    ]
  }
  const html = renderDeck(model)
  assert(html.includes('background:#112233') || html.includes('background: #112233') || html.includes('background:#112233'), '2 bg 112233')
  // fg value present literally
  assert(html.includes('#fff') || html.includes('#FFF'), '2 fg #fff present')
  assert(html.includes('#111'), '2 fg #111 present')
}

// 3) white slide: bg FFFFFF fg #111, no white-on-white
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: 'FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: ['hi'] }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('#111'), '3 contains #111')
  // check not having both FFFFFF bg and #fff color combined (white-on-white)
  const hasFFFbg = html.includes('FFFFFF')
  const hasWhiteFg = /color:\s*#fff\b/i.test(html)
  assert(!(hasFFFbg && hasWhiteFg), `3 not white-on-white (hasFFFbg=${hasFFFbg} hasWhiteFg=${hasWhiteFg})`)
  // section should have the #111 color
  assert(html.includes('color:#111') || html.includes('color: #111'), '3 section color #111')
}

// 4) escape
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['<script>alert(1)</script>', 'a & b "c"'] }] }]
  }
  const html = renderDeck(model)
  assert(!html.includes('<script'), '4 no <script')
  assert(html.includes('&lt;script&gt;'), '4 has &lt;script&gt;')
  assert(html.includes('&amp;'), '4 has &amp;')
  assert(html.includes('&quot;'), '4 has &quot;')
}

// 5) empty model
{
  assert(renderDeck({ version: 1, width: 1280, height: 720, slides: [] }) === '', '5 empty slides -> empty string')
  assert(renderDeck(null) === '', '5 null -> empty string')
  assert(renderDeck(undefined) === '', '5 undefined -> empty string')
}

// 6) data-bp attrs
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 50, h: 50, lines: ['a'] }, { x: 50, y: 0, w: 50, h: 50, lines: ['b'] }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('data-bp-slide="0"'), '6 has data-bp-slide 0')
  assert(html.includes('data-bp-block="1"'), '6 has data-bp-block 1')
  assert(html.includes('data-bp-block="0"'), '6 has data-bp-block 0')
}

// 7) positioning percentages
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 10, y: 20, w: 80, h: 30, lines: ['x'] }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('left:10%'), '7 left:10%')
  assert(html.includes('top:20%'), '7 top:20%')
  assert(html.includes('width:80%'), '7 width:80%')
  assert(html.includes('height:30%'), '7 height:30%')
}

// 8) dimensions
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['x'] }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('width:1280px'), '8 width:1280px')
  assert(html.includes('height:720px'), '8 height:720px')
}

// 9) block color/size applied
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['x'], color: '#ff0000', size: 24 }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('#ff0000') || html.includes('#FF0000') || html.includes('ff0000'), '9 block color applied')
  assert(html.includes('font-size:24px') || html.includes('font-size: 24px'), '9 block size applied')
  // block without color/size does not inject empty
  const m2 = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['x'] }] }]
  }
  const h2 = renderDeck(m2)
  // should still render p
  assert(h2.includes('<p'), '9 plain block has <p>')
}

// extra: renderSlide exported
{
  assert(typeof renderSlide === 'function', 'extra renderSlide exported')
}

// empty lines block -> empty container (not throw, still has data-bp)
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: [] }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('data-bp-block="0"'), 'extra empty lines still has container')
  assert(countTag(html, 'p') === 0, 'extra empty lines no <p>')
}

// 10) slide frame follows model.width/height
{
  const m960 = { version: 1, width: 960, height: 540, slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['x'] }] }] }
  const h960 = renderDeck(m960)
  assert(h960.includes('width:960px'), '10 width 960px')
  assert(h960.includes('height:540px'), '10 height 540px')
  const m1280 = { version: 1, width: 1280, height: 720, slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['x'] }] }] }
  const h1280 = renderDeck(m1280)
  assert(h1280.includes('width:1280px'), '10 width 1280px (second probe)')
  assert(h1280.includes('height:720px'), '10 height 720px (second probe)')
}

// 11) paras rich text: bold/italic/underline runs, bullet marker, level indent, align
{
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: ['fallback'],
      paras: [
        { runs: [{ text: 'bold', bold: true }, { text: 'italic', italic: true }, { text: 'underline', underline: true }, { text: 'colored', color: '#ff0000', size: 18 }], align: 'ctr' },
        { runs: [{ text: 'bullet text' }], bullet: true, level: 1, align: 'l' },
        { runs: [{ text: 'right' }], align: 'r' },
      ]
    }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('<strong>'), '11 bold <strong>')
  assert(html.includes('<em>'), '11 italic <em>')
  assert(html.includes('<u>'), '11 underline <u>')
  assert(html.includes('#ff0000') || html.includes('#FF0000'), '11 run color')
  assert(html.includes('font-size:18px'), '11 run size 18px')
  // bullet marker via ul/li
  assert(html.includes('<ul') && html.includes('<li'), '11 bullet ul/li')
  // level indentation (margin-left or padding)
  assert(html.includes('margin-left') || html.includes('padding-left'), '11 level indent')
  assert(html.includes('text-align:center'), '11 align center')
  assert(html.includes('text-align:left') || html.includes('text-align: left'), '11 align left bullet')
  assert(html.includes('text-align:right'), '11 align right')
}

// 12) legacy lines still renders
{
  const model = { version: 1, width: 1280, height: 720, slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['legacy line one', 'legacy line two'] }] }] }
  const html = renderDeck(model)
  assert(html.includes('legacy line one'), '12 legacy line one')
  assert(html.includes('legacy line two'), '12 legacy line two')
}

// 13) table block
{
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{
      x: 0, y: 0, w: 100, h: 100, lines: [], kind: 'table',
      table: { rows: 2, cols: 2, cells: [['a', '<script>alert(1)</script>'], ['c', null]] }
    }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('<table'), '13 has <table>')
  assert(countTag(html, 'tr') === 2, `13 2 rows got ${countTag(html, 'tr')}`)
  assert(countTag(html, 'td') === 4, `13 4 cells got ${countTag(html, 'td')}`)
  assert(!html.includes('<script'), '13 no raw <script')
  assert(html.includes('&lt;script&gt;'), '13 escaped <script>')
  // null cell renders empty td
  assert(html.includes('<td'), '13 has td')
}

// 14) chart placeholder renders label
{
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: [], kind: 'chart', chartLabel: 'My Chart' }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('My Chart'), '14 chart label')
  // placeholder has dashed border
  assert(html.includes('dashed'), '14 chart dashed border')
}

// 15) image block with resolver and without
{
  const model = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 50, h: 50, lines: [], kind: 'image', mediaRef: 'abc.png', alt: 'my alt' }] }]
  }
  const withUri = renderDeck(model, { mediaDataUri: () => 'data:image/png;base64,AAA=' })
  assert(withUri.includes('<img'), '15 with resolver has <img')
  assert(withUri.includes('data:image/png;base64,AAA='), '15 img src data uri')
  assert(withUri.includes('object-fit:contain'), '15 img object-fit contain')
  const without = renderDeck(model)
  assert(!without.includes('<img'), '15 no resolver no <img>')
  assert(without.includes('my alt'), '15 placeholder has alt')
  const nullResolver = renderDeck(model, { mediaDataUri: () => null })
  assert(!nullResolver.includes('<img'), '15 null resolver no <img>')
  assert(nullResolver.includes('my alt'), '15 null resolver placeholder has alt')
  // renderSlide also accepts opts
  const s = { bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 50, h: 50, lines: [], kind: 'image', mediaRef: 'abc.png', alt: 'alt2' }] }
  const slideHtml = renderSlide(s, 0, { mediaDataUri: () => 'data:image/png;base64,BBB=' })
  assert(slideHtml.includes('<img'), '15 renderSlide with resolver has <img>')
}

// 16) small h still emits all text (no clipping)
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 80, h: 1, lines: ['alpha', 'beta', 'gamma'] }] }]
  }
  const html = renderDeck(model)
  assert(html.includes('alpha'), '16 alpha visible despite small h')
  assert(html.includes('beta'), '16 beta visible despite small h')
  assert(html.includes('gamma'), '16 gamma visible despite small h')
  // also with paras
  const m2 = {
    version: 2, width: 1280, height: 720,
    slides: [{ bg: '000000', fg: '#fff', blocks: [{ x: 0, y: 0, w: 80, h: 1, lines: ['fallback'], paras: [{ runs: [{ text: 'paraA' }] }, { runs: [{ text: 'paraB' }] }] }] }]
  }
  const h2 = renderDeck(m2)
  assert(h2.includes('paraA'), '16 paraA visible')
  assert(h2.includes('paraB'), '16 paraB visible')
  // text blocks should have overflow:visible
  assert(html.includes('overflow:visible') || h2.includes('overflow:visible'), '16 overflow:visible on text block')
}

// (retired) guard block for editor files that no longer exist
// 17) shape layer: fill/line/geom/transform/regression guards
function blockStyle(html, idx) {
  const re = new RegExp('data-bp-block="' + idx + '"[^>]*style="([^"]*)"')
  const m = html.match(re)
  return m ? m[1] : ''
}
function slideBlocks(html) { return html }

// 17a solid fill
{
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], fill: { kind: 'solid', color: '#FF0000' } }] }] }
  const html = renderDeck(model)
  const s = blockStyle(html, 0)
  assert(s.includes('background:#FF0000'), '17a solid fill background:#FF0000 in block style: ' + s)
}
// 17b solid fill with alpha -> rgba
{
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], fill: { kind: 'solid', color: '#FF0000', alpha: 0.5 } }] }] }
  const html = renderDeck(model)
  const s = blockStyle(html, 0)
  assert(s.includes('rgba(') && s.includes('255') , '17b solid alpha rgba present: ' + s)
  assert(s.includes('rgba(255,0,0,0.5)'), '17b rgba(255,0,0,0.5): ' + s)
}
// 17c gradient
{
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], fill: { kind: 'gradient', color: '#FF0000', color2: '#0000FF', angle: 90 } }] }] }
  const html = renderDeck(model)
  const s = blockStyle(html, 0)
  assert(s.includes('linear-gradient(90deg, #FF0000, #0000FF)'), '17c gradient linear-gradient(90deg, #FF0000, #0000FF): ' + s)
}
// 17d picture fill with resolver and without
{
  const hex40 = 'a'.repeat(40)
  const ref = hex40 + '.png'
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], fill: { kind: 'picture', mediaRef: ref } }] }] }
  const withUri = renderDeck(model, { mediaDataUri: (r) => r === ref ? 'data:image/png;base64,AAA' : null })
  assert(withUri.includes('background-image:url("data:'), '17d picture with resolver background-image:url("data:)')
  const without = renderDeck(model)
  assert(without.includes('data-bp-block="0"'), '17d picture without resolver still has block')
  const sWithout = blockStyle(without, 0)
  assert(sWithout.length > 0 && (sWithout.includes('#E5E7EB') || sWithout.includes('background:')), '17d picture without resolver fallback background: ' + sWithout)
  assert(without.length > 200, '17d picture without resolver non-empty html')
  const nullResolver = renderDeck(model, { mediaDataUri: () => null })
  assert(nullResolver.includes('data-bp-block="0"'), '17d picture null resolver still has block')
}
// 17e line variants
{
  const mDash = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], line: { color: '#00FF00', width: 2, dash: 'dash' } }] }] }
  const htmlDash = renderDeck(mDash)
  const sDash = blockStyle(htmlDash, 0)
  assert(sDash.includes('border:2pt dashed #00FF00'), '17e line dash border:2pt dashed #00FF00: ' + sDash)
  const mNone = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], line: { none: true } }] }] }
  const sNone = blockStyle(renderDeck(mNone), 0)
  assert(!sNone.includes('border:'), '17e line none no border: ' + sNone)
  const mSolid = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], line: { color: '#00FF00', width: 1 } }] }] }
  const sSolid = blockStyle(renderDeck(mSolid), 0)
  assert(sSolid.includes('border:1pt solid #00FF00'), '17e line solid border:1pt solid #00FF00: ' + sSolid)
}
// 17f geom
{
  const mRR = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], geom: 'roundRect' }] }] }
  const sRR = blockStyle(renderDeck(mRR), 0)
  assert(sRR.includes('border-radius:'), '17f roundRect border-radius present: ' + sRR)
  assert(sRR.includes('border-radius:12px'), '17f roundRect 12px: ' + sRR)
  const mEl = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], geom: 'ellipse' }] }] }
  const sEl = blockStyle(renderDeck(mEl), 0)
  assert(sEl.includes('border-radius:50%'), '17f ellipse border-radius:50%: ' + sEl)
}
// 17g rot + flipH
{
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['t'], rot: 270, flipH: true }] }] }
  const s = blockStyle(renderDeck(model), 0)
  assert(s.includes('rotate(270deg)'), '17g rotate(270deg): ' + s)
  assert(s.includes('scaleX(-1)'), '17g scaleX(-1): ' + s)
  assert(s.includes('transform:'), '17g has transform: ' + s)
}
// 17h regression: no text/no paras but fill+geom -> non-empty
{
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, fill: { kind: 'solid', color: '#FF0000' }, geom: 'roundRect' }] }] }
  const html = renderDeck(model)
  const s = blockStyle(html, 0)
  assert(s.includes('background:#FF0000'), '17h textless fill still has background: ' + s)
  assert(html.includes('data-bp-block="0"'), '17h has data-bp-block')
  assert(html.includes('</div>'), '17h has closing </div>')
  // block markup must not be empty div
  const blockRe = /data-bp-block="0"[^>]*>[\s\S]*?<\/div>/
  const m = html.match(blockRe)
  assert(m && m[0].length > 30, '17h block markup non-empty length>30: ' + (m ? m[0].slice(0,120) : 'no match'))
  assert(m && m[0].includes('&#8203;'), '17h placeholder &#8203; injected')
}
// 17i no stray styles on plain blocks
{
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 5, y: 5, w: 50, h: 30, lines: ['plain'] }] }] }
  const html = renderDeck(model)
  const s = blockStyle(html, 0)
  assert(!s.includes('background:'), '17i plain no background: ' + s)
  assert(!s.includes('border-radius'), '17i plain no border-radius: ' + s)
  assert(!s.includes('transform:'), '17i plain no transform: ' + s)
  // also ensure no border injected
  assert(!s.includes('border:'), '17i plain no border: ' + s)
}


// 18) deck print stylesheet: one style, @page size matches model, pagination rules, renderSlide regression
{
  const model = {
    version: 1, width: 1280, height: 720,
    slides: [
      { bg: '#FFFFFF', fg: '#111', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['a'] }] },
      { bg: '#FFFFFF', fg: '#111', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['b'] }] },
    ]
  }
  const html = renderDeck(model)
  const styleCount = (html.match(/<style/g) || []).length
  assert(styleCount === 1, '18 exactly one <style (got '+styleCount+')')
  assert(html.includes('<style data-deck-print>') || html.includes('data-deck-print'), '18 style has data-deck-print marker')
  // @page with model dims
  assert(html.includes('@page{size:1280px 720px') || html.includes('@page {size:1280px 720px') || html.includes('@page{size: 1280px 720px') || /@page\s*\{\s*size:\s*1280px\s+720px/.test(html), '18 @page size 1280px 720px')
  assert(html.includes('margin:0') || html.includes('margin: 0'), '18 @page margin 0')
  assert(html.includes('break-after:page') || html.includes('break-after: page'), '18 break-after page')
  assert(html.includes('break-inside:avoid') || html.includes('break-inside: avoid'), '18 break-inside avoid')
  assert(html.includes('overflow:visible') || html.includes('overflow: visible'), '18 overflow visible in print media')
  assert(html.includes('.slide:last-child'), '18 last-child break-after auto')
  // style is before first slide section
  assert(html.indexOf('<style') < html.indexOf('<section'), '18 style before first section')
  // different model dims reflect
  const m960 = { version: 1, width: 960, height: 540, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [{ x: 0, y: 0, w: 100, h: 100, lines: ['x'] }] }] }
  const h960 = renderDeck(m960)
  assert(/@page\s*\{\s*size:\s*960px\s+540px/.test(h960), '18 @page size 960px 540px for 960 model')

  // regression: buildSlideHtml output unchanged (strip print style and compare)
  // renderSlide must NOT emit print style
  const singleSlide = { bg: '#FFFFFF', fg: '#111', blocks: [{ x: 10, y: 10, w: 80, h: 20, lines: ['hello world'] }] }
  const slideHtml = renderSlide(singleSlide, 0)
  assert(!slideHtml.includes('@page') && !slideHtml.includes('data-deck-print'), '18 renderSlide has no print style')
  assert(slideHtml.includes('class="slide"'), '18 renderSlide still has slide section')
  assert(slideHtml.trim().startsWith('<section'), '18 renderSlide starts with <section')

  // slide sections byte-identical to before: strip style and compare section count/content
  const stripped = html.replace(/<style[^>]*>[\s\S]*?<\/style>/, '')
  assert((stripped.match(/<section/g) || []).length === 2, '18 stripped still 2 sections')
  assert(stripped.includes('hello') === false, '18 stripped sentinel (no false positive)')
  assert(stripped.includes('data-bp-slide="0"') && stripped.includes('data-bp-slide="1"'), '18 stripped has both slides')

  // empty deck still empty (no stray style)
  assert(renderDeck({ version: 1, width: 1280, height: 720, slides: [] }) === '', '18 empty still empty')
  assert(renderDeck(null) === '', '18 null still empty')
}
// 19) declared typefaces (a:latin/a:ea/a:cs) reach the rendered preview (P0-A2/A3)
{
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [
    { x: 0, y: 0, w: 50, h: 20, lines: ['plain'], latin: 'Calibri', ea: 'SimSun' },
    { x: 50, y: 0, w: 50, h: 20, lines: ['rich'], paras: [{ runs: [{ text: 'rich', latin: 'Georgia' }] }] },
    { x: 0, y: 30, w: 50, h: 20, lines: ['none'] },
  ] }] }
  const html = renderDeck(model)
  const s0 = blockStyle(html, 0)
  assert(s0.includes('font-family:'), `19 block with declared font emits font-family: ${s0}`)
  assert(s0.includes('Calibri') && s0.includes('Carlito') && s0.includes('SimSun'), `19 block stack has declared + substitute + ea: ${s0}`)
  assert(html.includes('font-family:') && html.includes('Georgia'), '19 run with declared font emits font-family')
  const s2 = blockStyle(html, 2)
  assert(!s2.includes('font-family:'), `19 block without declared font emits no font-family (compat): ${s2}`)
  assert(html.includes("-apple-system,'Segoe UI','Microsoft YaHei','PingFang SC','Noto Sans SC','SimSun',sans-serif"), '19 section stack unchanged')
}

// 20) deck declared-font diagnostics use the shared missingFonts + an injected inventory (P0-A4)
{
  const df = await jiti.import('./deckFonts.ts')
  const model = { version: 2, width: 1280, height: 720, slides: [{ bg: '#FFFFFF', fg: '#111', blocks: [
    { x: 0, y: 0, w: 100, h: 100, lines: ['x'], latin: 'Calibri', ea: 'SimSun' },
    { x: 0, y: 0, w: 100, h: 100, lines: ['y'], paras: [{ runs: [{ text: 'y', latin: 'calibri' }] }] },
  ] }] }
  const declared = df.declaredFamiliesOfDeck(model)
  assert(declared.length === 2 && declared[0] === 'Calibri' && declared[1] === 'SimSun', `20 declaredFamiliesOfDeck dedupes + keeps order (got ${declared.join(',')})`)
  const inv = (names) => ({ has: (f) => names.map((x) => x.toLowerCase()).includes(f.toLowerCase()) })
  assert(df.missingDeckFonts(model, inv(['Carlito'])).join(',') === 'SimSun', '20 alias hit (Carlito) satisfies Calibri; SimSun reported')
  assert(df.missingDeckFonts(model, inv(['carlito', 'simsun'])).length === 0, '20 both satisfied → nothing missing')
  assert(df.missingDeckFonts(model, inv([])).join(',') === 'Calibri,SimSun', '20 nothing installed → both reported')
  assert(df.declaredFamiliesOfDeck(null).length === 0, '20 null model → no declarations')
}

console.log('renderDeck.selfcheck: all passed')
