// uiE2e.selfcheck.mjs — the REAL v7 flow end to end.
//
// Unlike uiDom.selfcheck.mjs (real React/antd + a PORT A stub), this drives the
// real ui/client.js in headless Chrome against the REAL pack backend
// (backend.js from a temp copy), with the REAL feishu adapter and only its
// documented test seams injected (http.js#setTransportForTest +
// lark.js#setWsFactoryForTest/#setSleepForTest). Nothing else is faked: the
// agents/bindings/onboarding/session stores, channelset, registry discovery,
// the scan-to-create pairing state machine, the inbound → agentRun → session
// context path and the extension run appendix are all production code.
//
// One scripted run (the browser half, then the node half on the same state):
//   1. list with no agents (no empty-state block) → 创建智能体 → the modal lists
//      the channels; NO channel is greyed (微信/Signal are multi-BOT channels now
//      — 多账号 = 多 bot, so a channel is a plain chooser, never an owned slot).
//   2. pick 飞书 → scan (QR) through the fake platform → the channel reports
//      ready → agentCreateWithChannel runs once, naming the agent 飞书 agent
//      with persona empty + reuse on, bound to the bot the scan produced; the
//      modal shows the success line, the QR is gone, 完成 closes it and the
//      list shows the agent (the page never navigates to the edit view).
//   3. row click → edit: 过程消息 is an antd Select; 移除渠道 only now that the
//      channel holds the scan's credentials (the create panel never shows it);
//      ← 返回 goes back to the list.
//   4. reopen the modal, pick 飞书, dismiss while the scan is still pending →
//      nothing created/bound, the backend pairing is cancelled (otherwise a
//      completing scan would silently mint a bot record after the dismissal).
//   5. 微信 — 多账号 = 多 bot, the SAME SHAPE as a single-account channel:
//        5a. the create flow offers ONLY 「配对一个新账号」 (微信扫码登录): no list
//            of existing accounts, no 选用/adopt list, no 添加账号; on ready the
//            agent is created once, bound to the account the scan produced, and
//            the channel holds exactly that ONE record.
//        5b. the agent's channel renders ONLY its own bot: a live account shows the
//            connected row (its own accountId, 已连接, exactly one 移除渠道) and no
//            pool surface / no other record; the pairing panel with its per-bot
//            switch / 重连 / clear / folded 高级 is asserted in uiDom.selfcheck
//            (a paired 微信 bot always reads connected here, so that panel is not
//            reachable through the real adapter).
//        5c. cancelling mid-create (footer 取消 while the login is pending) leaves
//            NO unowned record on the channel — the flow clears the draft it made.
//        5d. TRANSFER: a second agent pairs the SAME account identity → exactly
//            one wechat binding exists and it belongs to the NEW agent; the old
//            agent is left without the channel (未绑定渠道 / offline).
//        5e. deleting an agent clears its wechat bot record + its credential dir.
//   6. three inbound messages from the bound peer through the real registry run
//      path: the run appendix asks EXACTLY ONE question per turn (name, then
//      identity, then reuse with the 全局技能 wording); steps 1/3 carry numbered
//      options + the digit→value mapping (answers are recorded through the
//      agent-update tool as resolved values; an empty identity counts), step 2
//      carries NO list (the model invents the options and polishes the answer),
//      and after the third the appendix is gone and the record is done.
//   6b. the same path driven by BARE DIGITS: a model stand-in reads the appendix
//      it was handed and resolves the name/reuse digits (defaults; 阿发 + reuse
//      off), stores the polished identity itself for step 2 (no pack table), and
//      an out-of-range 9 re-asks and records nothing — asserting the RECORDED
//      values, not the reply text.
//   6c. the REPORTED v12 sequence as one scripted run: the modal-created agent
//      takes three onboarding turns and then a fourth message IMMEDIATELY after
//      the reuse flip (which changes the run skill set). A fake agent seat runs
//      the REAL appendix/tool/hooks chain; the contract is observable — every
//      run settles ok, exactly one reply per turn reaches the peer, and the
//      处理失败（cancelled） failure path never fires.
//   7. no proactive send ever hit the fake platform BEFORE any inbound run
//      (zero /im/v1/messages requests; after 6c every send is a run reply).
//
// SESSION TITLES (this lane's addition): the same run is asserted to drive the
// REAL titler through the REAL host port — the feishu inbound materializes the
// conversation (#1) and the fake agent seat settles it (#3), so `setSessionTitle`
// must carry `<agent name> · <channel label>` (飞书 agent · 飞书); after the real
// rename (`agentsUpdate`) the very next title write must read the NEW name and go
// to EVERY known conversation of that agent (#2). The host port is a live stub
// (the desktop host's `sessionTitle.ts` owns the store write), so the assertion
// is on the port the task list row ultimately renders from.
//
// No Chrome / no node_modules UMD builds → loud SKIP, exit 0.
//
// Run: node apps/desktop/resources/plugins/agent-bot/uiE2e.selfcheck.mjs

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packRoot = here

// ── environment gates (SKIP, never fail, when the browser cannot run) ──

function findRepoRoot(start) {
  let dir = start
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, 'node_modules/react/umd/react.development.js'))) return dir
    const up = resolve(dir, '..')
    if (up === dir) break
    dir = up
  }
  return null
}
function skip(reason) {
  console.log(`SKIP uiE2e.selfcheck: ${reason}`)
  process.exit(0)
}
function chromePath() {
  if (process.env.FATIAO_CHROME && existsSync(process.env.FATIAO_CHROME)) return process.env.FATIAO_CHROME
  const candidates =
    process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']
  for (const c of candidates) if (c.includes('/') ? existsSync(c) : true) return c
  return null
}

const repoRoot = findRepoRoot(here)
if (!repoRoot) skip('no node_modules with the React/antd UMD builds above the pack')
const chrome = chromePath()
if (!chrome) skip('no Chrome/Chromium found (set FATIAO_CHROME)')
const ASSETS = {
  '/react.js': join(repoRoot, 'node_modules/react/umd/react.development.js'),
  '/react-dom.js': join(repoRoot, 'node_modules/react-dom/umd/react-dom.development.js'),
  '/antd.js': join(repoRoot, 'node_modules/antd/dist/antd.min.js'),
  '/dayjs.js': join(repoRoot, 'node_modules/dayjs/dayjs.min.js'),
}
for (const [route, file] of Object.entries(ASSETS)) {
  if (!existsSync(file)) skip(`missing UMD asset ${route} (${file})`)
}

// ── async check runner ──

let pass = 0
let fail = 0
const checks = []
const check = (name, fn) => checks.push({ name, fn })
async function runChecks() {
  for (const c of checks) {
    try {
      await c.fn()
      pass++
      console.log(`ok - ${c.name}`)
    } catch (e) {
      fail++
      console.error(`FAIL - ${c.name}: ${e && e.message ? e.message : e}`)
    }
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(25)
  }
}

// ── temp pack copy + dataRoot (never write into the repo pack) ──

const sandbox = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-e2e-'))
const packDir = join(sandbox, 'agent-bot')
const dataRoot = join(sandbox, 'dataRoot')
mkdirSync(join(dataRoot, 'agent'), { recursive: true })
cpSync(packRoot, packDir, {
  recursive: true,
  filter: (src) => !src.includes('node_modules') && !src.includes(join(packRoot, 'data')),
})
rmSync(join(packDir, 'data'), { recursive: true, force: true })

// The seams live in the COPY so the backend's own discovery imports the exact
// same module instances (the real adapters, fake platform underneath).
const { setTransportForTest } = await import(pathToFileURL(join(packDir, 'channels', 'feishu', 'http.js')).href)
const { setTransportForTest: setWxTransport } = await import(pathToFileURL(join(packDir, 'channels', 'wechat', 'http.js')).href)
const { setWsFactoryForTest, setSleepForTest } = await import(pathToFileURL(join(packDir, 'channels', 'feishu', 'lark.js')).href)
const { decodeFrame, encodeFrame, headerValue, HEADER_TYPE, HEADER_MESSAGE_ID } = await import(pathToFileURL(join(packDir, 'channels', 'feishu', 'proto.js')).href)
const backend = await import(pathToFileURL(join(packDir, 'backend.js')).href)
const onboardingMod = await import(pathToFileURL(join(packDir, 'onboarding.js')).href)
const agentsMod = await import(pathToFileURL(join(packDir, 'agents.js')).href)
const bindingsMod = await import(pathToFileURL(join(packDir, 'bindings.js')).href)
const { readSessionContext } = await import(pathToFileURL(join(packDir, 'sessionmap-core.js')).href)

// ── fake feishu platform (the pack's documented transport seam) ──

const platform = {
  requests: [],
  sends: [],
  pollCount: 0,
  pairMode: 'success', // 'success' | 'hold'
  openId: 'ou_owner_e2e',
}

const jsonRes = (obj, status = 200) => ({
  status,
  ok: status < 400,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify(obj)),
})

setTransportForTest(async (req) => {
  const url = new URL(req.url)
  const path = url.pathname
  platform.requests.push({ method: req.method, path })
  if (path === '/callback/ws/endpoint') {
    const body = JSON.parse(String(req.body))
    return jsonRes({
      code: 0,
      msg: 'ok',
      data: {
        URL: `wss://ws.test/connect?device_id=${body.AppID}&service_id=4242`,
        ClientConfig: { ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0, PingInterval: 60 },
      },
    })
  }
  if (path === '/open-apis/auth/v3/tenant_access_token/internal') {
    const body = JSON.parse(String(req.body))
    return jsonRes({ code: 0, msg: 'ok', tenant_access_token: `token-${body.app_id}`, expire: 3600 })
  }
  if (path === '/open-apis/bot/v3/info') {
    return jsonRes({ code: 0, msg: 'ok', bot: { app_name: 'E2E Bot', open_id: 'ou_bot_e2e', activate_status: 2 } })
  }
  if (path === '/open-apis/im/v1/messages') {
    // Any send landing here is a PROACTIVE send (no inbound ever ran before the
    // onboarding steps drive one) — recorded so the assertion can prove zero.
    platform.sends.push({ path, body: String(req.body).slice(0, 200) })
    return jsonRes({ code: 0, msg: 'ok', data: { message_id: `om_sent_${platform.sends.length}` } })
  }
  if (path === '/oauth/v1/app/registration') {
    const params = new URLSearchParams(String(req.body))
    if (params.get('action') === 'begin') {
      return jsonRes({
        device_code: 'dc_e2e',
        user_code: 'UC-E2E',
        interval: 1,
        expire_in: 600,
        verification_uri_complete: 'https://open.feishu.cn/page/cli?user_code=UC-E2E',
      })
    }
    platform.pollCount++
    if (platform.pairMode === 'hold' || platform.pollCount < 2) return jsonRes({ error: 'authorization_pending' })
    return jsonRes({
      client_id: 'cli_e2e',
      client_secret: 'secret_e2e',
      user_info: { tenant_brand: 'feishu', open_id: platform.openId },
    })
  }
  return jsonRes({ code: 404, msg: 'not found' }, 404)
})

