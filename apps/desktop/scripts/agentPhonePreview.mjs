#!/usr/bin/env node
// agentPhonePreview.mjs — generate the 1:1 workshop cover (1080×1080 = Steam preview size)
// for the `agent-phone` plugin.
//
// Same technique as pluginAuthoringPreview.mjs / desktopPetPreviews.mjs: draw it as HTML and
// screenshot it with headless Chrome. The frame is a miniature of the plugin's own page — the
// number row, the record rows (timestamp + cost + in/out on line 1, our number → peer + upstream
// status on line 2) and a phone mock with a verification-code conversation — so the cover shows the
// product rather than describing it.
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

const STATS = [
  ['2', 'actions', '发短信 · 打电话'],
  ['17', 'voice locales', '中文 · English · 日本語'],
  ['46', 'voices', '音色可选'],
  ['30', 'days of history', '刷新自动回填'],
]

const CHIPS = ['backend.js', 'tools.json', 'ui/client.js', 'providers/twilio.js', 'locales.json']

// Record rows exactly as the page renders them: line 1 = when + cost + in/out, line 2 = route + status.
const ROWS = [
  { when: '10/1/2026, 9:37 PM', cost: '费用 0.0075 美元', dir: '发', dirClass: 'out', route: '+181****6701 → +150****3691', status: 'delivered' },
  { when: '10/1/2026, 8:21 PM', cost: '费用 0.0075 美元', dir: '收', dirClass: 'in', route: '+150****3691 → +181****6701', status: 'received', unread: true },
  { when: '10/1/2026, 7:02 PM', cost: '费用 0.0085 美元', dir: '发', dirClass: 'out', route: '+181****6701 → +150****3691', status: 'completed · 时长 42s' },
  { when: '9/30/2026, 6:40 PM', cost: '费用 0.0075 美元', dir: '收', dirClass: 'in', route: '+150****3691 → +181****6701', status: 'received' },
]

