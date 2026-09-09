/**
 * Run: node apps/desktop/src/main/artifact/renderDeck.selfcheck.mjs
 */
import { createRequire } from 'module'
const require = createRequire(import.meta.url)
const { createJiti } = require('jiti')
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
  assert(h2.includes('<p>'), '9 plain block has <p>')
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

console.log('renderDeck.selfcheck: all passed')