// ── fake iLink (wechat) platform — the pack's documented transport seam ──
//
// WeChat is a multi-BOT channel now (多账号 = 多 bot): each agent owns at most
// one account and the UI only shows its own. This fake keeps the pairing
// hermetic and fast: a QR is confirmed on the first poll status with a
// token/accountId derived from the QR id, so consecutive scans can pair
// DISTINCT identities — or the SAME one when accountIdOverride is armed (the
// transfer scenario), and held in 'wait' (hold) so a cancel can land mid-login.
const wxPlatform = { requests: [], qrSeq: 0, hold: false, accountIdOverride: '' }
const wxJson = (obj, status = 200) => ({
  status,
  ok: status < 400,
  headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify(obj)),
})
setWxTransport(async (req) => {
  const url = new URL(req.url)
  const path = url.pathname
  wxPlatform.requests.push(path)
  if (path === '/ilink/bot/get_bot_qrcode') {
    const n = ++wxPlatform.qrSeq
    return wxJson({ ret: 0, qrcode: `wxqr${n}`, qrcode_img_content: `WXQR-CONTENT-${n}` })
  }
  if (path === '/ilink/bot/get_qrcode_status') {
    if (wxPlatform.hold) return wxJson({ ret: 0, status: 'wait' })
    const qrcode = url.searchParams.get('qrcode') || 'wxqr0'
    const accountId = wxPlatform.accountIdOverride || `wxid_${qrcode}`
    return wxJson({
      ret: 0,
      status: 'confirmed',
      ilink_bot_id: accountId,
      bot_token: `tok_${accountId}`,
      ilink_user_id: `user_${accountId}`,
      baseurl: '',
    })
  }
  if (path === '/ilink/bot/msg/notifystart' || path === '/ilink/bot/msg/notifystop') return wxJson({ ret: 0 })
  // getUpdates is a LONG poll: answering instantly would spin the account
  // pollers at full speed, so each empty batch takes a beat.
  if (path === '/ilink/bot/getupdates') {
    await sleep(400)
    return wxJson({ ret: 0, msgs: [], sync_buf: '' })
  }
  return wxJson({ ret: -1, errmsg: `not stubbed: ${path}` })
})

// ── fake WebSocket (documented lark.js seam). Auto-opens on the next tick. ──

const sockets = []
class FakeSocket {
  constructor(url) {
    this.url = url
    this.sent = []
    this.listeners = new Map()
    this.closed = false
    sockets.push(this)
    setTimeout(() => {
      if (!this.closed) this.open()
    }, 0)
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) || []
    list.push(fn)
    this.listeners.set(type, list)
  }
  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event)
  }
  send(bytes) {
    if (this.closed) throw new Error('send on a closed socket')
    this.sent.push(Buffer.from(bytes))
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.emit('close', {})
  }
  open() {
    this.emit('open', {})
  }
  message(buf) {
    this.emit('message', { data: Uint8Array.from(buf) })
  }
  frames() {
    return this.sent.map((bytes) => decodeFrame(bytes))
  }
}
setSleepForTest(async () => {})
setWsFactoryForTest((url) => new FakeSocket(url))

// ── host bridge stub (the only thing stubbed about the host) ──

const services = new Map()
const tools = new Map()
const hostCalls = []
// The live session title per session id: the LAST `setSessionTitle` the pack ever
// wrote, i.e. exactly the text the left task list row renders (a later write wins,
// same as the real broadcast/`session/rename` path).
const sessionTitles = new Map()
let pluginConfig = { enabled: true }
// Installed by the node half for scenario 5c: a fake agent seat standing in for
// the host + model (the default `{ok:true}` keeps the manual scenarios inert).
let fakeAgentRun = null
const bridge = {
  dataRoot,
  host: {
    call: async (name, args) => {
      hostCalls.push({ name, args })
      if (name === 'getPluginConfig') return pluginConfig
      if (name === 'setPluginConfig') {
        pluginConfig = { ...pluginConfig, ...((args && args.patch) || {}) }
        writeFileSync(join(packDir, 'config.json'), JSON.stringify(pluginConfig, null, 2))
        return pluginConfig
      }
      if (name === 'ensureSessionDir') return { sessionId: args.sessionId, absolutePath: join(sandbox, 'sessions', args.sessionId), relativeDir: `x/${args.sessionId}` }
      // The generic rename port. The real host (src/main/session/sessionTitle.ts)
      // rewrites the session store + broadcasts; here the memory of the title the
      // task list row would render is what the title assertions read.
      if (name === 'setSessionTitle') {
        sessionTitles.set(args.sessionId, String(args.title))
        return { ok: true, value: { changed: true, title: args.title } }
      }
      if (name === 'agentRun') return fakeAgentRun ? fakeAgentRun(args) : { ok: true }
      if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: true } }
      return { ok: true }
    },
  },
  registerTool: (name, fn) => tools.set(name, fn),
  registerService: (name, fn) => services.set(name, fn),
  registerIpcChannel: () => {},
  registerRetrieval: () => {},
  onLifecycle: () => {},
  require: async () => ({}),
}
writeFileSync(join(packDir, 'config.json'), JSON.stringify(pluginConfig, null, 2))
const dispose = backend.register(bridge)
const call = (name, args) => {
  const fn = services.get(name)
  if (typeof fn !== 'function') throw new Error(`no service ${name}`)
  return fn(args)
}
await call('setDataRoot', { root: dataRoot })

// ── WeChat starts EMPTY ──
// No account pool is seeded: 多账号 = 多 bot means every record on the channel is
// created by the flow that pairs it, so the browser half proves the pool shape
// is gone by checking the channel afterwards. (A fresh install allocates `w2`
// for the first NEW account; the legacy `account` id is never handed out again.)

// ── HTTP server: real client.js + UMD assets + the PORT A bridge ──

const html = `<!doctype html><html><head><meta charset="utf-8"><title>agent-bot uiE2e</title>
<script src="/react.js"></script><script src="/react-dom.js"></script><script src="/dayjs.js"></script><script src="/antd.js"></script>
</head><body><div id="root"></div><script src="/driver.js"></script></body></html>`

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' })
    res.end(JSON.stringify(obj))
  }
  if (path === '/') {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(html)
    return
  }
  if (path === '/driver.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' })
    res.end(driver)
    return
  }
  if (path === '/client-src') {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end(readFileSync(join(packDir, 'ui', 'client.js'), 'utf8'))
    return
  }
  if (path === '/pair-mode' && req.method === 'POST') {
    let body = ''
    req.on('data', (d) => (body += String(d)))
    req.on('end', () => {
      platform.pairMode = String(body || 'success').trim() || 'success'
      sendJson(200, { ok: true, mode: platform.pairMode })
    })
    return
  }
  // Arm/hold the fake wechat QR so a cancel can land mid-login, and pin the
  // identity the next scan returns (the transfer scenario re-pairs the account
  // another agent already holds).
  if (path === '/wx-hold' && req.method === 'POST') {
    let body = ''
    req.on('data', (d) => (body += String(d)))
    req.on('end', () => {
      wxPlatform.hold = String(body || '').trim() === 'hold'
      sendJson(200, { ok: true, hold: wxPlatform.hold })
    })
    return
  }
  if (path === '/wx-account' && req.method === 'POST') {
    let body = ''
    req.on('data', (d) => (body += String(d)))
    req.on('end', () => {
      wxPlatform.accountIdOverride = String(body || '').trim()
      sendJson(200, { ok: true, accountId: wxPlatform.accountIdOverride })
    })
    return
  }
  if (path === '/port-call' && req.method === 'POST') {
    let body = ''
    req.on('data', (d) => (body += String(d)))
    req.on('end', async () => {
      let args = {}
      try {
        args = JSON.parse(body || '{}')
      } catch {
        sendJson(200, { ok: false, error: 'bad json' })
        return
      }
      try {
        const value = await call(String((args && args.method) || ''), args.args)
        sendJson(200, { ok: true, value: value === undefined ? null : value })
      } catch (e) {
        sendJson(200, { ok: false, error: e && e.message ? e.message : String(e) })
      }
    })
    return
  }
  const file = ASSETS[path]
  if (!file || !existsSync(file)) {
    res.writeHead(404)
    res.end('nope')
    return
  }
  res.writeHead(200, { 'content-type': 'text/javascript', 'content-length': statSync(file).size })
  res.end(readFileSync(file))
})

await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port

// ── the browser driver (real client.js; ctx.host.call → POST /port-call) ──

