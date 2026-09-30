#!/usr/bin/env node
// workshopCover.mjs — render 1:1 (1080×1080) workshop covers for skill/plugin items.
//
// One shared pipeline (headless Chrome screenshot, same technique as
// desktopPetPreviews.mjs / pluginAuthoringPreview.mjs), one body per cover:
//
//   node apps/desktop/scripts/workshopCover.mjs write-a-skill
//   node apps/desktop/scripts/workshopCover.mjs tavern
//
// Output: apps/desktop/scripts/workshop-previews/<name>/preview.png

import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))

const CHROME = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].find((p) => existsSync(p))

const CSS = `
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
  .stat b { display: block; font-size: 25px; font-weight: 700; color: #8fc6ff; line-height: 1.2; }
  .stat span { font-size: 12px; color: #9fb4d0; }
  .stat i { display: block; font-style: normal; font-size: 11px; color: #7f95b3; }
  .patch { width: 936px; height: 460px; border-radius: 16px; border: 1px solid rgba(140,175,225,.28);
           background: linear-gradient(180deg, rgba(19,32,52,.96), rgba(11,19,32,.96));
           box-shadow: 0 28px 64px rgba(0,0,0,.45); position: relative; }
  .files { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { font: 12px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: #cfe2ff; background: rgba(111,185,255,.10);
          border: 1px solid rgba(111,185,255,.28); border-radius: 999px; padding: 7px 11px; }
  .chip.dim { color: #93a9c6; background: rgba(255,255,255,.04); border-color: rgba(140,175,225,.18); }
  /* ── write-a-skill: the anatomy of a SKILL.md ── */
  .doc { position: absolute; left: 26px; top: 26px; width: 588px; height: 408px; border-radius: 12px;
         background: rgba(9,16,27,.92); border: 1px solid rgba(120,155,205,.22); overflow: hidden; }
  .doc .titlebar { height: 34px; border-bottom: 1px solid rgba(120,155,205,.18); display: flex; align-items: center;
                   gap: 8px; padding: 0 12px; }
  .doc .dot { width: 9px; height: 9px; border-radius: 50%; background: rgba(143,198,255,.35); }
  .doc .fname { font: 13px/1 ui-monospace, SFMono-Regular, Menlo, monospace; color: #bcd6f7; margin-left: 4px; }
  .doc .gate { margin-left: auto; font: 11px/1 ui-monospace, Menlo, monospace; color: #8ff0b0;
               background: rgba(76,222,128,.12); border: 1px solid rgba(76,222,128,.4); border-radius: 6px; padding: 3px 7px; }
  .fm { padding: 12px 14px; border-bottom: 1px dashed rgba(120,155,205,.22); }
  .fm .row { font: 13px/1.9 ui-monospace, SFMono-Regular, Menlo, monospace; color: #9fb8d8; white-space: nowrap; }
  .fm .row b { color: #ffd479; font-weight: 600; }
  .fm .row em { color: #a6e3a1; font-style: normal; }
  .fm .bad { color: #ff9c9c; }
  .secs { padding: 12px 16px; display: flex; flex-direction: column; gap: 9px; }
  .sec { display: flex; align-items: center; gap: 10px; }
  .sec .n { width: 20px; height: 20px; border-radius: 6px; background: rgba(111,185,255,.16);
            border: 1px solid rgba(111,185,255,.3); color: #bcd8ff; font: 11px/20px ui-monospace, Menlo, monospace; text-align: center; }
  .sec .t { font-size: 15px; color: #dbe8fa; }
  .sec .h { font-size: 12px; color: #7f95b3; margin-left: auto; }
  .side { position: absolute; left: 640px; top: 26px; width: 270px; display: flex; flex-direction: column; gap: 10px; }
  .folder { border-radius: 11px; background: rgba(111,185,255,.08); border: 1px solid rgba(111,185,255,.22); padding: 10px 12px; }
  .folder b { display: block; font: 13px/1.4 ui-monospace, Menlo, monospace; color: #cfe2ff; }
  .folder span { font-size: 12px; color: #8fa6c4; }
  .arrow { position: absolute; left: 26px; top: 446px; font: 12px/1 ui-monospace, Menlo, monospace; color: #7f95b3; }
  /* ── tavern: card + chat + lore ── */
  .card { position: absolute; left: 26px; top: 26px; width: 292px; height: 408px; border-radius: 12px;
          background: rgba(9,16,27,.92); border: 1px solid rgba(120,155,205,.22); overflow: hidden; }
  .card .art { height: 168px; background: linear-gradient(160deg,#6b93d6 0%,#2b3f68 55%,#141d30 100%); position: relative; }
  .card .art .ring { position: absolute; left: 50%; top: 52%; width: 104px; height: 104px; margin: -52px 0 0 -52px;
                     border-radius: 50%; background: rgba(255,255,255,.16); border: 1px solid rgba(255,255,255,.28);
                     font-size: 40px; font-weight: 700; color: rgba(255,255,255,.82); text-align: center; line-height: 104px; }
  .card .body { padding: 12px 14px; }
  .card h3 { font-size: 20px; font-weight: 700; color: #eaf2ff; }
  .card .tags { display: flex; gap: 6px; margin-top: 8px; }
  .card .tag { font-size: 11px; color: #cfe2ff; background: rgba(111,185,255,.14); border: 1px solid rgba(111,185,255,.3);
               border-radius: 999px; padding: 3px 8px; }
  .card .quote { margin-top: 12px; font-size: 13px; line-height: 1.6; color: #a9bdd8; border-left: 2px solid rgba(111,185,255,.45); padding-left: 10px; }
  .chat { position: absolute; left: 338px; top: 26px; width: 572px; height: 408px; border-radius: 12px;
          background: rgba(12,21,35,.8); border: 1px solid rgba(120,155,205,.18); }
  .chat .bar { position: absolute; left: 12px; top: 12px; width: 548px; height: 30px; border-radius: 9px;
               background: rgba(143,198,255,.12); border: 1px solid rgba(120,155,205,.18); }
  .chat .bar .dot { position: absolute; left: 12px; top: 10px; width: 9px; height: 9px; border-radius: 50%; background: rgba(143,198,255,.4); }
  .chat .bar .who { position: absolute; left: 30px; top: 11px; width: 74px; height: 8px; border-radius: 4px; background: rgba(143,198,255,.5); }
  .bub { position: absolute; border-radius: 12px; padding: 12px 14px; }
  .bub .l { height: 9px; border-radius: 5px; margin-bottom: 8px; }
  .bub .l:last-child { margin-bottom: 0; }
  .bub.user { left: 250px; top: 78px; width: 310px; background: rgba(111,185,255,.20); border: 1px solid rgba(111,185,255,.3); }
  .bub.user .l { background: rgba(200,226,255,.75); }
  .bub.bot { left: 12px; top: 172px; width: 330px; background: rgba(255,255,255,.07); border: 1px solid rgba(140,175,225,.22); }
  .bub.bot .l { background: rgba(214,230,250,.55); }
  .bub.bot .name { font: 12px/1 ui-monospace, Menlo, monospace; color: #8fc6ff; margin-bottom: 8px; }
  .lore { position: absolute; left: 12px; top: 290px; width: 548px; height: 104px; border-radius: 11px;
          background: rgba(10,18,30,.85); border: 1px dashed rgba(111,185,255,.4); padding: 11px 13px; }
  .lore .h { font-size: 12px; color: #9fb4d0; margin-bottom: 8px; }
  .lore .row { display: flex; gap: 7px; flex-wrap: wrap; }
  .lore .k { font: 11px/1.5 ui-monospace, Menlo, monospace; color: #cfe2ff; background: rgba(111,185,255,.14);
             border: 1px solid rgba(111,185,255,.3); border-radius: 6px; padding: 3px 7px; }
  .lore .k i { font-style: normal; color: #7f95b3; }
  /* ── cf-publish: the address field and one row per published tunnel ── */
  .panel { position: absolute; left: 26px; top: 26px; width: 884px; height: 408px; border-radius: 12px;
           background: rgba(9,16,27,.92); border: 1px solid rgba(120,155,205,.22); padding: 18px 20px; }
  .field { display: flex; gap: 10px; align-items: center; }
  .field .input { flex: 1; height: 40px; border-radius: 9px; background: rgba(255,255,255,.06);
                  border: 1px solid rgba(140,175,225,.25); font: 14px/40px ui-monospace, Menlo, monospace;
                  color: #dbe8fa; padding: 0 13px; }
  .field .go { height: 40px; border-radius: 9px; background: #f6821f; color: #1a1006; font-weight: 700;
               font-size: 14px; padding: 0 17px; line-height: 40px; }
  .prow { margin-top: 13px; display: flex; align-items: center; gap: 10px; border-radius: 11px;
          background: rgba(255,255,255,.04); border: 1px solid rgba(140,175,225,.18); padding: 11px 13px; }
  .pill { font-size: 11px; border-radius: 999px; padding: 3px 9px; }
  .pill.live { color: #0f2b16; background: #6ee7a0; }
  .pill.wait { color: #3a2a06; background: #ffd479; }
  .url { font: 14px ui-monospace, Menlo, monospace; color: #bfe3ff; }
  .target { font-size: 12px; color: #8fa6c4; margin-left: auto; }
  .act { font-size: 12px; color: #dbe8fa; background: rgba(255,255,255,.06);
         border: 1px solid rgba(140,175,225,.22); border-radius: 7px; padding: 5px 9px; }
  .act.stop { color: #ffc9c9; border-color: rgba(255,150,150,.35); }
  /* ── cloudflare-deploy: the wrangler session and the page it produced ── */
  .term { position: absolute; left: 26px; top: 26px; width: 588px; height: 408px; border-radius: 12px;
          background: rgba(9,16,27,.94); border: 1px solid rgba(120,155,205,.22); padding: 14px 16px;
          font: 13px/1.9 ui-monospace, Menlo, monospace; color: #cfe2ff; }
  .term .k { color: #f6821f; } .term .g { color: #8ff0b0; } .term .d { color: #7f95b3; }
  .term .hl { background: rgba(246,130,31,.16); border-radius: 4px; padding: 0 4px; }
  .site { position: absolute; left: 640px; top: 26px; width: 270px; height: 408px; border-radius: 12px;
          background: rgba(12,21,35,.85); border: 1px solid rgba(120,155,205,.18); padding: 14px; }
  .site .bar { height: 28px; border-radius: 8px; background: rgba(255,255,255,.06);
               border: 1px solid rgba(140,175,225,.2); font: 11px/28px ui-monospace, Menlo, monospace;
               color: #9fb8d8; padding: 0 10px; }
  .site .hero { margin-top: 13px; height: 96px; border-radius: 10px;
                background: linear-gradient(150deg, rgba(246,130,31,.40), rgba(140,175,225,.14)); }
  .site .l { height: 9px; border-radius: 5px; background: rgba(214,230,250,.32); margin-top: 11px; }
`


