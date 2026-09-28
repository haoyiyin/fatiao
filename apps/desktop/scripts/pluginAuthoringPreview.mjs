#!/usr/bin/env node
// pluginAuthoringPreview.mjs — regenerate the workshop cover for the
// `plugin-authoring` skill (1:1, 1080×1080 = Steam preview size).
//
// Drawn as HTML and screenshotted with headless Chrome (same technique as
// desktopPetPreviews.mjs). The wireframe is a miniature of the app with the
// seats the skill documents pinned where they actually mount.
//
// Usage: node apps/desktop/scripts/pluginAuthoringPreview.mjs
// Output: apps/desktop/scripts/workshop-previews/plugin-authoring/preview.png

import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'workshop-previews', 'plugin-authoring')
const WORK = join(tmpdir(), 'fatiao-pa-preview')

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => existsSync(p))

// Pins live in frame coordinates (936×460 box, 14px padding); tags carry their
// own position so nothing overlaps the wireframe.
const PINS = [
  { x: 82, y: 150, tx: 80, ty: 190, label: 'shell.nav.item' },
  { x: 700, y: 41, tx: 700, ty: 78, label: 'conversation.session.header' },
  { x: 520, y: 265, tx: 650, ty: 268, label: 'conversation.chat.assistant-actions' },
  { x: 884, y: 341, tx: 880, ty: 300, label: 'conversation.input.dock' },
  { x: 63, y: 394, tx: 92, ty: 434, label: 'settings.tab' },
]

const FILES = ['plugin.json', 'backend.js', 'pi-extension.js', 'tools.json', 'ui/client.js', 'locales.json']
const STATS = [
  ['24', 'UI seats', '座位'],
  ['6', 'tool kinds', '工具类型'],
  ['27', 'capabilities', '能力键'],
  ['2', 'execution seats', '执行座位'],
]