const driver = `
(async function () {
  var out = { checks: [], calls: [], consoleErrors: [], error: '', done: false };
  window.__out = out;
  window.addEventListener('error', function (e) { out.error = out.error || ('window.error: ' + String(e.message || e)); });
  var origErr = console.error;
  console.error = function () { out.consoleErrors.push(Array.prototype.map.call(arguments, function (a) { return String(a && a.stack ? a.stack : a); }).join(' ').slice(0, 800)); origErr.apply(console, arguments); };
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var bodyText = function () { return document.body.innerText || ''; };
  var norm = function (s) { return String(s || '').replace(/\\s+/g, ''); };
  var waitFor = async function (fn, ms, label) {
    var end = Date.now() + (ms || 8000);
    for (;;) {
      var v = fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timeout waiting for ' + (label || 'condition') + ' :: ' + bodyText().replace(/\\n/g, ' | ').slice(0, 700));
      await sleep(30);
    }
  };
  var ok = function (name, cond, extra) {
    out.checks.push({ name: name, ok: !!cond, extra: cond ? '' : String(extra == null ? '' : extra) });
  };
  var qsa = function (sel, scope) { return Array.prototype.slice.call((scope || document).querySelectorAll(sel)); };
  var visible = function (el) { return !!el && el.offsetParent !== null; };
  var textareas = function () { return qsa('textarea').filter(visible); };
  var clickables = function (scope) { return qsa('button, .ant-radio-button-wrapper', scope); };
  var withText = function (scope, t) {
    var want = norm(t);
    return clickables(scope).filter(function (e) { return norm(e.textContent) === want; });
  };
  var clickText = function (t) {
    var hit = withText(document.body, t)[0];
    if (!hit) throw new Error('no clickable with text: ' + t + ' — body: ' + bodyText().slice(0, 300));
    hit.click();
    return hit;
  };
  // A modal's primary action is disabled while the shared busy flag is up: the
  // create flow renders its success line BEFORE the post-create refresh clears
  // that flag, so clicking 完成 the instant the success line appears can land on
  // a DISABLED button — the click is swallowed and the modal never closes.
  var clickEnabled = async function (t) {
    var el = await waitFor(function () {
      var e = withText(document.body, t).filter(visible)[0];
      return e && e.disabled !== true ? e : null;
    }, 12000, 'the ' + t + ' button to become enabled');
    el.click();
    return el;
  };
  var clickLastButton = function (t) {
    var els = qsa('button').filter(function (e) { return norm(e.textContent) === norm(t); });
    if (!els.length) throw new Error('no button with text: ' + t);
    els[els.length - 1].click();
    return els[els.length - 1];
  };
  var clickRow = function (name) {
    var el = qsa('span.ant-typography').filter(function (e) { return norm(e.textContent) === norm(name); })[0];
    if (!el) throw new Error('no agent row named ' + name + ' :: ' + bodyText().slice(0, 200));
    el.click();
    return el;
  };
  // The text of an agent's list row (name + channel label / 未绑定渠道) and one of
  // its icon buttons — the transfer scenario reads row A's text to prove it lost
  // the channel, and the delete scenario presses row B's trash.
  var rowText = function (name) {
    var el = qsa('span.ant-typography').filter(function (e) { return norm(e.textContent) === norm(name); })[0];
    return el && el.parentElement ? String(el.parentElement.innerText || '') : '';
  };
  var rowBtn = function (name, label) {
    var el = qsa('span.ant-typography').filter(function (e) { return norm(e.textContent) === norm(name); })[0];
    if (!el) throw new Error('no agent row named ' + name);
    var row = el;
    while (row && !(row.querySelector && row.querySelector('button[aria-label="' + label + '"]'))) row = row.parentElement;
    var btn = row && row.querySelector('button[aria-label="' + label + '"]');
    if (!btn) throw new Error('no ' + label + ' button in the row for ' + name);
    return btn;
  };
  var callArgs = function (method) { return out.calls.filter(function (c) { return c.method === method; }); };
  var channelCalls = function (method) {
    return callArgs('channelCall').filter(function (c) { return c.args && c.args.method === method; });
  };
  var hostCall = async function (method, args) {
    args = args || {};
    out.calls.push({ method: method, args: JSON.parse(JSON.stringify(args)), t: Date.now() });
    var res = await fetch('/port-call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: method, args: args }) });
    var j = await res.json();
    if (!j.ok) throw new Error(j.error || ('host call failed: ' + method));
    return j.value;
  };
  try {
    if (!window.React || !window.ReactDOM || !window.antd || !window.dayjs) throw new Error('UMD globals missing');
    var src = await (await fetch('/client-src')).text();
    var factory = new Function('React', 'antd', 'return (async () => {\\n' + src + '\\n})()');
    var registered = [];
    var ctx = {
      slots: { register: function (meta, comp) { registered.push({ meta: meta, comp: comp }); return function () {}; } },
      t: function (k) { return k; },
      chrome: { get: function () { return true; } },
      config: {},
      assets: {},
      fatiao: { on: function () { return function () {}; }, off: function () {} },
      settings: { locale: 'zh' },
      net: {},
      host: { call: hostCall },
    };
    var apply = await factory(window.React, window.antd);
    apply(ctx);
    var comp = null;
    for (var i = 0; i < registered.length; i++) if (registered[i].meta.name === 'shell.main.plugin') comp = registered[i].comp;
    if (!comp) throw new Error('shell.main.plugin not registered');
    var root = window.ReactDOM.createRoot(document.getElementById('root'));
    root.render(window.React.createElement(window.React.StrictMode, null, window.React.createElement(comp)));

    // ── 1. empty list, then the channel picker ──
    await waitFor(function () { return bodyText().indexOf('创建智能体') >= 0; }, 8000, 'the page');
    ok('the list starts empty without an empty-state block',
      bodyText().indexOf('还没有智能体') < 0 && withText(document.body, '创建智能体').length > 0 && textareas().length === 0);
    clickText('创建智能体');
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 6000, 'the channel picker');
    await waitFor(function () { return withText(document.body, '微信').length > 0; }, 8000, 'the channel list to load');
    ok('the create modal lists the five channels and both feishu brands',
      ['微信', 'Telegram', 'QQ', '飞书', 'Lark', 'Signal'].every(function (t) { return withText(document.body, t).length > 0; }) &&
      textareas().length === 0);
    ok('nothing is greyed while no agent is bound (both single-account channels free)',
      withText(document.body, '微信')[0].disabled === false && withText(document.body, 'Signal')[0].disabled === false);

    // ── 2. pick 飞书, scan through the fake platform, agent created ON READY ──
    clickText('飞书');
    await waitFor(function () { return withText(document.body, '扫码创建应用').length > 0; }, 6000, 'the feishu panel');
    ok('picking a channel shows its panel inside the modal with NO agent yet (nothing created or bound)',
      callArgs('agentCreateWithChannel').length === 0 && callArgs('channelSet').length === 0 && withText(document.body, '移除渠道').length === 0,
      'creates=' + callArgs('agentCreateWithChannel').length + ' binds=' + callArgs('channelSet').length);
    clickText('扫码创建应用');
    await waitFor(function () { return document.querySelector('svg[role="img"]'); }, 8000, 'the scan QR');
    ok('the QR path talks to the channel with no agent (pairStart ran)', channelCalls('pairStart').length >= 1);
    ok('no agent exists while the scan is still pending', callArgs('agentCreateWithChannel').length === 0);
    await waitFor(function () { return bodyText().indexOf('智能体「飞书 agent」已创建') >= 0; }, 15000, 'the success line');
    ok('on ready the agent is created once — named <channel> agent, botId adopted from the scan',
      callArgs('agentCreateWithChannel').length === 1 &&
      callArgs('agentCreateWithChannel')[0].args.channel === 'feishu' &&
      callArgs('agentCreateWithChannel')[0].args.locale === 'zh' &&
      String(callArgs('agentCreateWithChannel')[0].args.botId || '') !== '',
      JSON.stringify(callArgs('agentCreateWithChannel')[0].args));
    ok('the success state replaces the panel: the QR is gone and the post-pair line points at the channel',
      !document.querySelector('svg[role="img"]') && bodyText().indexOf('快去 飞书 联系 Fatiao 吧') >= 0 &&
      bodyText().indexOf('你先给它发一条消息') < 0 && bodyText().indexOf('这个渠道没法主动发消息') < 0);
    ok('agentOnboardStart ran exactly once, right after the create',
      callArgs('agentOnboardStart').length === 1 && callArgs('agentOnboardStart')[0].args.locale === 'zh',
      'calls=' + callArgs('agentOnboardStart').length);
    var createdList = await hostCall('agentsList', {});
    var createdBinds = await hostCall('bindingsList', {});
    ok('backend state: name 飞书 agent, persona empty, reuse on, bound to the scanned bot',
      createdList.agents.length === 1 && createdList.agents[0].name === '飞书 agent' &&
      createdList.agents[0].persona === '' && createdList.agents[0].reuseFatiaoSkills === true &&
      createdBinds.bindings.length === 1 && createdBinds.bindings[0].channel === 'feishu' &&
      String(createdBinds.bindings[0].botId) === String(callArgs('agentCreateWithChannel')[0].args.botId),
      JSON.stringify(createdList.agents) + ' / ' + JSON.stringify(createdBinds.bindings));
    await sleep(400);
    ok('the create never reruns (re-render / status poll safe)', callArgs('agentCreateWithChannel').length === 1);
    clickText('完成');
    await waitFor(function () { var w = document.querySelector('.ant-modal-wrap'); return !!w && w.style.display === 'none'; }, 8000, 'the modal to close');
    await waitFor(function () { return bodyText().indexOf('飞书 agent') >= 0; }, 6000, 'the agent row');
    ok('完成 closes the modal, the new agent is on the list, the page never navigated to the edit view',
      textareas().length === 0 && withText(document.body, '← 返回').length === 0 && bodyText().indexOf('飞书 agent') >= 0);

    // ── 3. row click → edit view; 移除渠道 only now that the channel is configured ──
    clickRow('飞书 agent');
    await waitFor(function () { return bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') >= 0; }, 6000, 'the edit view');
    // The channel status arrives asynchronously (its own poll); 移除渠道 appears
    // once the scan's credentials are visible to the panel.
    await waitFor(function () { return document.querySelector('button[aria-label="移除渠道"]'); }, 9000, 'the clear action for the configured channel');
    ok('row click opens EDIT: 过程消息 is an antd Select and the clear action is there (the scan configured the channel)',
      qsa('.ant-select').length === 1 && !!document.querySelector('.ant-select-selector') && !!document.querySelector('button[aria-label="移除渠道"]') && true);
    // The memory block rides with the edit view and reads the agent's REAL store
    // through the PORT A agentMemory service — nothing has written to this agent
    // yet, so it is empty: count 0 and no clear action to press.
    await waitFor(function () { return bodyText().indexOf('记忆') >= 0 && bodyText().indexOf('0 条') >= 0; }, 9000, 'the memory block');
    ok('the edit view carries the agent’s own memory count (real PORT A agentMemory, count only)',
      callArgs('agentMemory').some(function (c) { return c.args.op === 'list' && String(c.args.agentId || '') !== ''; }) &&
      qsa('button').filter(function (b) { return norm(b.textContent) === '清空记忆'; }).length === 0,
      'agentMemory=' + JSON.stringify(callArgs('agentMemory').map(function (c) { return c.args; })) + ' :: ' + bodyText().slice(0, 300));
    ok('the edit view never promises a proactive message either',
      bodyText().indexOf('你先给它发一条消息') < 0 && bodyText().indexOf('这个渠道没法主动发消息') < 0);
    clickText('← 返回');
    await waitFor(function () { return textareas().length === 0 && withText(document.body, '创建智能体').length > 0; }, 6000, 'back on the list');
    ok('← 返回 goes back to the list (editor gone)', textareas().length === 0 && withText(document.body, '← 返回').length === 0);

    // ── 4. dismiss the create flow while a feishu scan is still pending ──
    clickText('创建智能体');
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 6000, 'the picker once more');
    // Hold the scan open, then dismiss: nothing may be created and the backend
    // pairing must be cancelled (a completing scan after a dismissal would mint
    // a bot record the user never asked for).
    await fetch('/pair-mode', { method: 'POST', body: 'hold' });
    var bindsBeforeDismiss = callArgs('channelSet').length;
    clickText('飞书');
    await waitFor(function () { return withText(document.body, '扫码创建应用').length > 0; }, 6000, 'the feishu panel again');
    clickText('扫码创建应用');
    await waitFor(function () { return document.querySelector('svg[role="img"]'); }, 8000, 'the held QR');
    ok('the held scan writes no agent and shows no clear action mid-pairing',
      callArgs('agentCreateWithChannel').length === 1 && !document.querySelector('button[aria-label="移除渠道"]'));
    var cancelButtons = qsa('button').filter(function (b) { return norm(b.textContent) === '取消'; });
    var footerCancel = cancelButtons.filter(function (b) { return b.parentElement && b.parentElement.style && b.parentElement.style.justifyContent === 'flex-end'; })[0];
    if (!footerCancel) throw new Error('no footer 取消 button');
    footerCancel.click();
    await waitFor(function () { var w = document.querySelector('.ant-modal-wrap'); return !!w && w.style.display === 'none'; }, 8000, 'the dismissed modal to close');
    ok('dismissing before ready creates nothing and cancels the backend pairing',
      callArgs('agentCreateWithChannel').length === 1 && callArgs('channelSet').length === bindsBeforeDismiss && channelCalls('pairCancel').length >= 1,
      'creates=' + callArgs('agentCreateWithChannel').length + ' binds=' + callArgs('channelSet').length + '/' + bindsBeforeDismiss + ' cancels=' + channelCalls('pairCancel').length);
    // The dismissed panel unmounts: a hidden modal must not keep polling the
    // channel behind the user's back.
    out.dismissT = Date.now();
    await sleep(3200);
    var late = callArgs('channelCall').filter(function (c) { return c.t > out.dismissT; }).map(function (c) { return c.args.method + '@' + (c.t - out.dismissT); });
    ok('after the dismissal the hidden panel stops polling the channel', late.filter(function (m) { return m.indexOf('pairPoll') >= 0; }).length < 2, 'late=' + JSON.stringify(late));
    ok('no React warning or error reached the console', out.consoleErrors.length === 0, out.consoleErrors[0] || '');

    // ═══ 5. 微信 — 多账号 = 多 bot: the SAME SHAPE as a single-account channel.
    //    An agent owns at most ONE bot per channel: the create flow only pairs a
    //    NEW account (no list / no reuse), the panel renders only the agent's own
    //    bot, a cancelled create clears the draft it made, pairing an identity
    //    another agent already holds TRANSFERS the bot, and deleting the agent
    //    clears that bot's record + credential store. ═══
    // The panel's primary pairing action (its only primary button while the modal
    // has no agent yet — the picker buttons and the modal's close button are not
    // primary).
    var modalPrimary = function () { return qsa('.ant-modal .ant-btn-primary').filter(visible)[0] || null; };
    var channelSetsBeforeWx = callArgs('channelSet').length;

    // ── 5a. create agent A by pairing a NEW wechat account (微信扫码登录) ──
    var createsBeforeWx = callArgs('agentCreateWithChannel').length;
    clickText('创建智能体');
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 6000, 'the picker for wechat');
    var wxEntryA = withText(document.body, '微信')[0];
    ok('the wechat entry stays selectable (no channel owner — every channel is multi-bot)',
      !!wxEntryA && wxEntryA.disabled !== true && bodyText().indexOf('已被') < 0,
      wxEntryA ? wxEntryA.className : 'no wechat entry');
    wxEntryA.click();
    await waitFor(function () { return modalPrimary(); }, 9000, 'the wechat pairing entry');
    ok('picking 微信 offers ONLY “pair a new account” — no account list, no 选用 / 添加账号',
      bodyText().indexOf('添加账号') < 0 && bodyText().indexOf('选用') < 0 && bodyText().indexOf('可选用') < 0 &&
      callArgs('agentCreateWithChannel').length === createsBeforeWx && callArgs('channelSet').length === channelSetsBeforeWx,
      norm(bodyText()).slice(-260));
    modalPrimary().click();
    await waitFor(function () { return document.querySelector('.ant-modal svg[role="img"]'); }, 10000, 'the wechat login QR');
    ok('the login shows a QR with NO agent created yet (nothing bound while pairing)',
      callArgs('agentCreateWithChannel').length === createsBeforeWx && callArgs('channelSet').length === channelSetsBeforeWx);
    await waitFor(function () { return bodyText().indexOf('智能体「微信 agent」已创建') >= 0; }, 25000, 'the wechat agent success line');
    ok('on ready the agent is created once, naming it <channel> agent and passing the account the scan produced',
      callArgs('agentCreateWithChannel').length === createsBeforeWx + 1 &&
      callArgs('agentCreateWithChannel')[createsBeforeWx].args.channel === 'wechat' &&
      callArgs('agentCreateWithChannel')[createsBeforeWx].args.locale === 'zh',
      JSON.stringify(callArgs('agentCreateWithChannel')[createsBeforeWx].args));
    var snapA = await hostCall('channelCall', { channel: 'wechat', method: 'status', args: {} });
    var rowsA = Array.isArray(snapA.bots) ? snapA.bots : [];
    var bindsA = (await hostCall('bindingsList', {})).bindings.filter(function (b) { return b.channel === 'wechat'; });
    var botIdA = String((rowsA[0] && rowsA[0].id) || '');
    var acctIdA = String((rowsA[0] && rowsA[0].accountId) || '');
    var callBotA = String(callArgs('agentCreateWithChannel')[createsBeforeWx].args.botId || '');
    ok('backend: exactly ONE wechat record exists — the one the new agent owns (no pool left behind)',
      rowsA.length === 1 && botIdA !== '' && acctIdA.indexOf('wxid_') === 0 && bindsA.length === 1 && String(bindsA[0].botId) === botIdA,
      'bots=' + JSON.stringify(rowsA.map(function (b) { return b.id + '/' + b.accountId; })) + ' binds=' + JSON.stringify(bindsA));
    ok('the create bound the CHANNEL’s own record (the scan’s botId, or the id the channel allocated)',
      callBotA === '' || callBotA === botIdA, 'callBotId=' + callBotA + ' record=' + botIdA);
    await clickEnabled('完成');
    await waitFor(function () {
      return withText(document.body, '完成').filter(visible).length === 0 && withText(document.body, '创建智能体').filter(visible).length > 0;
    }, 8000, 'the wechat create modal to close');
    var agentA = (await hostCall('agentsList', {})).agents.filter(function (a) { return a.name === '微信 agent'; })[0];
    ok('the wechat agent is on disk under the default channel name', !!agentA);
    // Rename A so the transfer test can tell the two rows apart (the list poll
    // picks the change up on its own).
    await hostCall('agentsUpdate', { agentId: agentA.id, patch: { name: '微信甲' } });
    await waitFor(function () { return norm(bodyText()).indexOf('微信甲') >= 0; }, 9000, 'the renamed wechat agent row');

    // ── 5b. the agent's wechat channel renders ONLY its own bot ──
    // 微信 reports a paired account as connected (hasToken === connected), so this
    // agent's section shows the CONNECTED row — the pairing panel (启用 / 重连 /
    // 删除) belongs to a bot that is not up and is not reachable for a live account.
    // What the real UI must prove here: nothing of a pool, no other record's
    // identity, exactly one clear control, and no channel-wide switch.
    clickRow('微信甲');
    await waitFor(function () { return bodyText().indexOf('身份（加到系统提示词末尾，只对这个智能体生效）') >= 0; }, 6000, 'the wechat edit view');
    await waitFor(function () { return norm(bodyText()).indexOf('已连接') >= 0; }, 15000, 'the wechat channel to read connected');
    ok('the wechat channel reads 已连接 for its own bot (and only this agent’s channel row is rendered)',
      norm(bodyText()).indexOf('已连接') >= 0 && bodyText().indexOf('添加账号') < 0,
      'acct=' + acctIdA + ' :: ' + norm(bodyText()).slice(-220));
    ok('the panel offers no pool surface (no 添加账号 / 选用 / 可选用)',
      bodyText().indexOf('添加账号') < 0 && bodyText().indexOf('选用') < 0 && bodyText().indexOf('可选用') < 0,
      norm(bodyText()).slice(-220));
    ok('a connected wechat bot offers exactly ONE clear control (移除渠道) — no account row list, no per-account switch',
      qsa('button[aria-label="移除渠道"]').filter(visible).length === 1 &&
      qsa('.ant-switch').filter(visible).filter(function (s) { return s.getAttribute('aria-label') === '启用'; }).length === 0,
      'clear=' + qsa('button[aria-label="移除渠道"]').filter(visible).length +
        ' switches=' + qsa('.ant-switch').filter(visible).length + ' :: ' + norm(bodyText()).slice(-220));
    ok('the wechat 高级 layer stays folded (allowlist not in the DOM until opened)', bodyText().indexOf('白名单') < 0);
    ok('no channel-level logout is ever called', channelCalls('logout').length === 0);
    clickText('← 返回');
    await waitFor(function () { return withText(document.body, '创建智能体').length > 0; }, 6000, 'the list after the wechat edit');

    // ── 5c. cancelling mid-create clears the account the flow created ──
    await fetch('/wx-hold', { method: 'POST', body: 'hold' });
    var botsBeforeCancel = (await hostCall('channelCall', { channel: 'wechat', method: 'botsList', args: {} })).bots.length;
    var createsBeforeCancel = callArgs('agentCreateWithChannel').length;
    var removalsBeforeCancel = channelCalls('botsRemove').length + channelCalls('pairCancel').length;
    clickText('创建智能体');
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 6000, 'the picker for the cancel run');
    clickText('微信');
    await waitFor(function () { return modalPrimary(); }, 9000, 'the wechat pairing entry (cancel run)');
    modalPrimary().click();
    await waitFor(function () { return document.querySelector('.ant-modal svg[role="img"]'); }, 10000, 'the held wechat QR');
    var cancelBtnW = qsa('.ant-modal-close').filter(visible)[0];
    if (!cancelBtnW) throw new Error('no close control in the wechat create modal');
    cancelBtnW.click();
    await waitFor(function () {
      var w = document.querySelector('.ant-modal-wrap');
      return (!w || w.style.display === 'none') && withText(document.body, '创建智能体').filter(visible).length > 0;
    }, 8000, 'the wechat create modal to close');
    await sleep(3000);
    var rowsCancel = (await hostCall('channelCall', { channel: 'wechat', method: 'botsList', args: {} })).bots;
    ok('cancelling mid-create leaves NO unowned wechat record behind (the draft the flow made is gone)',
      rowsCancel.length === botsBeforeCancel && callArgs('agentCreateWithChannel').length === createsBeforeCancel,
      'before=' + botsBeforeCancel + ' after=' + JSON.stringify(rowsCancel.map(function (b) { return b.id; })) + ' creates=' + callArgs('agentCreateWithChannel').length);
    ok('cancelling mid-create actively clears the channel pairing (pairCancel / botsRemove)',
      channelCalls('botsRemove').length + channelCalls('pairCancel').length > removalsBeforeCancel,
      'removalsBefore=' + removalsBeforeCancel);
    await fetch('/wx-hold', { method: 'POST', body: '' });

    // ── 5d. TRANSFER: pairing the SAME identity moves the bot to the new agent ──
    await fetch('/wx-account', { method: 'POST', body: acctIdA });
    var createsBeforeT = callArgs('agentCreateWithChannel').length;
    clickText('创建智能体');
    await waitFor(function () { return bodyText().indexOf('选一个要连接的渠道') >= 0; }, 6000, 'the picker for the transfer run');
    clickText('微信');
    await waitFor(function () { return modalPrimary(); }, 9000, 'the wechat pairing entry (transfer run)');
    modalPrimary().click();
    await waitFor(function () { return document.querySelector('.ant-modal svg[role="img"]'); }, 10000, 'the transfer QR');
    await waitFor(function () { return callArgs('agentCreateWithChannel').length === createsBeforeT + 1; }, 25000, 'the transfer create');
    var tCall = callArgs('agentCreateWithChannel')[createsBeforeT];
    ok('TRANSFER: the new agent adopts the EXISTING bot id (the same account is one record, not a second)',
      !!tCall && String(tCall.args.botId || '') === botIdA, JSON.stringify(tCall && tCall.args));
    await waitFor(function () { return bodyText().indexOf('已创建') >= 0; }, 20000, 'the transfer success line');
    await clickEnabled('完成');
    await waitFor(function () {
      return withText(document.body, '完成').filter(visible).length === 0 && withText(document.body, '创建智能体').filter(visible).length > 0;
    }, 8000, 'the transfer modal to close');
    await sleep(2600);
    var bindsT = (await hostCall('bindingsList', {})).bindings.filter(function (b) { return b.channel === 'wechat'; });
    var rowsT = (await hostCall('channelCall', { channel: 'wechat', method: 'botsList', args: {} })).bots;
    ok('TRANSFER: exactly ONE wechat binding remains and it belongs to the NEW agent (A keeps nothing)',
      bindsT.length === 1 && String(bindsT[0].botId) === botIdA && String(bindsT[0].agentId) !== String(agentA.id) && rowsT.length === 1,
      'binds=' + JSON.stringify(bindsT) + ' bots=' + JSON.stringify(rowsT.map(function (b) { return b.id; })));
    await waitFor(function () { return norm(rowText('微信甲')).indexOf('未绑定渠道') >= 0; }, 12000, 'agent A to show as unbound');
    ok('TRANSFER: agent A is left WITHOUT the channel (its row shows 未绑定渠道 — offline)',
      norm(rowText('微信甲')).indexOf('未绑定渠道') >= 0, JSON.stringify(rowText('微信甲')));

    // ── 5e. deleting the agent clears its wechat bot record + credential store ──
    var botsBeforeDel = (await hostCall('channelCall', { channel: 'wechat', method: 'botsList', args: {} })).bots.map(function (b) { return String(b.id); });
    rowBtn('微信 agent', '删除').click();
    await waitFor(function () { return qsa('.ant-popover button').filter(function (b) { return norm(b.textContent) === '确定' && visible(b); })[0]; }, 8000, 'the agent delete confirm');
    qsa('.ant-popover button').filter(function (b) { return norm(b.textContent) === '确定' && visible(b); })[0].click();
    await waitFor(function () { return norm(bodyText()).indexOf('微信 agent') < 0; }, 12000, 'the deleted agent to leave the list');
    await sleep(2000);
    var rowsDel = (await hostCall('channelCall', { channel: 'wechat', method: 'botsList', args: {} })).bots.map(function (b) { return String(b.id); });
    ok('deleting the agent clears its wechat bot record (no orphan left on the channel)',
      botsBeforeDel.indexOf(botIdA) >= 0 && rowsDel.indexOf(botIdA) < 0,
      'before=' + botsBeforeDel.join(',') + ' after=' + rowsDel.join(','));
    ok('no React warning or error reached the console during the wechat run',
      out.consoleErrors.length === 0, out.consoleErrors[0] || '');
    out.wxBotId = botIdA;
    out.done = true;
  } catch (e) {
    out.error = String((e && (e.stack || e.message)) || e);
  }
})()
`