const COVERS = {
  'write-a-skill': {
    kicker: 'Fatiao skill',
    h1: 'Write a Skill',
    cn: '技能编写指南',
    sub: [
      'A skill is instructions for the model, loaded by name when its description matches the task.',
      '<b>The frontmatter is a hard gate</b> — break the YAML and the skill vanishes silently.',
      '<b>技能是写给模型看的说明书</b>：frontmatter 是硬门，description 就是触发器。',
    ],
    stats: [
      ['1', 'hard gate', 'frontmatter 硬门'],
      ['1024', 'chars · description', '描述上限'],
      ['2', 'load trees', '加载目录'],
      ['md · csv · html', 'deliverables', '交付格式'],
    ],
    patch: `
      <div class="doc">
        <div class="titlebar"><span class="dot"></span><span class="fname">SKILL.md</span><span class="gate">strict YAML ✓</span></div>
        <div class="fm">
          <div class="row"><b>name:</b> <em>my-skill</em> <span class="bad">← must equal the folder</span></div>
          <div class="row"><b>description:</b> One line … <em>Use when</em> &lt;triggers&gt;. Not for &lt;X&gt;.</div>
          <div class="row bad">description: keynote / "pitch deck"   ✗</div>
          <div class="row bad">plain scalar closes early → the skill is dropped silently</div>
        </div>
        <div class="secs">
          <div class="sec"><span class="n">1</span><span class="t">When to use / when not to</span><span class="h">boundary</span></div>
          <div class="sec"><span class="n">2</span><span class="t">Procedure — numbered, concrete</span><span class="h">body</span></div>
          <div class="sec"><span class="n">3</span><span class="t">Pitfalls — what broke last time</span><span class="h">body</span></div>
          <div class="sec"><span class="n">4</span><span class="t">Verification — how you know it worked</span><span class="h">tests/</span></div>
        </div>
      </div>
      <div class="side">
        <div class="folder"><b>references/</b><span>detail, read on demand</span></div>
        <div class="folder"><b>scripts/</b><span>deterministic steps</span></div>
        <div class="folder"><b>tests/</b><span>picked up by run-selfchecks</span></div>
        <div class="folder"><b>description</b><span>the only thing the model sees first</span></div>
      </div>
      <div class="arrow">skillFrontmatter.selfcheck.mjs → 45 skills, 227 assertions</div>`,
    files: ['SKILL.md', 'references/fatiao-conventions.md', 'skill_author', 'FACTORY_SKILLS', 'catalog.json', 'workshop item'],
  },
  tavern: {
    kicker: 'Fatiao plugin',
    h1: 'Tavern',
    cn: '酒馆',
    sub: [
      'Import SillyTavern character cards and world books, bind one to a conversation, and the chat runs in character.',
      'Cards (PNG / JSON / charx), world books with depth injection, groups — the app\'s own chat stays the surface.',
      '<b>导入 SillyTavern 角色卡与世界书</b>，绑到某个会话，之后这个会话就按卡的设定说话。',
    ],
    stats: [
      ['3', 'card formats', 'PNG · JSON · charx'],
      ['24', 'UI seats used', '座位'],
      ['@depth', 'world info', '深度注入'],
      ['groups', 'multi-character', '群聊同台'],
    ],
    patch: `
      <div class="card">
        <div class="art"><div class="ring">林</div></div>
        <div class="body">
          <h3>林小满</h3>
          <div class="tags"><span class="tag">日常</span><span class="tag">咖啡馆</span><span class="tag">猫系</span></div>
          <div class="quote">"……这个点还醒着？坐吧。手冲还是酒，二选一。"</div>
        </div>
      </div>
      <div class="chat">
        <div class="bar"><div class="dot"></div><div class="who"></div></div>
        <div class="bub user"><div class="l" style="width:280px"></div><div class="l" style="width:196px"></div></div>
        <div class="bub bot"><div class="name">**林小满:**</div><div class="l" style="width:296px"></div><div class="l" style="width:238px"></div><div class="l" style="width:150px"></div></div>
        <div class="lore">
          <div class="h">world book · 夜航船·设定</div>
          <div class="row">
            <span class="k">常驻 <i>order 10</i></span>
            <span class="k">雨 / 下雨 / 雨夜 <i>keyword</i></span>
            <span class="k">铃 + 响 <i>secondary</i></span>
            <span class="k">@depth 0 <i>system</i></span>
          </div>
        </div>
      </div>`,
    files: ['plugin.json', 'backend.js', 'tools.json', 'ui/client.js', 'world book', 'character card'],
  },
  'cf-publish': {
    accent: '#f6821f',
    kicker: 'Fatiao plugin',
    h1: 'Cloudflare Publish',
    cn: 'Cloudflare 发布',
    sub: [
      'Type an address — a local port, an IP:port, or a full URL — and get a temporary https link anyone can open.',
      '<b>No account, no credentials.</b> Several addresses publish at once, each on its own quick tunnel.',
      '<b>手动填地址就能发到公网</b>：本机端口、IP:端口或完整地址都行；最多 5 个同时发布，各自一条隧道。',
    ],
    stats: [
      ['5', 'addresses at once', '并发地址'],
      ['0', 'credentials', '零凭据'],
      ['1', 'link per address', '一条隧道一个链接'],
      ['https', '*.trycloudflare.com', '临时地址'],
    ],
    patch: `
      <div class="panel">
        <div class="field">
          <span class="input">192.168.1.5:8080 &nbsp;<span style="color:#7f95b3">· 3000 · http://127.0.0.1:5173</span></span>
          <span class="go">发布</span>
        </div>
        <div class="prow">
          <span class="pill live">已发布</span>
          <span class="url">https://quiet-river-9f2.trycloudflare.com</span>
          <span class="target">192.168.1.5:8080</span>
          <span class="act">复制</span><span class="act">打开</span><span class="act stop">停止</span>
        </div>
        <div class="prow">
          <span class="pill live">已发布</span>
          <span class="url">https://amber-lab-4c1.trycloudflare.com</span>
          <span class="target">127.0.0.1:3000</span>
          <span class="act">复制</span><span class="act">打开</span><span class="act stop">停止</span>
        </div>
        <div class="prow">
          <span class="pill wait">接通中</span>
          <span class="url">https://slow-harbor-7d3.trycloudflare.com</span>
          <span class="target">127.0.0.1:5173</span>
          <span class="act">复制</span><span class="act">打开</span><span class="act stop">停止</span>
        </div>
        <div class="field" style="margin-top:15px">
          <span class="input" style="color:#7f95b3">再发一个地址…</span>
          <span class="go" style="background:rgba(246,130,31,.25);color:#ffd9b0">发布</span>
        </div>
      </div>`,
    files: ['plugin.json', 'backend.js', 'tools.json', 'ui/client.js', 'cloudflared · bundled', 'trycloudflare.com'],
  },
  'cloudflare-deploy': {
    accent: '#f6821f',
    kicker: 'Fatiao skill',
    h1: 'Cloudflare Deploy',
    cn: 'Cloudflare 部署',
    sub: [
      'Put a folder on the public internet: <b>wrangler deploy --temporary</b> first — no account, no keys.',
      'It prints a live URL and a <b>60-minute claim link</b>; <b>wrangler login</b> when it has to be permanent.',
      '<b>先零凭据上线，再认领到自己的账号</b>：临时地址立即可用，60 分钟内可认领为长期站点。',
    ],
    stats: [
      ['2', 'paths', '两条路径'],
      ['0', 'keys to start', '开箱免密钥'],
      ['60min', 'claim window', '认领窗口'],
      ['pages · workers', 'targets', '两种目标'],
    ],
    patch: `
      <div class="term">
        <div><span class="d">$</span> wrangler deploy <span class="k">--temporary</span></div>
        <div><span class="d">→</span> Uploading <span class="g">42 files</span> (1.8 MiB)</div>
        <div><span class="d">→</span> Compiled Worker, 3 modules</div>
        <div><span class="g">✔</span> Deployed to <span class="hl">https://lucky-pine-2f8.pages.dev</span></div>
        <div>&nbsp;</div>
        <div><span class="d">claim it within 60 minutes:</span></div>
        <div><span class="hl">https://dash.cloudflare.com/claim?token=…</span></div>
        <div>&nbsp;</div>
        <div><span class="d">permanent instead?</span></div>
        <div><span class="d">$</span> wrangler login &amp;&amp; wrangler deploy</div>
        <div><span class="g">✔</span> claimed to your own account</div>
      </div>
      <div class="site">
        <div class="bar">lucky-pine-2f8.pages.dev</div>
        <div class="hero"></div>
        <div class="l" style="width:212px"></div>
        <div class="l" style="width:170px"></div>
        <div class="l" style="width:120px"></div>
        <div class="bar" style="margin-top:16px">https + CDN + TLS ✓</div>
      </div>`,
    files: ['SKILL.md', 'wrangler deploy', 'wrangler login', 'pages', 'workers.dev', 'claim link'],
  },
}

