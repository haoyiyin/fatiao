#!/usr/bin/env node
// agentPhonePreview.mjs — generate the 1:1 workshop image (1080×1080 = Steam preview size)
// for the `agent-phone` plugin.
//
// A cover, not an infographic: one dominant subject (a message bubble with a count badge), a ring
// of the four things the plugin does, and the name. Rendered as HTML and screenshotted with headless
// Chrome, the same technique as desktopPetPreviews.mjs / pluginAuthoringPreview.mjs.
//
// Usage: node apps/desktop/scripts/agentPhonePreview.mjs
// Output: apps/desktop/scripts/workshop-previews/agent-phone/preview.png

import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'workshop-previews', 'agent-phone')
const WORK = join(tmpdir(), 'fatiao-phone-preview')

const CHROME = [
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => existsSync(p))

const html = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1080px; height: 1080px; overflow: hidden; position: relative;
    background: radial-gradient(120% 120% at 50% 38%, #1b3563 0%, #0c1730 46%, #05090f 100%);
    font-family: "Noto Sans CJK SC", "PingFang SC", -apple-system, "Helvetica Neue", sans-serif;
    color: #eef5ff;
  }
  .ring { position: absolute; left: 50%; top: 44%; transform: translate(-50%,-50%); border-radius: 50%;
          border: 1px solid rgba(120,175,255,.22); }
  .r1 { width: 620px; height: 620px; }
  .r2 { width: 840px; height: 840px; border-color: rgba(120,175,255,.12); }

  /* hero: one huge message bubble */
  .hero { position: absolute; left: 50%; top: 44%; transform: translate(-50%,-50%); font-size: 430px; line-height: 1;
          filter: drop-shadow(0 34px 60px rgba(0,0,0,.6)); }
  .badge { position: absolute; left: 50%; top: 44%; transform: translate(126px,-236px); width: 92px; height: 92px;
           border-radius: 50%; background: linear-gradient(140deg,#ff6b6b,#e03a3a); border: 6px solid #0b1426;
           display: flex; align-items: center; justify-content: center; font-size: 46px; font-weight: 800;
           box-shadow: 0 16px 34px rgba(224,58,58,.55); color: #fff; }
  /* the four things it does, orbiting the hero: SMS out, calls, verification codes, announcements */
  .orb { position: absolute; font-size: 96px; filter: drop-shadow(0 16px 26px rgba(0,0,0,.5)); }
  .o1 { left: 176px; top: 214px; }
  .o2 { right: 168px; top: 250px; }
  .o3 { left: 224px; bottom: 300px; }
  .o4 { right: 206px; bottom: 268px; }

  .titleblock { position: absolute; left: 0; right: 0; bottom: 92px; text-align: center; }
  .kicker { font-size: 19px; letter-spacing: .42em; text-transform: uppercase; color: #6fb9ff; margin-bottom: 16px; }
  /* one lockup, one size: the two names are equals, not a headline plus a footnote */
  h1 { font-size: 64px; font-weight: 700; letter-spacing: -.01em; line-height: 1.12;
       text-shadow: 0 6px 30px rgba(0,0,0,.55); }
  h1 .cn { font-weight: 800; }
  h1 .sep { color: rgba(160,195,240,.42); margin: 0 22px; font-weight: 400; }
  .brand { position: absolute; left: 0; right: 0; top: 66px; text-align: center; font-size: 15px;
           letter-spacing: .34em; text-transform: uppercase; color: rgba(160,195,240,.5); }
</style>
<body>
  <div class="ring r1"></div><div class="ring r2"></div>
  <div class="hero">💬</div><div class="badge">3</div>
  <div class="orb o1">✉️</div><div class="orb o2">📞</div><div class="orb o3">🔔</div><div class="orb o4">🎙️</div>
  <div class="titleblock"><div class="kicker">Fatiao plugin</div>
    <h1>Phone Number<span class="sep">·</span><span class="cn">手机号</span></h1></div>
</body>`

if (!CHROME) {
  console.error('No Chrome/Chromium found; cannot screenshot the cover.')
  process.exit(1)
}

rmSync(WORK, { recursive: true, force: true })
mkdirSync(WORK, { recursive: true })
mkdirSync(OUT, { recursive: true })
writeFileSync(join(WORK, 'cover.html'), html)

execFileSync(
  CHROME,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--window-size=1080,1080',
    `--screenshot=${join(OUT, 'preview.png')}`,
    `file://${join(WORK, 'cover.html')}`,
  ],
  { stdio: 'ignore' },
)
console.log('wrote', join(OUT, 'preview.png'))