// ── run the browser half under headless Chrome + CDP ──

async function waitForHttp(url, ms) {
  const deadline = Date.now() + ms
  for (;;) {
    try {
      const r = await fetch(url)
      if (r.ok) return await r.json()
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${url}`)
    await sleep(150)
  }
}

const home = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-e2e-profile-'))
// A PID-derived port can collide with a leftover headless Chrome from a sibling
// suite (uiDom uses the same pid trick) — /json/list then answers from THAT
// browser and we drive the wrong page. Ask the OS for a free port instead.
const debugPort = await new Promise((resolve, reject) => {
  const s = createServer()
  s.on('error', reject)
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
const child = spawn(
  chrome,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--mute-audio',
    `--user-data-dir=${join(home, 'profile')}`,
    `--remote-debugging-port=${debugPort}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
)
let stderr = ''
child.stderr.on('data', (d) => (stderr += String(d)))

let browserOut = null
try {
  const targets = await waitForHttp(`http://127.0.0.1:${debugPort}/json/list`, 20_000)
  const page = targets.find((t) => t.type === 'page')
  if (!page?.webSocketDebuggerUrl) throw new Error('no CDP page target')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = (e) => reject(new Error(`ws error: ${e?.message || 'unknown'}`))
  })
  let seq = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve: res, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else res(msg.result)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/` })
  await sleep(2500)
  // The driver page does its own work and reports `done`/`error`; a generous
  // deadline keeps a slow first paint (and the wechat multi-bot scenarios) from
  // being reported as a bare timeout — but stay UNDER the whole-repo harness's
  // per-file timeout (180s) so a hang surfaces as this partial dump instead.
  const deadline = Date.now() + 150_000
  for (;;) {
    const res = await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__out || null)', returnByValue: true })
    const raw = res?.result?.value
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && (parsed.done || parsed.error)) {
        browserOut = parsed
        break
      }
    }
    if (Date.now() > deadline) {
      // Report what DID pass before giving up: a bare timeout hides the state.
      const partial = await send('Runtime.evaluate', {
        expression: 'JSON.stringify((window.__out && { checks: window.__out.checks, body: (document.body.innerText||"").slice(-600), calls: (window.__out.calls||[]).map(function(c){return c.method+"@"+((c.args&&c.args.method)||"")}).slice(-25) }) || null)',
        returnByValue: true,
      })
      throw new Error(`timeout waiting for the page driver :: ${String(partial?.result?.value || '').slice(0, 1800)}`)
    }
    await sleep(250)
  }
  ws.close()
} catch (e) {
  check('browser driver completes', () => {
    throw e
  })
}
if (browserOut) {
  if (browserOut.error) {
    check('browser driver completes', () => {
      throw new Error(browserOut.error)
    })
  }
  for (const c of browserOut.checks) check(c.name, () => (c.ok ? undefined : Promise.reject(new Error(c.extra || 'failed'))))
}
// detached => the child is a process-group leader: kill the WHOLE group, so no
// headless Chrome (or its renderer children) is left holding ports for the next
// suite to trip over.
try {
  process.kill(-child.pid, 'SIGKILL')
} catch {
  try {
    child.kill('SIGKILL')
  } catch {
    /* already gone */
  }
}

// ── node half: dismissal cancellation + onboarding through the run path ──

const dataDir = join(packDir, 'data')

if (browserOut && browserOut.done) {
  platform.pairMode = 'success' // a completing scan must NOT resurrect the dismissed pairing
  await sleep(2500)
  const feishuBotsFile = join(dataDir, 'channels', 'feishu', 'bots.json')
  const botIds = () => {
    try {
      const raw = JSON.parse(readFileSync(feishuBotsFile, 'utf8'))
      return (Array.isArray(raw) ? raw : raw.bots || []).map((b) => String(b.id))
    } catch {
      return []
    }
  }
  const pairSnap = await call('channelCall', { channel: 'feishu', method: 'pairPoll', args: {} })
  const leakedBotIds = botIds()
  check('the dismissed pairing is cancelled in the backend (pairPoll is not still polling)', () => {
    assert.ok(['idle', 'cancelled'].includes(String(pairSnap && pairSnap.status)), `pairPoll status=${JSON.stringify(pairSnap)}`)
  })
  check('a scan completing after the dismissal creates no bot record', () => {
    assert.equal(leakedBotIds.length, 1, `feishu bots: ${JSON.stringify(leakedBotIds)}`)
  })
  // ── 微信 多账号 = 多 bot: the browser run must leave NO pool behind ──
  // Every record on the channel was created by a flow that either bound it to an
  // agent or cleared it (create → transfer → delete / cancel). If any scenario
  // leaked, the channel or its credential store would still hold something.
  const wxBotsFile = join(dataDir, 'channels', 'wechat', 'bots.json')
  const wxBotIds = () => {
    try {
      const raw = JSON.parse(readFileSync(wxBotsFile, 'utf8'))
      return (Array.isArray(raw) ? raw : raw.bots || []).map((b) => String(b.id))
    } catch {
      return []
    }
  }
  const wxAccountsDir = join(dataDir, 'channels', 'wechat', 'accounts')
  const wxCredDirs = () => (existsSync(wxAccountsDir) ? readdirSync(wxAccountsDir) : [])
  check('the wechat run left no orphan record on the channel (create / cancel / transfer / delete all clear)', () => {
    assert.deepEqual(wxBotIds(), [], `wechat bots: ${JSON.stringify(wxBotIds())}`)
  })
  check('no credential directory survives a wechat bot that was removed', () => {
    assert.deepEqual(wxCredDirs(), [], `leftover wechat account dirs: ${JSON.stringify(wxCredDirs())}`)
  })
  check('no dangling binding: every binding belongs to a real agent (one channel each)', () => {
    const ids = new Set(agentsMod.listAgents(dataDir).map((a) => String(a.id)))
    const seen = new Set()
    for (const b of bindingsMod.listBindings(dataDir)) {
      assert.ok(ids.has(String(b.agentId)), `binding for a missing agent ${b.agentId}`)
      assert.ok(!seen.has(String(b.agentId)), `agent ${b.agentId} owns more than one channel`)
      seen.add(String(b.agentId))
    }
  })
  check('no bot record is owned by two agents at once', () => {
    const seen = new Map()
    for (const b of bindingsMod.listBindings(dataDir)) {
      const key = `${b.channel}|${b.botId}`
      assert.ok(!seen.has(key), `bot ${key} bound to both ${seen.get(key)} and ${b.agentId}`)
      seen.set(key, b.agentId)
    }
  })

  // ── 6. onboarding: three inbound messages through the real registry path ──
  const feishuAgent = agentsMod.listAgents(dataDir).find((a) => a.name === '飞书 agent')
  check('the created agent is on disk', () => assert.ok(feishuAgent))
  const binding = feishuAgent ? bindingsMod.bindingForAgent(dataDir, feishuAgent.id) : null
  const sock = sockets.find((s) => s.url.includes('device_id=cli_e2e'))
  const liveSockets = sockets.filter((s) => !s.closed).length
  const sockAlive = Boolean(sock && !sock.closed)
  check('the scan-created bot opened exactly one long connection', () => {
    assert.ok(sockAlive, 'no live socket for cli_e2e')
    assert.equal(liveSockets, 1, `live sockets=${liveSockets}`)
  })

  const { stepQuestion, stepResolutionLines, pendingFor, readOnboardingFor, startOnboarding } = onboardingMod
  const QCtx = { name: feishuAgent.name, channel: 'feishu' }
  // Step 2's question embeds the agent's CURRENT name (the digit scenarios
  // rename it), so the matcher keys on the stable stem, not the full text.
  const Q = {
    name: stepQuestion('zh', 'name', QCtx),
    persona: '我主要是干嘛用的',
    reuse: stepQuestion('zh', 'reuse', QCtx),
  }
  const questionsIn = (text) => Object.entries(Q).filter(([, q]) => String(text).includes(q)).map(([k]) => k)

  const { createExtensions } = await import(pathToFileURL(join(packDir, 'extension.js')).href)
  const hooksFor = (sessionId) => {
    // pi supports MANY handlers per event for one extension (runner.js: "A single
    // extension may register multiple handlers for the same event"): the pack
    // routes channel hooks AND keeps memory bookkeeping on message_end /
    // agent_settled, so this fake seat invokes every handler in registration
    // order (last defined result wins), exactly like pi.
    const registered = new Map()
    const pi = {
      on: (name, fn) => {
        const list = registered.get(name) || []
        list.push(fn)
        registered.set(name, list)
      },
    }
    const api = {
      slug: 'agent-bot',
      sessionId,
      dataRoot,
      dataDir,
      cwd: sandbox,
      hostCall: async () => ({ enabled: true }),
      require: async () => ({}),
      log: () => {},
    }
    createExtensions(api, { packDir }).agentHooks[0](pi)
    const hooks = new Map()
    for (const [name, list] of registered) {
      hooks.set(name, async (event, ctx) => {
        let out
        for (const fn of list) {
          const res = await fn(event, ctx)
          if (res !== undefined) out = res
        }
        return out
      })
    }
    return hooks
  }

  function eventFrame({ messageId, eventId, chatId, sender = platform.openId, text }) {
    const payload = JSON.stringify({
      header: { event_id: eventId, event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
      event: {
        sender: { sender_id: { open_id: sender }, sender_type: 'user' },
        message: { message_id: messageId, chat_id: chatId, chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text }), create_time: String(Date.now()) },
      },
    })
    return encodeFrame({
      seqId: 1,
      logId: 2,
      service: 4242,
      method: 1,
      headers: [
        { key: HEADER_TYPE, value: 'event' },
        { key: HEADER_MESSAGE_ID, value: messageId },
      ],
      payloadEncoding: '',
      payloadType: '',
      payload: Buffer.from(payload, 'utf8'),
      logIdNew: '',
    })
  }

  const agentRuns = () => hostCalls.filter((c) => c.name === 'agentRun')
  /** `setSessionTitle` args of one session (the pack runs several writers per turn). */
  const titleCallsFor = (sessionId) =>
    hostCalls.filter((c) => c.name === 'setSessionTitle' && String(c.args?.sessionId) === String(sessionId)).map((c) => String(c.args.title))
  /** Every session id that has ever carried a title write — the rename backfill's scope. */
  const titledSessionIds = () => [...sessionTitles.keys()]
  const outboxEntries = () => {
    const out = []
    for (const ch of ['feishu', 'wechat', 'telegram', 'qq', 'signal']) {
      const f = join(dataDir, 'channels', ch, 'outbox.json')
      if (!existsSync(f)) continue
      try {
        const raw = JSON.parse(readFileSync(f, 'utf8'))
        for (const e of Array.isArray(raw) ? raw : raw.entries || []) out.push({ channel: ch, ...e })
      } catch {
        /* corrupt outbox is not this check's business */
      }
    }
    return out
  }
  const runMessage = async (n, text) => {
    const before = agentRuns().length
    sock.message(eventFrame({ messageId: `om_e2e_${n}`, eventId: `ev_e2e_${n}`, chatId: 'oc_e2e', text }))
    await waitFor(() => agentRuns().length > before, `agentRun #${n}`, 8000)
    return agentRuns().at(-1).args
  }
  const appendixFor = async (sessionId) => {
    const hooks = hooksFor(sessionId)
    const res = await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
    return String((res && res.systemPrompt) || '')
  }

  try {
    const rec0 = readOnboardingFor(dataDir, feishuAgent.id)
    const pendingStep0 = pendingFor(dataDir, feishuAgent.id)?.step
    check('agentOnboardStart recorded a pending record only (no channel send)', () => {
      assert.equal(rec0 && rec0.done, false, `record=${JSON.stringify(rec0)}`)
      assert.equal(pendingStep0, 'name')
    })

    // turn 1 — name
    const run1 = await runMessage(1, '给我起个名字')
    const prompt1 = await appendixFor(run1.sessionId)
    const ctx1 = readSessionContext(dataDir, run1.sessionId)
    check('turn 1: the appendix carries the name question AND the next one, so the reply can chain', () => {
      assert.deepEqual(questionsIn(prompt1), ['name', 'persona'], 'current + next ride together (v13)')
      assert.ok(prompt1.includes('【当前问题】') && prompt1.includes('【下一题】'), 'both are labelled')
      assert.ok(
        prompt1.includes('在同一条回复里直接问【下一题】') && prompt1.includes('不要等用户再发消息催'),
        'the answer turn must already ask question 2 (no 然后呢)',
      )
      assert.ok(prompt1.includes('plugin_agent-bot_agent-update'), 'the answer lands through agent-update')
    })
    check('turn 1: the appendix carries the digit→value mapping (1 resolves the default name, 4 waits)', () => {
      assert.ok(prompt1.includes(`1 → name = "飞书 agent"`), 'Q1-1 must resolve to the default name, not the digit')
      assert.ok(prompt1.includes('2 → name = "阿发"'), 'every option has a mapping line')
      assert.ok(prompt1.includes('4 → 不要调用 agent-update') && prompt1.includes('不要调用 agent-update'), 'the wait option records nothing on the digit turn')
      assert.ok(prompt1.includes('自己起一个 / 自己描述'), 'the wait shapes are generic, not hardcoded to 序号 4')
      assert.ok(!prompt1.includes('1/3') && !prompt1.includes('三件'), 'the greeting must not count the remaining questions')
      assert.ok(prompt1.includes('再问一遍') && prompt1.includes('不要猜'), 'an out-of-range digit re-asks the same question')
      assert.ok(!prompt1.includes('reuseFatiaoSkills'), 'no other step’s mapping leaks in')
    })
    check('the run went through the registry path with the bound agent + bot + session context', () => {
      assert.equal(ctx1.agentId, feishuAgent.id)
      assert.equal(ctx1.botId, binding.botId)
      assert.equal(ctx1.channel, 'feishu')
      assert.equal(run1.permissionMode && run1.permissionMode.approvals, 'auto')
      assert.ok(Array.isArray(run1.skillPaths), 'skillPaths present')
    })
    // SESSION TITLE (#1 + #3): the first inbound materialized the conversation (the
    // feishu `ensureSession` re-assert) and the run settled (the `agent_settled`
    // re-assert) — both write the agent's name. The LAST write is what the task
    // list row shows. Snapshot NOW (checks run after the whole node half, and 5c
    // re-titles this same row).
    const firstTitles = titleCallsFor(run1.sessionId)
    const firstRowTitle = sessionTitles.get(run1.sessionId)
    check('the conversation row is titled <agent name> · <channel label> after the first inbound message', () => {
      assert.ok(firstTitles.length >= 1, 'the first inbound must drive setSessionTitle')
      assert.equal(firstRowTitle, '飞书 agent · 飞书', `writes=${JSON.stringify(firstTitles)}`)
      assert.ok(firstTitles.includes('飞书 agent · 飞书'), `writes=${JSON.stringify(firstTitles)}`)
    })
    const r1 = await tools.get('agent-update')({ name: '小飞' }, { sessionId: run1.sessionId })
    check('answer 1 lands through agent-update and advances to the persona step', () => {
      assert.equal(r1.name, '小飞')
      assert.equal(r1.onboardingStep, 'persona')
      assert.equal(r1.onboardingDone, false)
    })
    // SESSION TITLE rename (#2, chat tool): the rename backfill is fire-and-forget,
    // so wait for it — every known conversation of the agent must now read the NEW
    // name (the module label is unchanged, so the row flips 飞书 agent → 小飞).
    // Snapshot NOW: checks run after the whole node half, and 5c later renames this
    // same agent back and re-titles the row (飞书 agent), so the value must be
    // captured at this point, like every other assertion here.
    await waitFor(() => sessionTitles.get(run1.sessionId) === '小飞 · 飞书', 'the row to follow the chat rename', 8000)
    const renamedRowTitle = sessionTitles.get(run1.sessionId)
    const backfilledToNewName = titledSessionIds().filter((id) => sessionTitles.get(id) === '小飞 · 飞书')
    check('the row title follows the new name after the agent-update rename (every known conversation)', () => {
      assert.equal(renamedRowTitle, '小飞 · 飞书')
      assert.ok(backfilledToNewName.includes(run1.sessionId), `titled ids=${JSON.stringify(titledSessionIds())}`)
    })

    // turn 2 — persona (empty counts)
    const run2 = await runMessage(2, '没什么特别的')
    const prompt2 = await appendixFor(run2.sessionId)
    check('turn 2: the appendix moves on and chains into the reuse question', () => {
      assert.deepEqual(questionsIn(prompt2), ['persona', 'reuse'])
      assert.ok(prompt2.includes('现编 3-4 个') && prompt2.includes('润色'), 'the model must invent the options and polish the answer')
      assert.ok(!/\d → persona/.test(prompt2), 'no pack digit table for step 2')
      assert.ok(!prompt2.includes('人设'), 'the old 人设 wording is gone from the appendix')
    })
    const r2 = await tools.get('agent-update')({ persona: '' }, { sessionId: run2.sessionId })
    check('an EMPTY persona still counts as answered and advances to reuse', () => {
      assert.equal(r2.persona, '')
      assert.equal(r2.onboardingStep, 'reuse')
      assert.equal(r2.onboardingDone, false)
    })

    // turn 3 — reuse (全局技能 wording)
    const run3 = await runMessage(3, '都用')
    const prompt3 = await appendixFor(run3.sessionId)
    check('turn 3: the reuse question uses the 全局技能 wording (never 发条技能)', () => {
      assert.deepEqual(questionsIn(prompt3), ['reuse'], 'the LAST step carries no next question')
      assert.ok(prompt3.includes('这是最后一题'), 'and the appendix says to stop after recording it')
      assert.ok(prompt3.includes('全局技能'), 'the question says 全局技能')
      assert.ok(!prompt3.includes('发条技能'), 'no stale 发条技能 wording')
      assert.ok(prompt3.includes('2 → reuseFatiaoSkills = false'), 'the digit mapping resolves reuse = false')
      assert.ok(!prompt3.includes('1 → name'), 'the earlier step’s mapping is gone')
    })
    const r3 = await tools.get('agent-update')({ reuseFatiaoSkills: false }, { sessionId: run3.sessionId })
    check('answer 3 finishes the record (done)', () => {
      assert.equal(r3.onboardingDone, true)
      assert.equal(r3.reuseFatiaoSkills, false)
    })
    const doneRec = readOnboardingFor(dataDir, feishuAgent.id)
    const stillPending = pendingFor(dataDir, feishuAgent.id)
    check('the record is done after the third answer', () => {
      assert.equal(doneRec.done, true)
      assert.equal(stillPending, null)
    })

    // turn 4 — no appendix left
    const run4 = await runMessage(4, '好的')
    const prompt4 = await appendixFor(run4.sessionId)
    check('turn 4: no appendix left after the third answer', () => {
      assert.deepEqual(questionsIn(prompt4), [])
      assert.ok(!prompt4.includes('plugin_agent-bot_agent-update'), 'no onboarding instructions anymore')
    })
    const finalAgent = agentsMod.getAgent(dataDir, feishuAgent.id)
    check('the three answers are the stored agent record (name, empty persona, reuse off)', () => {
      assert.equal(finalAgent.name, '小飞')
      assert.equal(finalAgent.persona, '')
      assert.equal(finalAgent.reuseFatiaoSkills, false)
    })

    // ── 5b. guided answers: a bare digit resolves through the appendix ────────
    //
    // The mapping is only useful end to end if the digit the USER typed lands
    // as the RESOLVED value on the agent record. The channel, the appendix and
    // the tool are the real ones; the single stand-in is the model, which gets
    // exactly the appendix text the real model receives and performs the
    // resolution that appendix spells out. Everything here runs top-down (the
    // checks only assert on captured values), because each turn depends on the
    // previous turn's write.

    /** Model stand-in: the appendix's `digit → …` line, resolved to tool args. */
    const digitAnswer = (appendix, digit) => {
      const line = String(appendix).split('\n').find((l) => l.trim().startsWith(`${digit} →`))
      if (!line) return null // no line → nothing to resolve; the appendix says re-ask
      if (line.includes('不要调用 agent-update')) return { wait: true }
      const flag = /→ (\w+) = (true|false)\s*$/.exec(line)
      if (flag) return { [flag[1]]: flag[2] === 'true' }
      const text = /→ (\w+) = "(.*)"\s*$/.exec(line)
      if (text) return { [text[1]]: text[2] }
      return {}
    }
    const recNow = () => readOnboardingFor(dataDir, feishuAgent.id)
    const agentNow = () => agentsMod.getAgent(dataDir, feishuAgent.id)
    // Q1 option 1 is "用默认名「<default>」(推荐)" where <default> is the agent's
    // CURRENT name — the name the page created it with.
    const defaultName = agentNow().name

    // Scenario A — digit 1 for the name, a FREE identity sentence (the model
    // polishes it), then digit 1 for reuse. Step 2 ships no table: the stand-in
    // reads the appendix instruction and stores the polished identity itself.
    startOnboarding(dataDir, { agentId: feishuAgent.id, channel: 'feishu', locale: 'zh' })
    const runA1 = await runMessage(11, '1')
    const promptA1 = await appendixFor(runA1.sessionId)
    const argsA1 = digitAnswer(promptA1, '1')
    const resA1 = await tools.get('agent-update')(argsA1, { sessionId: runA1.sessionId })
    const nameA1 = agentNow().name
    const stepA1 = recNow().step
    const runA2 = await runMessage(12, '日常助理，简洁一点')
    const promptA2 = await appendixFor(runA2.sessionId)
    // The pack stores what the model passes; the appendix asks the model to
    // POLISH, so the stand-in passes the polished identity.
    const polished = '日常助理：覆盖日常事务，回答简洁、先给结论。'
    const resA2 = await tools.get('agent-update')({ persona: polished }, { sessionId: runA2.sessionId })
    const personaA2 = agentNow().persona
    const stepA2 = recNow().step
    const runA3 = await runMessage(13, '1')
    const promptA3 = await appendixFor(runA3.sessionId)
    const argsA3 = digitAnswer(promptA3, '1')
    const resA3 = await tools.get('agent-update')(argsA3, { sessionId: runA3.sessionId })
    const reuseA3 = agentNow().reuseFatiaoSkills
    const doneA3 = recNow()
    const pendingA3 = pendingFor(dataDir, feishuAgent.id)
    const runA4 = await runMessage(14, '好的')
    const promptA4 = await appendixFor(runA4.sessionId)

    check("digit 1/1: Q1's digit resolves to the default name and records it (not the digit)", () => {
      assert.ok(promptA1.includes(`1. 用默认名「${defaultName}」(推荐)`), 'Q1-1 must name the current default')
      assert.ok(promptA1.includes('也可以回选项原文'), 'the appendix must accept the option label as an answer too')
      assert.deepEqual(argsA1, { name: defaultName }, `resolved=${JSON.stringify(argsA1)}`)
      assert.equal(resA1.name, defaultName)
      assert.equal(nameA1, defaultName, 'the RECORDED name must be the default, not "1"')
      assert.equal(stepA1, 'persona', 'the record must move on')
    })
    check('step 2 ships NO table: the appendix tells the model to invent the options and to store a polished identity', () => {
      assert.deepEqual(questionsIn(promptA2), ['persona', 'reuse'], 'current persona + next reuse')
      assert.ok(!/\d → persona/.test(promptA2), 'no pack digit table for step 2')
      assert.ok(promptA2.includes('最后一行固定是「自己描述」'), 'the escape hatch must be the LAST invented option')
      assert.ok(promptA2.includes('现编 3-4 个'), 'the model must invent 3-4 concrete options for this agent')
      assert.ok(promptA2.includes('你上一轮列给用户的第几个候选'), 'a step-2 digit resolves against the options the model listed')
      assert.ok(promptA2.includes('润色') && promptA2.includes('一到两句'), 'the model must polish a 1-2 sentence identity before storing')
      assert.ok(promptA2.includes('怎么说话'), 'the polish names tone/length')
      assert.equal(personaA2, polished, 'the polished identity is what lands on the record')
      assert.equal(resA2.persona, polished)
      assert.equal(stepA2, 'reuse')
    })
    check("digit 1/1: Q3's digit 1 resolves to reuse = true and finishes the record", () => {
      assert.deepEqual(argsA3, { reuseFatiaoSkills: true }, `resolved=${JSON.stringify(argsA3)}`)
      assert.equal(resA3.onboardingDone, true)
      assert.equal(reuseA3, true)
      assert.equal(doneA3.done, true)
      assert.equal(pendingA3, null)
    })
    check('after the third answer the appendix is gone', () => {
      assert.deepEqual(questionsIn(promptA4), [])
      assert.ok(!promptA4.includes('plugin_agent-bot_agent-update'))
    })

    // Scenario B — 2 / 4 (the escape hatch, with no pack mapping) / free text / 2.
    startOnboarding(dataDir, { agentId: feishuAgent.id, channel: 'feishu', locale: 'zh' })
    const personaBeforeB2 = agentNow().persona
    const runB1 = await runMessage(15, '2')
    const promptB1 = await appendixFor(runB1.sessionId)
    const argsB1 = digitAnswer(promptB1, '2')
    await tools.get('agent-update')(argsB1, { sessionId: runB1.sessionId })
    const nameB1 = agentNow().name
    const stepB1 = recNow().step
    const runB2 = await runMessage(16, '4')
    const promptB2 = await appendixFor(runB2.sessionId)
    const argsB2 = digitAnswer(promptB2, '4')
    const recB2 = recNow()
    const personaB2 = agentNow().persona
    const nameB2 = agentNow().name
    const runB3 = await runMessage(17, '说话轻松点，可以开玩笑')
    const promptB3 = await appendixFor(runB3.sessionId)
    await tools.get('agent-update')({ persona: '说话轻松点，可以开玩笑' }, { sessionId: runB3.sessionId })
    const personaB3 = agentNow().persona
    const stepB3 = recNow().step
    const runB4 = await runMessage(18, '2')
    const promptB4 = await appendixFor(runB4.sessionId)
    const argsB4 = digitAnswer(promptB4, '2')
    const resB4 = await tools.get('agent-update')(argsB4, { sessionId: runB4.sessionId })
    const reuseB4 = agentNow().reuseFatiaoSkills

    check("digit 2/4/2: Q1's digit 2 records 阿发", () => {
      assert.deepEqual(argsB1, { name: '阿发' }, `resolved=${JSON.stringify(argsB1)}`)
      assert.equal(nameB1, '阿发')
      assert.equal(stepB1, 'persona')
    })
    check("digit 2/4/2: Q2's escape hatch has NO mechanical mapping — the model waits, nothing is recorded", () => {
      assert.equal(argsB2, null, 'step 2 must not resolve a bare digit through a pack table')
      assert.ok(!/\d → persona/.test(promptB2), 'no pack digit table for step 2')
      assert.ok(promptB2.includes('不要调用 agent-update'), 'the appendix tells the model to wait for the description')
      assert.equal(nameB2, '阿发', 'the digit turn must not touch the name')
      assert.equal(personaB2, personaBeforeB2, 'the persona is untouched by the digit turn')
      assert.equal(recB2.step, 'persona', 'the persona question is still open')
      assert.equal(recB2.answered.persona, false, 'the record must not be advanced')
    })
    check('digit 2/4/2: the free sentence after the wait is what gets recorded', () => {
      assert.deepEqual(questionsIn(promptB3), ['persona', 'reuse'], 'the persona question is still the current one (reuse rides as next)')
      assert.equal(personaB3, '说话轻松点，可以开玩笑')
      assert.equal(stepB3, 'reuse')
    })
    check("digit 2/4/2: Q3's digit 2 records reuse = false and finishes the record", () => {
      assert.deepEqual(argsB4, { reuseFatiaoSkills: false }, `resolved=${JSON.stringify(argsB4)}`)
      assert.equal(resB4.onboardingDone, true)
      assert.equal(reuseB4, false)
    })

    // Scenario C — an out-of-range digit re-asks the same question, records nothing.
    startOnboarding(dataDir, { agentId: feishuAgent.id, channel: 'feishu', locale: 'zh' })
    const nameBeforeC = agentNow().name
    const runC1 = await runMessage(19, '9')
    const promptC1 = await appendixFor(runC1.sessionId)
    const argsC1 = digitAnswer(promptC1, '9')
    const recC1 = recNow()
    const nameC1 = agentNow().name
    const runC2 = await runMessage(20, '1')
    const promptC2 = await appendixFor(runC2.sessionId)
    const argsC2 = digitAnswer(promptC2, '1')
    await tools.get('agent-update')(argsC2, { sessionId: runC2.sessionId })
    const stepC2 = recNow().step

    check('an out-of-range digit has no mapping: nothing is recorded and the same question stays', () => {
      assert.equal(argsC1, null, 'a digit outside the list must not resolve')
      assert.ok(!promptC1.includes('9 →'), 'no mapping line may exist for digit 9')
      assert.ok(promptC1.includes('再问一遍') && promptC1.includes('不要猜'), 'the appendix says to re-ask, not guess')
      assert.equal(nameC1, nameBeforeC, 'the record must be untouched')
      assert.deepEqual(recC1.answered, { name: false, persona: false, reuse: false })
      assert.equal(recC1.step, 'name')
    })
    check('the out-of-range turn re-asks Q1 unchanged, and the next valid digit still lands', () => {
      assert.ok(promptC2.includes(`1. 用默认名「${nameBeforeC}」(推荐)`) && promptC2.includes('4. 自己起一个'), 'the same Q1 with the same options')
      assert.deepEqual(argsC2, { name: nameBeforeC })
      assert.equal(stepC2, 'persona')
    })

    // ── 5c. v12 — the REPORTED sequence as ONE scripted run ────────────────
    //
    // The agent was created through the modal (browser half) with reuse ON. Now
    // it gets three onboarding turns (name digit → polished identity → digit 2 =
    // only its own skills — the answer that FLIPS the run skill set) and then a
    // fourth, normal message IMMEDIATELY after. A fake agent seat stands in for
    // the host+model: it reads the appendix the REAL extension assembled,
    // lands the answer through the REAL agent-update tool and spools its reply
    // through the REAL PORT B hooks. The observable contract is what the
    // reported bug broke: every run settles ok, one reply per turn reaches the
    // peer, and the 处理失败（cancelled） failure path never fires.
    const globalSkillDir = join(dataRoot, 'agent', 'skills', 'e2e-global')
    mkdirSync(globalSkillDir, { recursive: true })
    writeFileSync(join(globalSkillDir, 'SKILL.md'), '---\nname: e2e-global\ndescription: e2e global skill\n---\n\n# e2e-global\n')
    await call('agentsUpdate', { agentId: feishuAgent.id, patch: { name: '飞书 agent', persona: '', reuseFatiaoSkills: true } })
    startOnboarding(dataDir, { agentId: feishuAgent.id, channel: 'feishu', locale: 'zh' })

    const seatRuns = []
    fakeAgentRun = async (args) => {
      const hooks = hooksFor(args.sessionId)
      const assembled = await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
      const prompt = String(assembled && assembled.systemPrompt ? assembled.systemPrompt : '')
      const context = readSessionContext(dataDir, args.sessionId)
      const rec = context ? pendingFor(dataDir, context.agentId) : null
      let reply = ''
      if (rec && rec.step === 'name') {
        await tools.get('agent-update')(digitAnswer(prompt, String(args.goal).trim()), { sessionId: args.sessionId })
        reply = '名字收到。'
      } else if (rec && rec.step === 'persona') {
        await tools.get('agent-update')({ persona: '负责代码审查：先给结论，再列理由。' }, { sessionId: args.sessionId })
        reply = '身份收到。'
      } else if (rec && rec.step === 'reuse') {
        await tools.get('agent-update')(digitAnswer(prompt, String(args.goal).trim()), { sessionId: args.sessionId })
        reply = '设置收到。'
      } else {
        reply = '这是新消息的处理结果。'
      }
      await hooks.get('message_end')({ message: { role: 'assistant', content: [{ type: 'text', text: reply }] } })
      await hooks.get('agent_settled')({})
      const run = { args, prompt, reply, result: { ok: true }, skillPaths: Array.isArray(args.skillPaths) ? args.skillPaths : [] }
      seatRuns.push(run)
      return run.result
    }

    const sendsBeforeScript = platform.sends.length
    const seatBefore = seatRuns.length
    check('no proactive send ever hit the fake platform before any inbound run (zero /im/v1/messages requests)', () => {
      assert.equal(sendsBeforeScript, 0, JSON.stringify(platform.sends))
    })
    // Turns 1-2 one at a time: the appendix contract is asserted per turn.
    sock.message(eventFrame({ messageId: 'om_v12_1', eventId: 'ev_v12_1', chatId: 'oc_e2e', text: '1' }))
    await waitFor(() => seatRuns.length === seatBefore + 1, 'the v12 run for turn 1', 10000)
    sock.message(eventFrame({ messageId: 'om_v12_2', eventId: 'ev_v12_2', chatId: 'oc_e2e', text: '我是负责代码审查的' }))
    await waitFor(() => seatRuns.length === seatBefore + 2, 'the v12 run for turn 2', 10000)
    // Turn 3 is the own-skills answer that flips the run skill set; as soon as
    // it has settled, the very next message starts the run that follows it.
    // (Chained after turn 3 so the host sees the identity change, exactly like
    // the reported sequence: onboarding finishes, then the next message.)
    sock.message(eventFrame({ messageId: 'om_v12_3', eventId: 'ev_v12_3', chatId: 'oc_e2e', text: '2' }))
    await waitFor(() => seatRuns.length === seatBefore + 3, 'the v12 run for turn 3', 10000)
    // IMMEDIATELY: the very next inbound starts the run that follows the flip.
    sock.message(eventFrame({ messageId: 'om_v12_4', eventId: 'ev_v12_4', chatId: 'oc_e2e', text: '帮我看看这段代码' }))
    await waitFor(() => seatRuns.length === seatBefore + 4, 'the v12 run for turn 4', 15000)

    const sr1 = seatRuns[seatBefore]
    const sr2 = seatRuns[seatBefore + 1]
    const sr3 = seatRuns[seatBefore + 2]
    const sr4 = seatRuns[seatBefore + 3]
    check('v12 scripted run: all four inbound messages reached the fake agent in order', () => {
      assert.equal(seatRuns.length, seatBefore + 4, `runs=${seatRuns.length}`)
      assert.deepEqual(
        seatRuns.slice(seatBefore).map((r) => String(r.args.goal).trim()),
        ['1', '我是负责代码审查的', '2', '帮我看看这段代码'],
      )
    })
    check('the scripted run chains the questions (current + next) and stops after the third', () => {
      assert.deepEqual(questionsIn(sr1.prompt), ['name', 'persona'], 'turn 1 carries the name + the next question')
      assert.deepEqual(questionsIn(sr2.prompt), ['persona', 'reuse'], 'turn 2 carries the identity + the next question')
      assert.deepEqual(questionsIn(sr3.prompt), ['reuse'], 'the last step carries no next question')
      assert.deepEqual(questionsIn(sr4.prompt), [], 'and after the third answer nothing is left')
    })
    check('v12 scripted run: the reuse flip changed the run skill set BEFORE the fourth run', () => {
      assert.ok(sr1.skillPaths.includes(globalSkillDir), `run1=${JSON.stringify(sr1.skillPaths)}`)
      assert.ok(sr2.skillPaths.includes(globalSkillDir), `run2=${JSON.stringify(sr2.skillPaths)}`)
      assert.ok(sr3.skillPaths.includes(globalSkillDir), `run3=${JSON.stringify(sr3.skillPaths)}`)
      assert.ok(!sr4.skillPaths.includes(globalSkillDir), `run4=${JSON.stringify(sr4.skillPaths)}`)
      assert.notDeepEqual(sr3.skillPaths, sr4.skillPaths, 'the identity change must be visible to the host')
    })
    check('v12 scripted run: the three answers landed as values (default name, polished identity, own skills only)', () => {
      const finalAgent = agentsMod.getAgent(dataDir, feishuAgent.id)
      assert.equal(finalAgent.name, '飞书 agent')
      assert.equal(finalAgent.persona, '负责代码审查：先给结论，再列理由。')
      assert.equal(finalAgent.reuseFatiaoSkills, false)
      assert.equal(readOnboardingFor(dataDir, feishuAgent.id).done, true)
    })
    check('v12 scripted run: the fourth run settles ok — no cancelled event, no failure notice', () => {
      for (const run of [sr1, sr2, sr3, sr4]) assert.equal(run.result.ok, true, JSON.stringify(run.result))
      const sent = platform.sends.slice(sendsBeforeScript)
      for (const item of sent) {
        assert.ok(!/处理失败|cancelled/i.test(String(item.body)), `failure notice sent: ${String(item.body).slice(0, 200)}`)
      }
      const queued = outboxEntries()
      for (const entry of queued) {
        assert.ok(!/处理失败|cancelled/i.test(String(entry.text || entry.caption || entry.path || '')), `failure queued: ${JSON.stringify(entry)}`)
      }
      const ring = services.get('status')({}).events || []
      const failed = ring.filter((e) => e && e.reason === 'run-failed')
      assert.deepEqual(failed, [], `run-failed entries: ${JSON.stringify(failed)}`)
    })
    check('v12 scripted run: exactly one reply per turn reached the peer (the fourth is its run answer)', () => {
      const sent = platform.sends.slice(sendsBeforeScript)
      assert.equal(sent.length, 4, `sends=${JSON.stringify(sent.map((s) => String(s.body).slice(0, 160)))}`)
      const hits = sent.filter((s) => String(s.body).includes('这是新消息的处理结果。'))
      assert.equal(hits.length, 1, `replies=${JSON.stringify(sent.map((s) => String(s.body).slice(0, 160)))}`)
      assert.equal(outboxEntries().length, 0, 'no reply may sit undelivered in the outbox')
    })

    // ── 6. nobody ever sent proactively ──
    check('no channel outbox holds anything either', () => {
      for (const ch of ['feishu', 'wechat']) {
        const f = join(dataDir, 'channels', ch, 'outbox.json')
        const raw = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : []
        const n = Array.isArray(raw) ? raw.length : (raw.entries || []).length
        assert.equal(n, 0, `${ch} outbox has ${n} entries`)
      }
    })
    check('no LLM naming was ever attempted (completeOnce never called)', () => {
      assert.equal(hostCalls.filter((c) => c.name === 'completeOnce').length, 0)
    })

    // A failed create must not leave a bound-but-unconfigured agent behind.
    // (The old trigger — the now-removed single-account exclusivity refusal —
    // is gone: 微信/Signal are multi-bot, one per agent, so the rollback path is
    // driven by a deterministic failure instead: an unknown channel must refuse
    // AFTER the agent row exists.)
    const agentsBeforeFailed = agentsMod.listAgents(dataDir).length
    const wechatBindingsBefore = bindingsMod.listBindings(dataDir).filter((b) => b.channel === 'wechat').length
    let failedCreate = null
    try {
      await call('agentCreateWithChannel', { channel: 'no-such-channel', locale: 'zh' })
    } catch (e) {
      failedCreate = e
    }
    check('a failed create rolls the fresh agent back (no ghost, no new binding)', () => {
      assert.ok(failedCreate, 'creating an agent on an unknown channel must fail')
      assert.equal(agentsMod.listAgents(dataDir).length, agentsBeforeFailed, 'a ghost agent was left behind')
      assert.equal(
        bindingsMod.listBindings(dataDir).filter((b) => b.channel === 'wechat').length,
        wechatBindingsBefore,
        'the failed create must not add a binding',
      )
    })

    // ── SESSION TITLE name-change (#2, page half): the browser half renamed a
    //    DIFFERENT agent (微信甲). The rename backfill is fire-and-forget, so give
    //    it a beat then snapshot — an agent with zero known conversations must be a
    //    clean no-op (no stray title invented for some other row).
    await sleep(1500)
    const strayTitles = titledSessionIds().filter((id) => String(sessionTitles.get(id) || '').startsWith('微信甲'))
    check('renaming an agent with no known conversations writes no stray title', () => {
      assert.deepEqual(strayTitles, [], `stray title rows: ${JSON.stringify([...sessionTitles.entries()])}`)
    })

    // A real not-allowed drop: the runtime reports it to the diagnostics ring
    // and records the sender; no run happens (and no error is thrown at anyone).
    const runsBeforeStranger = agentRuns().length
    sock.message(eventFrame({ messageId: 'om_stranger', eventId: 'ev_stranger', chatId: 'oc_stranger', sender: 'ou_stranger_e2e', text: 'hi' }))
    await waitFor(() => {
      const st = services.get('status')({})
      return (st.events || []).some((e) => e && e.reason === 'not-allowed')
    }, 'the not-allowed ring entry', 8000)
    const channelStatus = await call('channelCall', { channel: 'feishu', method: 'status', args: {} })
    check('a stranger DM is dropped as not-allowed (ring entry + denied sender), never as an error', async () => {
      assert.equal(agentRuns().length, runsBeforeStranger, 'a denied sender must not run')
      const bot = (channelStatus.bots || []).find((b) => String(b.id) === String(binding.botId))
      assert.ok(bot && bot.denied && String(bot.denied.id) === 'ou_stranger_e2e', `denied=${JSON.stringify(bot && bot.denied)}`)
      const ring = services.get('status')({}).events || []
      const drop = ring.filter((e) => e && e.reason === 'not-allowed')
      assert.ok(drop.length >= 1)
      assert.equal(String(drop[0].detail || '').includes('not-allowed'), false, 'no bare machine token as detail')
    })

    // Lark brand naming (the other feishu entry): <brand label> agent.
    const created = await call('agentCreateWithChannel', { channel: 'feishu', brand: 'lark', locale: 'zh' })
    check('the Lark entry creates a Lark agent (brand label, not the combined picker label)', () => {
      assert.equal(created.name, 'Lark agent')
    })
    await call('agentsRemove', { agentId: created.agentId })
    check('cleanup removed the throwaway agent + its binding', () => {
      assert.ok(!agentsMod.listAgents(dataDir).some((a) => a.id === created.agentId))
    })

    // ── SESSION TITLE rename (#2, page half): `agentsUpdate` (the browser half's
    //    exact call) on an agent that OWNS a known conversation must backfill every
    //    one of its rows. 飞书 agent was renamed to 小飞 earlier, but 飞书 agent owns
    //    the feishu conversation, so this closes the loop: after the page-side rename
    //    the row follows the NEW name on its own (fire-and-forget backfill). ──
    const renameTargetSid = run1.sessionId
    await call('agentsUpdate', { agentId: feishuAgent.id, patch: { name: '飞书大管家' } })
    await waitFor(() => sessionTitles.get(renameTargetSid) === '飞书大管家 · 飞书', 'the page rename to reach the row', 8000)
    const pageRenamedTitle = sessionTitles.get(renameTargetSid)
    check('agentsUpdate renames every known conversation row (page-side name change)', () => {
      assert.equal(pageRenamedTitle, '飞书大管家 · 飞书')
    })
    // Restore the name the v12 script below asserts (checks run at flush, so the
    // record must read 飞书 agent by then). The rename backfill is idempotent.
    await call('agentsUpdate', { agentId: feishuAgent.id, patch: { name: '飞书 agent' } })
    await waitFor(() => sessionTitles.get(renameTargetSid) === '飞书 agent · 飞书', 'the name restore to reach the row', 8000)
  } catch (e) {
    check('onboarding half completes', () => {
      throw e
    })
  }
} else if (browserOut && browserOut.error) {
  check('browser half completed', () => {
    throw new Error(browserOut.error)
  })
}

await runChecks()

try {
  dispose()
} catch {
  /* best-effort */
}
server.close()
try {
  rmSync(home, { recursive: true, force: true })
} catch {
  /* profile may still be held */
}
try {
  rmSync(sandbox, { recursive: true, force: true })
} catch {
  /* best-effort */
}
if (stderr.trim() && fail > 0) console.error(`chrome stderr: ${stderr.split('\n').slice(-3).join(' | ')}`)

console.log(`\nuiE2e.selfcheck: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