const name = process.argv[2]
const cover = COVERS[name]
if (!name || !cover) {
  console.error(`usage: node apps/desktop/scripts/workshopCover.mjs <${Object.keys(COVERS).join('|')}>`)
  process.exit(1)
}
if (!CHROME) {
  console.error('No Chrome/Edge/Chromium found; cannot screenshot the cover.')
  process.exit(1)
}

const accent = cover.accent
  ? `<style>
      body { background: radial-gradient(120% 130% at 50% -10%, #43230f 0%, #1c1410 45%, #0a0705 100%); }
      .kicker { color: ${cover.accent}; }
      h1 .cn { color: ${cover.accent}; }
      .stat { background: ${cover.accent}1f; border-color: ${cover.accent}55; }
      .stat b { color: ${cover.accent}; }
      .chip { border-color: ${cover.accent}66; color: #ffe3cc; }
    </style>`
  : ''
const html = `<!doctype html><meta charset="utf-8"><style>${CSS}</style>${accent}
<body>
  <div class="kicker">${cover.kicker}</div>
  <h1>${cover.h1}<span class="cn">${cover.cn}</span></h1>
  <div class="sub">${cover.sub.slice(0, 2).join('<br>')}<br>${cover.sub[2] ?? ''}</div>
  <div class="stats">
    ${cover.stats.map(([n, en, cn]) => `<div class="stat"><b>${n}</b><span>${en}</span><i>${cn}</i></div>`).join('')}
  </div>
  <div class="patch">${cover.patch}</div>
  <div class="files">${cover.files.map((f) => `<span class="chip">${f}</span>`).join('')}</div>
</body>`

const OUT = join(HERE, 'workshop-previews', name)
const WORK = join(tmpdir(), `fatiao-cover-${name}`)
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
