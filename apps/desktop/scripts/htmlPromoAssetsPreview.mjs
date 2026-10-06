#!/usr/bin/env node
// htmlPromoAssetsPreview.mjs — 1:1 workshop cover (1080×1080, Steam preview size) for the
// `html-promo-assets` skill.
//
// A cover, not an infographic: one dominant subject (a player frame that is obviously an
// image/video), a thin orbit with what the skill produces next to it, and the name. Same
// shape as agentPhonePreview.mjs / workshopCovers.mjs — HTML + headless Chrome.
//
// The two names come from the LIVE item title (`{en} / {zh}`), rendered as two lines at ONE
// shared font size: the pair are equals, not a headline plus a footnote.
//
// Usage: node apps/desktop/scripts/htmlPromoAssetsPreview.mjs [--tpl A|B|C] [--out <dir>]
// Output: apps/desktop/scripts/workshop-previews/html-promo-assets/preview[-B|-C].png

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const argOf = (flag, fallback) => {
  const i = argv.indexOf(flag)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const TPL = String(argOf('--tpl', 'A')).toUpperCase()
const OUT = resolve(argOf('--out', join(HERE, 'workshop-previews', 'html-promo-assets')))
const WORK = join(tmpdir(), `fatiao-promo-preview-${TPL}-${process.pid}`)

const CHROME = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
].find((p) => existsSync(p))
if (!CHROME) {
  console.log(JSON.stringify({ ok: false, error: 'no Chromium-family browser found (add its path to CHROME)' }))
  process.exit(1)
}

// Live title is `HTML Promo Assets / HTML 宣发图` (TARGETS row) — split on ' / '.
const NAMES = { en: 'HTML Promo Assets', zh: 'HTML 宣发图' }

const DIRECTIONS = {
  // A — dark studio: a glowing player frame, film + layout satellites. The accepted house direction.
  A: {
    bg: 'radial-gradient(120% 120% at 50% 36%, #1d2a5c 0%, #101936 48%, #05070f 100%)',
    ring: 'rgba(130,175,255,',
    accent: '#ffb454',
    text: '#eef4ff',
    kicker: 'HTML · PNG · MP4',
    hero: '🎬',
    orbs: ['🖼️', '🎞️', '📐', '✨'],
    orbPos: ['left:184px;top:212px', 'right:176px;top:246px', 'left:228px;bottom:292px', 'right:210px;bottom:262px'],
  },
  // B — warm paper: a printed poster on a cream wall, one coral rule.
  B: {
    bg: 'radial-gradient(120% 120% at 50% 34%, #fdf3e6 0%, #f7e3cd 52%, #efd3b6 100%)',
    ring: 'rgba(196,92,60,',
    accent: '#c4452d',
    text: '#2a1d16',
    kicker: 'POSTER · BANNER · CLIP',
    hero: '🖼️',
    orbs: ['🎬', '🎞️', '✒️', '📸'],
    orbPos: ['left:186px;top:216px', 'right:178px;top:244px', 'left:232px;bottom:288px', 'right:206px;bottom:266px'],
  },
  // C — deep teal broadcast: a studio monitor, signal satellites.
  C: {
    bg: 'radial-gradient(120% 120% at 50% 36%, #0f4a52 0%, #0a2c34 50%, #04121a 100%)',
    ring: 'rgba(120,225,215,',
    accent: '#5ce1cf',
    text: '#e8fbf8',
    kicker: 'DETERMINISTIC RENDER',
    hero: '🎞️',
    orbs: ['🖼️', '🎬', '📐', '✨'],
    orbPos: ['left:182px;top:214px', 'right:174px;top:248px', 'left:230px;bottom:290px', 'right:208px;bottom:264px'],
  },
}
const D = DIRECTIONS[TPL]
if (!D) {
  console.log(JSON.stringify({ ok: false, error: `unknown --tpl ${TPL} (A|B|C)` }))
  process.exit(1)
}

const orbs = D.orbs
  .map((e, i) => `  <div class="orb" style="${D.orbPos[i]}">${e}</div>`)
  .join('\n')

const html = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1080px; height: 1080px; overflow: hidden; position: relative;
    background: ${D.bg};
    font-family: "Noto Sans CJK SC", "PingFang SC", -apple-system, "Helvetica Neue", sans-serif;
    color: ${D.text};
  }
  .ring { position: absolute; left: 50%; top: 43%; transform: translate(-50%,-50%); border-radius: 50%;
          border: 1px solid ${D.ring}.22); }
  .r1 { width: 620px; height: 620px; }
  .r2 { width: 860px; height: 860px; border-color: ${D.ring}.10); }
  .hero { position: absolute; left: 50%; top: 43%; transform: translate(-50%,-50%); font-size: 420px; line-height: 1;
          filter: drop-shadow(0 34px 60px rgba(0,0,0,.45)); }
  .orb { position: absolute; font-size: 96px; filter: drop-shadow(0 16px 26px rgba(0,0,0,.35)); }
  .titleblock { position: absolute; left: 0; right: 0; bottom: 88px; text-align: center; }
  .kicker { font-size: 19px; letter-spacing: .42em; text-transform: uppercase; color: ${D.accent}; margin-bottom: 16px; }
  /* one lockup, one size: the two names are equals */
  h1 { font-size: 62px; font-weight: 700; letter-spacing: -.01em; line-height: 1.14; }
  .rule { width: 132px; height: 4px; border-radius: 2px; background: ${D.accent}; margin: 22px auto 0; }
</style>
<body>
  <div class="ring r2"></div>
  <div class="ring r1"></div>
  <div class="hero">${D.hero}</div>
${orbs}
  <div class="titleblock">
    <div class="kicker">${D.kicker}</div>
    <h1>${NAMES.en}<br>${NAMES.zh}</h1>
    <div class="rule"></div>
  </div>
</body>`

mkdirSync(WORK, { recursive: true })
mkdirSync(OUT, { recursive: true })
const htmlPath = join(WORK, `cover-${TPL}.html`)
writeFileSync(htmlPath, html)

const name = TPL === 'A' ? 'preview.png' : `preview-${TPL}.png`
const png = join(OUT, name)
execFileSync(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-sandbox',
  '--force-device-scale-factor=1', '--window-size=1080,1080',
  `--user-data-dir=${join(WORK, 'profile')}`,
  `--screenshot=${png}`, `file://${htmlPath}`,
], { stdio: 'ignore' })

const bytes = existsSync(png) ? (await import('node:fs')).statSync(png).size : 0
rmSync(WORK, { recursive: true, force: true })
console.log(JSON.stringify({ ok: bytes > 0, tpl: TPL, out: png, bytes }))