const html = `<!doctype html><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1080px; height: 1080px; overflow: hidden; padding: 52px 72px 46px;
    background: radial-gradient(120% 130% at 50% -10%, #1d3a63 0%, #0d1a2c 45%, #070d16 100%);
    font-family: -apple-system, "PingFang SC", "Noto Sans CJK SC", "Helvetica Neue", sans-serif;
    color: #eaf2ff; display: flex; flex-direction: column; justify-content: space-between;
  }
  .kicker { font-size: 16px; letter-spacing: .32em; text-transform: uppercase; color: #6aa9ff; }
  h1 { font-size: 54px; font-weight: 700; letter-spacing: -.02em; margin-top: -6px; }
  h1 .cn { color: #6fb9ff; font-weight: 600; font-size: 38px; margin-left: 14px; letter-spacing: 0; }
  .sub { font-size: 17px; line-height: 1.55; color: #a9bdd8; }
  .sub b { color: #dce8fa; font-weight: 600; }
  .stats { display: flex; gap: 12px; }
  .stat { flex: 1; background: rgba(111,185,255,.09); border: 1px solid rgba(111,185,255,.22);
          border-radius: 11px; padding: 9px 13px; }
  .stat b { display: block; font-size: 26px; font-weight: 700; color: #8fc6ff; line-height: 1.15; }
  .stat span { font-size: 12px; color: #9fb4d0; }
  .stat i { display: block; font-style: normal; font-size: 11px; color: #7f95b3; }

  /* ── the plugin page, in miniature ── */
  .frame { position: relative; width: 936px; height: 476px; border-radius: 16px;
           border: 1px solid rgba(140,175,225,.28);
           background: linear-gradient(180deg, rgba(19,32,52,.96), rgba(11,19,32,.96));
           box-shadow: 0 28px 64px rgba(0,0,0,.45); padding: 16px; display: flex; gap: 14px; }
  .left { width: 540px; display: flex; flex-direction: column; gap: 10px; }
  .right { flex: 1; display: flex; flex-direction: column; gap: 10px; }
  .head { display: flex; align-items: center; gap: 8px; }
  .title { font-size: 15px; font-weight: 600; color: #eaf2ff; }
  .spacer { flex: 1; }
  .iconbtn { width: 26px; height: 26px; border-radius: 8px; border: 1px solid rgba(124,192,255,.35);
             background: rgba(111,185,255,.12); display: flex; align-items: center; justify-content: center;
             font-size: 13px; }
  .tabon { font-size: 12px; color: #8fc6ff; border-bottom: 2px solid #6fb9ff; padding: 2px 4px 4px; }
  .taboff { font-size: 12px; color: #7f95b3; padding: 2px 4px 4px; }
  .numrow { display: flex; align-items: center; gap: 7px; padding: 7px 9px; border-radius: 9px;
            background: rgba(111,185,255,.08); border: 1px solid rgba(124,192,255,.22);
            font-size: 12.5px; color: #dce8fa; }
  .tag { font-size: 10px; padding: 1px 6px; border-radius: 5px; border: 1px solid transparent; }
  .tag.ok { color: #86e6b0; background: rgba(60,200,130,.14); border-color: rgba(60,200,130,.35); }
  .tag.def { color: #9cc6ff; background: rgba(111,185,255,.14); border-color: rgba(111,185,255,.35); }
  .tag.sms { color: #9cc6ff; background: rgba(111,185,255,.12); border-color: rgba(111,185,255,.3); }
  .rows { display: flex; flex-direction: column; gap: 7px; }
  .row { padding: 7px 9px; border-radius: 9px; background: rgba(255,255,255,.035);
         border: 1px solid rgba(120,155,205,.16); }
  .l1 { display: flex; align-items: center; gap: 7px; font-size: 11.5px; color: #9fb4d0; }
  .l1 .cost { color: #9fb4d0; }
  .l2 { display: flex; align-items: center; gap: 7px; font-size: 12.5px; color: #e2ecfa; margin-top: 3px; }
  .l2 .st { font-size: 11px; color: #7f95b3; }
  .dir { font-size: 10px; padding: 1px 6px; border-radius: 5px; }
  .dir.out { color: #9cc6ff; background: rgba(111,185,255,.16); border: 1px solid rgba(111,185,255,.38); }
  .dir.in { color: #86e6b0; background: rgba(60,200,130,.14); border: 1px solid rgba(60,200,130,.38); }
  .unread { width: 6px; height: 6px; border-radius: 50%; background: #ff6b6b; }
  .backfill { font-size: 11px; color: #7f95b3; }

  .phone { flex: 1; border-radius: 22px; border: 1px solid rgba(140,175,225,.3);
           background: linear-gradient(180deg, rgba(24,40,64,.98), rgba(12,20,34,.98));
           padding: 12px; display: flex; flex-direction: column; gap: 9px; position: relative; }
  .notch { position: absolute; left: 50%; top: 7px; transform: translateX(-50%);
           width: 54px; height: 5px; border-radius: 3px; background: rgba(143,198,255,.28); }
  .phead { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 8px;
           padding-right: 4px; font-size: 12px; color: #cfe2ff; }
  .phead .who { flex: 1 1 auto; min-width: 0; }
  .bubble { border-radius: 11px; padding: 8px 10px; font-size: 12px; line-height: 1.45; max-width: 88%; }
  .in-b { background: rgba(255,255,255,.07); border: 1px solid rgba(140,175,225,.24); color: #dbe7f8; }
  .out-b { margin-left: auto; background: rgba(111,185,255,.22); border: 1px solid rgba(111,185,255,.4); color: #eaf2ff; }
  .code { font: 13px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace; color: #bfe0ff; letter-spacing: .06em; }
  .conv { flex: 1; display: flex; flex-direction: column; gap: 9px; justify-content: center; }
  .callrow { display: flex; align-items: center; gap: 7px; padding: 7px 9px; border-radius: 10px;
             background: rgba(255,255,255,.04); border: 1px solid rgba(120,155,205,.18);
             font-size: 11.5px; color: #cfe2ff; }
  .callbar { margin-top: auto; display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 11px;
             background: rgba(60,200,130,.12); border: 1px solid rgba(60,200,130,.32);
             font-size: 12px; color: #b9f0d3; }
  .rec { width: 7px; height: 7px; border-radius: 50%; background: #ff6b6b; }

  .files { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { font: 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: #cfe2ff; background: rgba(111,185,255,.10);
          border: 1px solid rgba(111,185,255,.28); border-radius: 999px; padding: 7px 11px; }
  .chip.dim { color: #93a9c6; background: rgba(255,255,255,.04); border-color: rgba(140,175,225,.18); }
</style>
<body>
  <div class="kicker">Fatiao plugin</div>
  <h1>Phone Number<span class="cn">手机号</span></h1>
  <div class="sub">Send and receive SMS and place calls from your own numbers (Twilio) — several of them at once.<br>
  Verification codes, spoken announcements, click-to-connect calls, recordings.<br>
  <b>用自己的手机号收发短信、打电话</b>：多号码、等验证码、语音播报、回铃转接、通话录音，记录里连费用都列出来。</div>

  <div class="stats">
    ${STATS.map(([n, en, cn]) => `<div class="stat"><b>${n}</b><span>${en}</span><i>${cn}</i></div>`).join('')}
  </div>

  <div class="frame">
    <div class="left">
      <div class="head">
        <span class="title">手机号</span>
        <span class="tabon">短信</span>
        <span class="taboff">通话</span>
        <span class="spacer"></span>
        <span class="iconbtn">↻</span>
      </div>
      <div class="numrow">
        <span>+1 (814) 526-6701</span>
        <span class="tag ok">已启用</span>
        <span class="tag def">默认</span>
        <span class="tag sms">短信</span>
        <span class="spacer"></span>
        <span class="iconbtn" style="width:22px;height:22px">✎</span>
        <span class="iconbtn" style="width:22px;height:22px">⋯</span>
      </div>
      <div class="rows">
        ${ROWS.map(
          (r) => `<div class="row">
          <div class="l1"><span>${r.when}</span><span class="cost">${r.cost}</span>
            <span class="dir ${r.dirClass}">${r.dir}</span>${r.unread ? '<span class="unread"></span>' : ''}</div>
          <div class="l2"><span>${r.route}</span><span class="st">${r.status}</span></div>
        </div>`,
        ).join('')}
      </div>
      <div class="backfill">已回填到 9/1/2026 · 目标 30 天</div>
    </div>

    <div class="right">
      <div class="phone">
        <div class="notch"></div>
        <div class="phead"><span>💬</span><span class="who">+150****3691</span><span class="tag sms">等验证码</span></div>
        <div class="conv">
          <div class="bubble out-b">Your code is <span class="code">391027</span>. It expires in 10 minutes.</div>
          <div class="bubble in-b">391027 ← <span style="color:#9fb4d0">刚收到</span></div>
          <div class="bubble out-b">🔊 语音播报：Your order 4821 has shipped.</div>
          <div class="bubble in-b">收到，谢谢 🙏</div>
        </div>
        <div class="callrow"><span>📞</span><span>打给 +150****3691</span><span class="spacer"></span><span class="tag ok">录音 12s</span></div>
        <div class="callbar"><span class="rec"></span><span>📞 通话中 0:42 · 录音中</span></div>
      </div>
    </div>
  </div>

  <div class="files">
    ${CHIPS.map((f) => `<span class="chip">${f}</span>`).join('')}
    <span class="chip dim">Twilio REST · TwiML · 零公网</span>
  </div>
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
