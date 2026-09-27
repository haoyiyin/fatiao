#!/usr/bin/env node
// desktopPetPreviews.mjs — regenerate the workshop demo images for desktop-pet.
//
// The pets are code, not a sprite sheet: the eyes and mouth are painted per
// mood, so the previews have to be rendered from looks.js rather than drawn by
// hand. This script paints each pet/mood into a PNG, lays them out in two HTML
// slides and screenshots them with headless Chrome.
//
// Usage: node apps/desktop/scripts/desktopPetPreviews.mjs
// Output: apps/desktop/scripts/workshop-previews/desktop-pet/{preview,states}.png

import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = join(HERE, '..', 'resources', 'plugins', 'desktop-pet')
// Not under the pack: resources/plugins/*/screenshots/ is gitignored for packs
// that write runtime screenshots, and these are committed source images.
const OUT = join(HERE, 'workshop-previews', 'desktop-pet')
const WORK = join(tmpdir(), 'fatiao-pet-preview')

const { LOOKS } = await import(join(PACK, 'looks.js'))

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => existsSync(p))

const MOODS = ['idle', 'thinking', 'working', 'done', 'error', 'blink']
const NAMES = { dog: ['土松犬', 'Dog'], cat: ['狸花猫', 'Cat'], panda: ['大熊猫', 'Panda'] }
const STATE_LABELS = {
  idle: ['Idle', '待机'], thinking: ['Thinking', '思考'], working: ['Working', '干活'],
  done: ['Done', '完成'], error: ['Error', '出错'], blink: ['Blink', '眨眼'],
}

// --- tiny PNG writer, RGBA only --------------------------------------------

function png(w, h, px) {
  const raw = Buffer.alloc((w * 4 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0
    for (let x = 0; x < w; x++) {
      const p = px(x, y)
      const o = y * (w * 4 + 1) + 1 + x * 4
      raw[o] = p[0]; raw[o + 1] = p[1]; raw[o + 2] = p[2]; raw[o + 3] = p[3]
    }
  }
  const z = deflateSync(raw)
  const crcT = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[n] = c }
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (t, d) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(d.length)
    const body = Buffer.concat([Buffer.from(t), d])
    const cs = Buffer.alloc(4)
    cs.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, cs])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', z), chunk('IEND', Buffer.alloc(0)),
  ])
}

const hex = (s) => [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16), 255]

// --- mirror of the face layer in pet.html ----------------------------------

function paint(look, mood) {
  const cv = Array.from({ length: 48 }, () => new Array(48).fill(null))
  const set = (x, y, c) => { if (x >= 0 && x < 48 && y >= 0 && y < 48) cv[y][x] = c }
  for (let y = 0; y < 48; y++) for (let x = 0; x < 48; x++) {
    const c = look.colors[look.rows[y][x]]
    if (c) set(x, y, c)
  }
  const f = look.face
  const col = look.colors
  const r = f.eyeR
  const blobXY = (cx, cy, rx, ry, c) => {
    for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y++) {
      for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x++) {
        const dx = (x + 0.5 - cx) / rx
        const dy = (y + 0.5 - cy) / ry
        if (dx * dx + dy * dy <= 1) set(x, y, c)
      }
    }
  }
  const blob = (cx, cy, rr, c) => blobXY(cx, cy, rr, rr, c)
  const px = (x, y, c) => set(Math.round(x), Math.round(y), c)
  const pupil = (ex, ey, c) => {
    if (f.pupil === 'slit') blobXY(ex + 0.4, ey + 0.5, 0.95, r * 0.8, c)
    else blob(ex + 0.9, ey + 0.5, r * 0.6, c)
  }
  for (const [ex, ey] of f.eyes) {
    blob(ex, ey, r + 0.7, f.bg)
    if (mood === 'blink') {
      for (let i = -2; i <= 2; i++) px(ex + i, ey, col.e)
    } else if (mood === 'error') {
      for (let i = -3; i <= 3; i++) { px(ex + i, ey + i, col.e); px(ex + i, ey - i, col.e) }
    } else if (mood === 'done') {
      for (let dx = -3; dx <= 3; dx++) px(ex + dx, ey + Math.abs(dx) * 0.7 - 1, col.e)
    } else if (mood === 'working') {
      blob(ex, ey, r, col.w)
      for (let y = Math.floor(ey - r) - 1; y < Math.floor(ey); y++) {
        for (let x = Math.floor(ex - r) - 1; x <= Math.ceil(ex + r); x++) set(x, y, f.bg)
      }
      for (let i = -2; i <= 2; i++) px(ex + i, ey, col.e)
      blob(ex, ey + 1.4, 1.4, col.e)
    } else if (mood === 'thinking') {
      blob(ex, ey - 1, r, col.w)
      pupil(ex, ey - 1, col.e)
      blob(ex + 1.4, ey - 2.2, 0.9, col.w)
    } else {
      blob(ex, ey, r, col.w)
      pupil(ex, ey, col.e)
      blob(ex + 1.5, ey - 1.3, 0.95, col.w)
    }
  }
  const mx = f.mouth[0]
  const my = f.mouth[1]
  if (f.tongue && mood !== 'error' && mood !== 'working' && mood !== 'thinking') blobXY(mx, my + 3.2, 2, 2.2, col.h)
  if (mood === 'error') { px(mx - 1, my + 1, col.e); px(mx, my, col.e); px(mx + 1, my + 1, col.e) }
  else if (mood === 'done') { for (let dx = -2; dx <= 2; dx++) px(mx + dx, my + Math.abs(dx) * 0.6, col.e) }
  else if (mood === 'thinking') { blob(mx, my + 1, 1.2, col.e) }
  else if (mood === 'working') { px(mx - 1, my, col.e); px(mx, my, col.e); px(mx + 1, my, col.e) }
  else { px(mx - 1, my, col.e); px(mx, my + 1, col.e); px(mx + 1, my, col.e) }
  if (mood !== 'error' && f.blush) for (const spot of f.blush) blob(spot[0], spot[1], 1.9, col.h)
  return cv
}