const html = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1080px; height: 1080px; overflow: hidden; padding: 56px 72px 52px;
    background: radial-gradient(120% 130% at 50% -10%, #1d3a63 0%, #0d1a2c 45%, #070d16 100%);
    font-family: -apple-system, "PingFang SC", "Helvetica Neue", sans-serif;
    color: #eaf2ff; display: flex; flex-direction: column; justify-content: space-between;
  }
  .kicker { font-size: 16px; letter-spacing: .32em; text-transform: uppercase; color: #6aa9ff; }
  h1 { font-size: 54px; font-weight: 700; letter-spacing: -.02em; margin-top: -4px; }
  h1 .cn { color: #6fb9ff; font-weight: 600; font-size: 38px; margin-left: 12px; letter-spacing: 0; }
  .sub { font-size: 17px; line-height: 1.55; color: #a9bdd8; }
  .sub b { color: #dce8fa; font-weight: 600; }
  .stats { display: flex; gap: 12px; }
  .stat { flex: 1; background: rgba(111,185,255,.09); border: 1px solid rgba(111,185,255,.22);
          border-radius: 11px; padding: 9px 13px; }
  .stat b { display: block; font-size: 26px; font-weight: 700; color: #8fc6ff; line-height: 1.15; }
  .stat span { font-size: 12px; color: #9fb4d0; }
  .stat i { display: block; font-style: normal; font-size: 11px; color: #7f95b3; }

  /* ── wireframe (frame coordinates are absolute px inside .frame) ── */
  .frame { position: relative; width: 936px; height: 460px; border-radius: 16px;
           border: 1px solid rgba(140,175,225,.28);
           background: linear-gradient(180deg, rgba(19,32,52,.96), rgba(11,19,32,.96));
           box-shadow: 0 28px 64px rgba(0,0,0,.45); }
  .rail { position: absolute; left: 14px; top: 14px; width: 150px; height: 432px; border-radius: 11px;
          background: rgba(10,18,30,.9); border: 1px solid rgba(120,155,205,.16); }
  .logo { position: absolute; left: 12px; top: 12px; width: 28px; height: 28px; border-radius: 8px;
          background: linear-gradient(135deg,#6fb9ff,#3d6fd0); }
  .nav { position: absolute; left: 12px; height: 12px; border-radius: 6px; background: rgba(143,198,255,.22); }
  .railchip { position: absolute; left: 12px; top: 366px; width: 54px; height: 14px; border-radius: 7px;
              background: rgba(143,198,255,.18); }
  .panel { position: absolute; left: 176px; top: 14px; width: 746px; height: 432px; border-radius: 11px;
           background: rgba(12,21,35,.75); border: 1px solid rgba(120,155,205,.14); }
  .bar { position: absolute; left: 12px; top: 12px; width: 722px; height: 30px; border-radius: 9px;
         background: rgba(143,198,255,.12); border: 1px solid rgba(120,155,205,.18); }
  .bar .dot { position: absolute; left: 12px; top: 10px; width: 9px; height: 9px; border-radius: 50%; background: rgba(143,198,255,.4); }
  .bar .who { position: absolute; left: 30px; top: 11px; width: 70px; height: 8px; border-radius: 4px; background: rgba(143,198,255,.5); }
  .bubble { position: absolute; border-radius: 12px; padding: 12px 14px; }
  .bubble .line { height: 9px; border-radius: 5px; margin-bottom: 8px; }
  .bubble .line:last-child { margin-bottom: 0; }
  .user { left: 430px; top: 92px; width: 292px; background: rgba(111,185,255,.20); border: 1px solid rgba(111,185,255,.30); }
  .user .line { background: rgba(200,226,255,.75); }
  .bot { left: 12px; top: 206px; width: 280px; background: rgba(255,255,255,.07); border: 1px solid rgba(140,175,225,.22); }
  .bot .line { background: rgba(214,230,250,.55); }
  .composer { position: absolute; left: 12px; top: 306px; width: 722px; height: 112px; border-radius: 12px;
              border: 1px solid rgba(120,155,205,.24); background: rgba(10,18,30,.85); }
  .dockrow { position: absolute; left: 10px; top: 12px; width: 702px; height: 18px; border-radius: 8px;
             background: rgba(111,185,255,.18); border: 1px dashed rgba(111,185,255,.45); }
  .inputline { position: absolute; left: 10px; top: 40px; width: 702px; height: 58px; border-radius: 10px;
               background: rgba(143,198,255,.10); border: 1px solid rgba(120,155,205,.2); }
  .send { position: absolute; right: 10px; bottom: 10px; width: 42px; height: 22px; border-radius: 7px;
          background: rgba(111,185,255,.45); }
  .pin { position: absolute; width: 12px; height: 12px; border-radius: 50%; background: #7cc0ff;
         box-shadow: 0 0 0 4px rgba(124,192,255,.18), 0 0 16px rgba(124,192,255,.6); transform: translate(-50%,-50%); }
  .tag { position: absolute; transform: translate(-50%,-50%); font: 12px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace;
         color: #c7ddff; background: rgba(9,17,29,.94); border: 1px solid rgba(124,192,255,.35); border-radius: 7px;
         padding: 4px 8px; white-space: nowrap; }

  .files { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { font: 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: #cfe2ff; background: rgba(111,185,255,.10);
          border: 1px solid rgba(111,185,255,.28); border-radius: 999px; padding: 7px 11px; }
  .chip.dim { color: #93a9c6; background: rgba(255,255,255,.04); border-color: rgba(140,175,225,.18); }
</style>
<body>
  <div class="kicker">Fatiao skill</div>
  <h1>Plugin Authoring<span class="cn">插件编写指南</span></h1>
  <div class="sub">Everything the agent needs to build a pack: seats, tool kinds, capabilities,<br>
  the execution layer in both seats, agent hooks — and the verification path.<br>
  <b>教 agent 怎么写插件</b>：座位、工具类型、能力键、执行层、钩子与自检发布流程。</div>

  <div class="stats">
    ${STATS.map(([n, en, cn]) => `<div class="stat"><b>${n}</b><span>${en}</span><i>${cn}</i></div>`).join('')}
  </div>

  <div class="frame">
    <div class="rail">
      <div class="logo"></div>
      <div class="nav" style="top:64px;width:100px"></div>
      <div class="nav" style="top:88px;width:112px"></div>
      <div class="nav" style="top:112px;width:84px;background:rgba(143,198,255,.13)"></div>
      <div class="nav" style="top:136px;width:96px;background:rgba(143,198,255,.13)"></div>
      <div class="nav" style="top:160px;width:70px;background:rgba(143,198,255,.13)"></div>
      <div class="railchip"></div>
    </div>
    <div class="panel">
      <div class="bar"><div class="dot"></div><div class="who"></div></div>
      <div class="bubble user"><div class="line" style="width:250px"></div><div class="line" style="width:170px"></div></div>
      <div class="bubble bot"><div class="line" style="width:246px"></div><div class="line" style="width:208px"></div><div class="line" style="width:120px"></div></div>
      <div class="composer">
        <div class="dockrow"></div>
        <div class="inputline"></div>
        <div class="send"></div>
      </div>
    </div>
    ${PINS.map(
      (p) =>
        `<div class="pin" style="left:${p.x}px;top:${p.y}px"></div>` +
        `<div class="tag" style="left:${p.tx}px;top:${p.ty}px">${p.label}</div>`,
    ).join('')}
  </div>

  <div class="files">
    ${FILES.map((f) => `<span class="chip">${f}</span>`).join('')}
    <span class="chip dim">references/ · 6 guides</span>
  </div>
</body>`

if (!CHROME) {
  console.error('No Chrome/Edge/Chromium found; cannot screenshot the cover.')
  process.exit(1)
}

rmSync(WORK, { recursive: true, force: true })
mkdirSync(WORK, { recursive: true })
mkdirSync(OUT, { recursive: true })
writeFileSync(join(WORK, 'cover.html'), html)

execFileSync(
  CHROME,
  [
    '--headless',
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
