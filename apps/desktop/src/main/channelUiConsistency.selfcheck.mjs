#!/usr/bin/env node
// channelUiConsistency.selfcheck — the agent-bot pack's renderer/backend contract.
//
// The five standalone channel packs (wechat / telegram / qq / feishu / signal)
// are gone: one pack (`agent-bot`) ships ONE ui/client.js with a section per
// channel and one adapter under channels/<id>/ per channel. Each channel's own
// selfcheck proves its transport; this file is the cross-channel gate:
//
//   1. ui/client.js evaluates through `new Function('React','antd', src)` (the
//      host wrapper) and registers plugin.config / shell.main.plugin /
//      shell.nav.item, all with id === registrant === 'agent-bot';
//   2. every channel directory has exactly one `// ── channel: <id> ──` section
//      marker in the file (a missing section = a placeholder shipped as a page);
//   3. PORT A legality: every pack-level `call('name')` is registered by
//      backend.js and every `channelCall(<channel>, <method>)` names a real
//      channel directory and a method its adapter actually serves; the two
//      converted channels (wechat / signal) are PER ACCOUNT — every bots* call
//      carries a botId and the channel-level logout is never used;
//   4. exactly one antd.Modal (the v6 create flow); no Modal.confirm / window.confirm;
//   5. user-facing copy carries no internal words;
//   6. one QR vocabulary: the wire is qr:{size,rows}, the pack root owns the
//      single qr.js, and the UI draws it with the run-length rect QrView.
//
// Fully offline: source + a stub React/antd; nothing renders, nothing connects.
//
// Run: node apps/desktop/src/main/channelUiConsistency.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACKS_DIR = resolve(HERE, '..', '..', 'resources', 'plugins')
const PACK = join(PACKS_DIR, 'agent-bot')
const SLUG = 'agent-bot'
const SEATS = ['plugin.config', 'shell.main.plugin', 'shell.nav.item']
// Mirror of the host's PORT A regex (hostBridge.registerService).
const SERVICE_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
const CHANNELS = ['feishu', 'qq', 'signal', 'telegram', 'wechat']

let failed = 0
function check(label, fn) {
  try {
    fn()
    console.log('ok -', label)
  } catch (e) {
    failed++
    console.error('FAIL -', label, ':', e && e.message ? e.message : e)
  }
}

const uiSource = () => readFileSync(join(PACK, 'ui', 'client.js'), 'utf8')
const packJsFiles = (dir = PACK) =>
  readdirSync(dir)
    .filter((n) => n.endsWith('.js'))
    .map((n) => [n, readFileSync(join(dir, n), 'utf8')])

// ── 1. the host wrapper + seat ids ───────────────────────────────────────────