function spritePng(look, mood, scale) {
  const cv = paint(look, mood)
  const size = 48 * scale
  return png(size, size, (x, y) => {
    const c = cv[Math.floor(y / scale)][Math.floor(x / scale)]
    return c ? hex(c) : [0, 0, 0, 0]
  })
}

// --- slides ----------------------------------------------------------------

const CSS = `
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1080px; height: 1080px; overflow: hidden;
    background: radial-gradient(120% 130% at 50% -10%, #1d3a63 0%, #0d1a2c 45%, #070d16 100%);
    font-family: -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
    color: #eaf2ff; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 26px;
  }
  .kicker { font-size: 17px; letter-spacing: .32em; text-transform: uppercase; color: #6aa9ff; opacity: .9; }
  h1 { font-size: 62px; font-weight: 700; }
  h1 span { color: #6fb9ff; }
  .sub { font-size: 21px; line-height: 1.65; color: #a9bdd8; text-align: center; }
  .row { display: flex; gap: 34px; align-items: flex-end; }
  .card { display: flex; flex-direction: column; align-items: center; gap: 12px; }
  .card img { image-rendering: pixelated; filter: drop-shadow(0 16px 30px rgba(0,0,0,.45)); }
  .card b { font-size: 19px; font-weight: 600; color: #dce8fa; }
  .card i { font-style: normal; font-size: 14px; color: #7f95b3; }
  .states { display: grid; grid-template-columns: repeat(3, 250px); gap: 16px 24px; justify-items: center; }
  .state { display: flex; flex-direction: column; align-items: center; gap: 6px; width: 250px; }
  .state img { image-rendering: pixelated; }
  .state b { font-size: 18px; font-weight: 600; }
  .state i { font-style: normal; font-size: 14px; color: #8aa0bd; }
`

const hero = `<!doctype html><meta charset="utf-8"><style>${CSS}</style>
<body>
  <div class="kicker">Fatiao plugin</div>
  <h1>Desktop Pet <span>·</span> 桌宠</h1>
  <div class="sub">Three pets that live on your desktop and show what the agent is doing.<br>三只待在桌面上的小宠物，表情实时反映发条的状态。</div>
  <div class="row">
    ${LOOKS.map((l) => `<div class="card"><img src="${l.id}-hero.png" width="${48 * 6}" height="${48 * 6}"><b>${NAMES[l.id][0]}</b><i>${NAMES[l.id][1]}</i></div>`).join('')}
  </div>
</body>`

const states = `<!doctype html><meta charset="utf-8"><style>${CSS}
  h1 { font-size: 44px; }
</style>
<body>
  <div class="kicker">Live expressions</div>
  <h1>Every state has a face <span>·</span> 每个状态都有一张脸</h1>
  <div class="sub">The pet reads the agent's events and reacts in real time.<br>宠物读取 agent 事件流，实时切换表情。</div>
  <div class="states">
    ${MOODS.map((m) => `<div class="state"><img src="dog-${m}.png" width="${48 * 5}" height="${48 * 5}"><b>${STATE_LABELS[m][0]}</b><i>${STATE_LABELS[m][1]}</i></div>`).join('')}
  </div>
</body>`

// --- run -------------------------------------------------------------------

if (!CHROME) {
  console.error('No Chrome/Edge/Chromium found; cannot screenshot the slides.')
  process.exit(1)
}

rmSync(WORK, { recursive: true, force: true })
mkdirSync(WORK, { recursive: true })
mkdirSync(OUT, { recursive: true })

// Sprites ship at exactly the size the slides draw them: a browser rescale
// would smear the pixel grid even with image-rendering: pixelated.
for (const look of LOOKS) {
  writeFileSync(join(WORK, `${look.id}-hero.png`), spritePng(look, 'idle', 6))
  for (const mood of MOODS) writeFileSync(join(WORK, `${look.id}-${mood}.png`), spritePng(look, mood, 5))
}
writeFileSync(join(WORK, 'hero.html'), hero)
writeFileSync(join(WORK, 'states.html'), states)

for (const [file, out] of [['hero', 'preview.png'], ['states', 'states.png']]) {
  execFileSync(CHROME, [
    '--headless', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    '--window-size=1080,1080', `--screenshot=${join(OUT, out)}`, `file://${join(WORK, file + '.html')}`,
  ], { stdio: 'ignore' })
  console.log('wrote', join(OUT, out))
}