function evaluateSeats() {
  const source = uiSource()
  const registered = []
  const slots = {
    register: (opts) => {
      registered.push(opts)
      return () => {}
    },
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const antdStub = new Proxy({}, { get: () => antdStub })
  const ctx = {
    slots,
    t: (key) => key,
    chrome: { get: () => true },
    settings: { locale: 'en' },
    host: { call: async () => ({ ok: true }) },
    config: {},
    assets: {},
    fatiao: {},
    net: {},
  }
  const half = new Function('React', 'antd', source)(React, antdStub)
  const dispose = half(ctx)
  if (typeof dispose === 'function') dispose()
  return registered
}

check('ui/client.js evaluates through new Function and registers its three seats with id = agent-bot', () => {
  const registered = evaluateSeats()
  const bySeat = new Map(registered.map((e) => [String(e && e.name), e]))
  for (const seat of SEATS) {
    const hit = bySeat.get(seat)
    assert.ok(hit, `missing seat '${seat}'`)
    assert.equal(hit.id, SLUG, `${seat} id must equal the slug`)
    assert.equal(hit.registrant, SLUG, `${seat} registrant must equal the slug`)
  }
  assert.deepEqual([...bySeat.keys()].sort(), [...SEATS].sort(), 'no extra seats')
})

// ── 2. one section marker per channel directory ──────────────────────────────

check('every channel directory has exactly one section marker in the UI', () => {
  const dirs = readdirSync(join(PACK, 'channels'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(PACK, 'channels', e.name, 'index.js')))
    .map((e) => e.name)
    .sort()
  assert.deepEqual(dirs, CHANNELS, `the five channel adapters must exist (got ${dirs.join(', ')})`)
  const src = uiSource()
  for (const id of dirs) {
    const marker = `// ── channel: ${id} ──`
    const count = src.split(marker).length - 1
    assert.equal(count, 1, `exactly one '${marker}' marker expected, found ${count}`)
  }
})

// ── 3. PORT A legality ───────────────────────────────────────────────────────

/** Service names the pack backend registers. */
function registeredPackServices() {
  const names = new Set()
  for (const [, src] of packJsFiles()) {
    for (const m of src.matchAll(/registerService\('([^']+)'/g)) names.add(m[1])
  }
  return names
}

/** Service names one channel adapter serves (`const services = { … }`). */
function registeredChannelMethods(channel) {
  const src = readFileSync(join(PACK, 'channels', channel, 'index.js'), 'utf8')
  const names = new Set()
  const i = src.indexOf('const services = {')
  assert.ok(i >= 0, `${channel}: no services map`)
  const end = src.indexOf('\n  }', i)
  const block = src.slice(i, end < 0 ? undefined : end)
  for (const m of block.matchAll(/^\s{2,6}(?:'([^']+)'|([a-zA-Z][a-zA-Z0-9_]*))\s*:/gm)) names.add(m[1] ?? m[2])
  return names
}

check('every pack-level PORT A call is host-legal and registered in backend.js', () => {
  const registered = registeredPackServices()
  assert.ok(registered.size >= 5, `expected several PORT A services, found ${registered.size}`)
  const ui = uiSource()
  const calls = new Set()
  for (const m of ui.matchAll(/(?<!callChannel\()(?<!Channel\()\bcall\(\s*'([^']+)'/g)) calls.add(m[1])
  assert.ok(calls.size >= 6, `expected several pack PORT A calls, found ${calls.size}`)
  for (const name of calls) {
    assert.match(name, SERVICE_RE, `host gate rejects PORT A name '${name}'`)
    assert.ok(registered.has(name), `ui calls '${name}' but backend.js registers [${[...registered].join(', ')}]`)
  }
  for (const name of registered) assert.match(name, SERVICE_RE, `backend registers an illegal name '${name}'`)
})

check('every channelCall names a real channel + a method that channel serves', () => {
  const ui = uiSource()
  const calls = [...ui.matchAll(/callChannel\(\s*'([a-z0-9-]+)'\s*,\s*'([a-zA-Z][a-zA-Z0-9_]*)'/g)].map((m) => [m[1], m[2]])
  assert.ok(calls.length >= 20, `expected the panels to call their adapters, found ${calls.length}`)
  const methods = new Map(CHANNELS.map((c) => [c, registeredChannelMethods(c)]))
  for (const [channel, method] of calls) {
    assert.ok(CHANNELS.includes(channel), `channelCall names unknown channel '${channel}'`)
    assert.match(method, SERVICE_RE, `illegal channel method '${method}'`)
    assert.ok(methods.get(channel).has(method), `channelCall('${channel}', '${method}') but ${channel} serves [${[...methods.get(channel)].join(', ')}]`)
  }
  // Every channel is actually reachable from the UI (a channel without a panel
  // would silently fall back to the generic binder).
  for (const channel of CHANNELS) {
    assert.ok(calls.some(([c]) => c === channel), `no channelCall for '${channel}' in the UI`)
  }
  const map = ui.match(/const CHANNEL_PANELS = \{([\s\S]*?)\}/)
  assert.ok(map, 'CHANNEL_PANELS map missing')
  for (const channel of CHANNELS) assert.ok(map[1].includes(`${channel}:`), `CHANNEL_PANELS has no ${channel} entry`)
})

check('wechat / signal are per-account (多账号 = 多 bot): own record only, no pool, no channel-level logout, no cap copy', () => {
  const ui = uiSource()
  for (const channel of ['wechat', 'signal']) {
    // A channel-level logout would kill EVERY account of the channel — the UI
    // must remove/reconnect ONE account at a time, by id.
    assert.ok(
      !new RegExp(`callChannel\\(\\s*'${channel}'\\s*,\\s*'logout'`).test(ui),
      `${channel}: the UI must not call the channel-level logout`,
    )
    assert.ok(
      new RegExp(`callChannel\\(\\s*'${channel}'\\s*,\\s*'botsRemove'\\s*,\\s*\\{\\s*botId:`).test(ui),
      `${channel}: removal must be addressed to one account (botId)`,
    )
    assert.ok(new RegExp(`callChannel\\(\\s*'${channel}'\\s*,\\s*'botsSetEnabled'`).test(ui), `${channel}: enable is per account`)
    assert.ok(new RegExp(`callChannel\\(\\s*'${channel}'\\s*,\\s*'botsReconnect'`).test(ui), `${channel}: reconnect is per account`)
    assert.ok(new RegExp(`callChannel\\(\\s*'${channel}'\\s*,\\s*'botsAdd'`).test(ui), `${channel}: 添加账号 goes through botsAdd`)
  }
  // The account rows come from the channel's own records — never an index.
  const botOfBody = ui.slice(ui.indexOf('const botOf = (snap, botId)'), ui.indexOf('const snapshotReady'))
  assert.ok(botOfBody.length > 0, 'botOf is missing')
  assert.equal(/bots\[0\]/.test(botOfBody), false, 'botOf resolves by id only (no silent bots[0] fallback)')
  // The cap is gone globally (maxBots: 0 = 不设上限) — no cap copy may be rendered.
  assert.equal(/maxBots/.test(ui), false, 'the UI never renders an account cap')
  assert.equal(/最多\s*\d+\s*个(账号|微信号|机器人|手机号)/.test(ui), false, 'no “最多 N 个” cap copy')
  // 多账号 = 多 bot（用户定版 2026-10-01）：面板只渲染**本智能体自己那一条**记录，
  // 界面上不存在「账号池」——没有共享行工厂、没有渠道级账号列表、没有 添加账号 /
  // 选用 / 未绑定 这类复用入口。配对永远是「配一个新的 bot」（上面的 botsAdd），
  // 所以这里反向锁死：池时代的三个标记一旦回来就红。
  assert.equal(ui.includes('accountRowEl'), false, 'the account-pool row factory must be gone (多账号 = 多 bot)')
  assert.equal(ui.includes('const accountRows ='), false, 'the account-pool list must be gone (多账号 = 多 bot)')
  assert.equal(
    /tk\('(wx|sg)\.(add|account|accounts|noAccounts|bound|unbound|openLogin|qrScaned|disconnect|use)'\)/.test(ui),
    false,
    'no account-pool copy may be referenced',
  )
  assert.equal(/tk\('ch\.(use|unbound|taken|check)'\)/.test(ui), false, 'no adoption/pool copy may be referenced')
  // Each panel resolves its OWN record by id (never by index) — the shape the
  // single-bot channels use. botOf's own no-bots[0] guard is asserted above.
  assert.ok(
    (ui.match(/botOf\(status,\s*(botId|cur\.botId|qr && qr\.botId|pair && pair\.botId)/g) || []).length >= 2,
    'both panels must resolve their own record by botId',
  )
})

check('the page root scrolls (the host .ft-main is overflow:hidden)', () => {
  const ui = uiSource()
  assert.ok(/overflowY: 'auto'/.test(ui), 'the page must keep its own scroll container')
  assert.ok(/height: '100%'/.test(ui), 'the scroll container must be height-capped')
})

// ── 4. one modal (the create flow); popups banned ────────────────────────────

check('the create flow is an antd.Modal; no Modal.confirm / window.confirm in the pack UI', () => {
  const ui = uiSource()
  // v6: creation is a modal; every other flow stays inline. The number of
  // `antd.Modal` references is one (the destructured component).
  assert.ok(/antd\.Modal\b/.test(ui), 'the create flow must be an antd Modal')
  assert.equal((ui.match(/\bantd\.Modal\b/g) || []).length, 1, 'only the create flow may hold a Modal')
  assert.ok(!/\bModal\s*\.\s*(?:confirm|info|success|error|warning|destroyAll)\b/.test(ui), 'Modal.* must not appear')
  assert.ok(!/window\.confirm\s*\(/.test(ui), 'window.confirm must not appear')
})

// ── 5. copy tables ───────────────────────────────────────────────────────────

check('user-facing copy carries no internal words', () => {
  const BAD = /(插件|随包|工坊|打包|plugin|bundled|workshop|seed|packaging)/i
  const src = uiSource()
  const blocks = [...src.matchAll(/copy\(\s*\{[\s\S]*?\},\s*\{[\s\S]*?\},\s*\)/g)].map((m) => m[0])
  assert.ok(blocks.length >= 5, `expected one copy block per channel, found ${blocks.length}`)
  const agentTable = src.slice(src.indexOf('const COPY = {'), src.indexOf('const copy = ('))
  assert.ok(agentTable.length > 500, 'the agent-level copy table looks empty')
  for (const block of [agentTable, ...blocks]) {
    const hit = block.match(BAD)
    assert.ok(!hit, `internal word '${hit && hit[0]}' in user-facing copy`)
  }
})

// ── 6. one QR vocabulary ─────────────────────────────────────────────────────

check('exactly one qr.js at the pack root; channels pair through ../../qr.js', () => {
  const copies = []
  for (const [name] of packJsFiles()) if (name === 'qr.js') copies.push('root')
  for (const channel of CHANNELS) {
    for (const [name] of packJsFiles(join(PACK, 'channels', channel))) if (name === 'qr.js') copies.push(channel)
  }
  assert.deepEqual(copies, ['root'], `qr.js copies: ${copies.join(', ')}`)
  for (const channel of ['qq', 'feishu', 'signal', 'wechat']) {
    const files = packJsFiles(join(PACK, 'channels', channel))
    const consumer = files.find(([, src]) => /import\s*\{[^}]*qrMatrixText[^}]*\}\s*from\s*'\.\.\/\.\.\/qr\.js'/.test(src))
    assert.ok(consumer, `${channel}: no module imports qrMatrixText from ../../qr.js`)
  }
})

check('no data: URL QR name survives on any wire path', () => {
  const scan = (dir) => packJsFiles(dir)
  for (const [file, src] of [...scan(PACK), ...CHANNELS.flatMap((c) => scan(join(PACK, 'channels', c)))]) {
    assert.ok(!/qrDataUrl|qrcodeDataUrl|qrSvgDataUrl/.test(src), `${file}: legacy data-URL QR name survives`)
    for (const line of src.split('\n')) {
      if (!/data:image/.test(line)) continue
      const t = line.trim()
      const isComment = t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')
      assert.ok(isComment, `${file}: data: URL in code: ${t}`)
    }
  }
})

check('every channel with a QR flow draws it with the run-length rect QrView', () => {
  const ui = uiSource()
  const i = ui.indexOf('const QrView')
  assert.ok(i >= 0, 'QrView not found')
  const bodyStart = ui.indexOf('=> {', i)
  let depth = 0
  let block = ''
  for (let k = bodyStart + 3; k < ui.length; k++) {
    if (ui[k] === '{') depth++
    else if (ui[k] === '}') {
      depth--
      if (depth === 0) {
        block = ui.slice(i, k + 1)
        break
      }
    }
  }
  for (const marker of [
    "row[x] !== '1'",
    "while (x + run < size && row[x + run] === '1') run += 1",
    "rects.push(h('rect', { key: y + ':' + x, x: x, y: y, width: run, height: 1 }))",
    "viewBox: '0 0 ' + size + ' ' + size",
  ]) {
    assert.ok(block.includes(marker), `QrView is missing the run-length rect marker: ${marker}`)
  }
  // The four pairing channels all render a matrix.
  for (const marker of ["QrView({ qr: start.qr", "QrView({ qr: pair.matrix", "QrView({ qr: pair.qr", "QrView({ qr: qr.matrix"]) {
    assert.ok(ui.includes(marker), `QrView call missing: ${marker}`)
  }
})

console.log(`\nchannelUiConsistency: ${failed === 0 ? 'all passed' : `${failed} failed`}`)
process.exit(failed === 0 ? 0 : 1)
