// weixin/ui.selfcheck.mjs — rendered-UI behaviour harness for the WeChat
// channel pack. pluginPacks.selfcheck only dry-runs client.js syntax with inert
// stubs; nothing there renders the registered seats, so silent regressions (a
// duplicated allowlist block, a save payload that drops or invents config keys,
// a page that lost its scroll container, copy that leaks the wrong language)
// would ship unseen. This file mounts the real client.js with a tiny hook
// runtime and drives the settings form.
//
// Contract under test (pack is pure ESM, no deps — harness keeps it that way):
//   - three seats only: plugin.config / shell.main.plugin / shell.nav.item,
//     all with id 'wechat-channel'
//   - the detail page scrolls itself (host .ft-main is overflow:hidden)
//   - exactly one Switch (channel on/off) + one Select (progress level), both
//     disabled until `status` resolves
//   - zh locales render Chinese; anything else renders English, never a raw
//     `plugin.wechat-channel.*` key, and the copy table carries no dev words
//   - every save goes through the pack's PORT A services (globalSet/personaSet),
//     never window.api.pluginsSetConfig, so the token-holding config is never
//     round-tripped (the token stays on disk across saves)
//
// Run: node apps/desktop/resources/plugins/wechat-channel/ui.selfcheck.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { qrMatrixText } from './qr.js'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const clientSrc = readFileSync(join(PACK_DIR, 'ui', 'client.js'), 'utf8')
const declaredKeys = JSON.parse(readFileSync(join(PACK_DIR, 'options.json'), 'utf8')).options.map((o) => o.key)

let passed = 0
const ok = (cond, label) => {
  assert.ok(cond, label)
  passed += 1
}
const eq = (a, b, label) => {
  assert.equal(a, b, label)
  passed += 1
}
const deepEq = (a, b, label) => {
  assert.deepEqual(a, b, label)
  passed += 1
}

// ── antd stub ───────────────────────────────────────────────────────────────
// Element types are plain strings so the tree walker can find them by identity.
const stubAntd = {
  Typography: { Text: 'span' },
  Button: 'button',
  Switch: 'input',
  Select: 'select',
  Radio: { Group: 'div' },
  InputNumber: 'input',
  Input: { TextArea: 'textarea' },
  Popconfirm: 'div',
}

// ── minimal hook runtime ────────────────────────────────────────────────────
// Inert stubs (like pluginPacks') return the initial state forever, so the pack
// page would never leave its mount frame. This runtime keeps hook slots across
// renders and runs useEffect cleanups on unmount, which is enough to let the
// status refresh resolve and the tree re-render.

function createReactRuntime() {
  const current = { rt: null }
  const sameDeps = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const rtNow = () => {
    if (!current.rt) throw new Error('hook called outside a render')
    return current.rt
  }

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState(init) {
      const rt = rtNow()
      const i = rt.cursor++
      if (!(i in rt.slots)) rt.slots[i] = { value: typeof init === 'function' ? init() : init }
      const slot = rt.slots[i]
      return [
        slot.value,
        (next) => {
          slot.value = typeof next === 'function' ? next(slot.value) : next
        },
      ]
    },
    useRef(init) {
      const rt = rtNow()
      const i = rt.cursor++
      if (!(i in rt.slots)) rt.slots[i] = { value: { current: init } }
      return rt.slots[i].value
    },
    useCallback(fn, deps) {
      const rt = rtNow()
      const i = rt.cursor++
      const prev = rt.slots[i]
      if (prev && sameDeps(prev.deps, deps)) return prev.fn
      rt.slots[i] = { fn, deps }
      return fn
    },
    useEffect(fn, deps) {
      const rt = rtNow()
      const i = rt.cursor++
      const prev = rt.slots[i]
      if (!prev || !sameDeps(prev.deps, deps)) rt.pending.push({ i, fn, deps })
    },
  }

  const mount = (Component, props) => {
    const rt = { slots: [], cursor: 0, pending: [], cleanups: new Map() }
    let tree = null
    const flush = () => {
      const queue = rt.pending
      rt.pending = []
      for (const { i, fn, deps } of queue) {
        const prevCleanup = rt.cleanups.get(i)
        if (typeof prevCleanup === 'function') {
          rt.cleanups.delete(i)
          try {
            prevCleanup()
          } catch {
            /* teardown is not the subject */
          }
        }
        rt.slots[i] = { deps }
        const cleanup = fn()
        if (typeof cleanup === 'function') rt.cleanups.set(i, cleanup)
      }
    }
    const render = () => {
      rt.cursor = 0
      rt.pending = []
      const prev = current.rt
      current.rt = rt
      try {
        tree = Component(props || {})
      } finally {
        current.rt = prev
      }
      flush()
      return tree
    }
    render()
    return {
      tree: () => tree,
      render,
      unmount: () => {
        for (const cleanup of rt.cleanups.values()) {
          try {
            cleanup()
          } catch {
            /* ignore */
          }
        }
        rt.cleanups.clear()
      },
    }
  }

  return { React, mount }
}

const runtime = createReactRuntime()
const pump = async (rounds = 8) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0))
}

// The pack's `register` helper logs a console.error when a seat fails to
// register; nothing on this page may log one (checked at the end of the run).
const consoleErrors = []
const realConsoleError = console.error
console.error = (...args) => {
  consoleErrors.push(args.map((a) => String(a)).join(' '))
  realConsoleError(...args)
}

// ── tree helpers ────────────────────────────────────────────────────────────

function walk(node, visit) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}
const elementsOf = (tree, type) => {
  const out = []
  walk(tree, (n) => {
    if (n.type === type) out.push(n)
  })
  return out
}
const leaves = (tree) => {
  const out = []
  walk(tree, (n) => {
    for (const c of n.children || []) if (typeof c === 'string' || typeof c === 'number') out.push(c)
  })
  return out
}
const textOf = (tree) => JSON.stringify(tree)

// ── host stubs ──────────────────────────────────────────────────────────────

function makeCtx(opts = {}) {
  const calls = []
  const personaSaves = []
  const globalSaves = []
  const config = opts.config || {}
  const host = {
    call: (method, args) => {
      calls.push(method)
      if (method === 'status') return opts.pendingStatus ? new Promise(() => {}) : Promise.resolve(opts.status || null)
      if (method === 'config') return Promise.resolve(config)
      if (method === 'personaGet') return opts.pendingPersona ? new Promise(() => {}) : Promise.resolve({ text: opts.persona || '' })
      if (method === 'personaSet') {
        personaSaves.push(args)
        return Promise.resolve({ text: (args && args.text) || '' })
      }
      if (method === 'globalSet') {
        globalSaves.push(args)
        return Promise.resolve({ enabled: !!(args && args.enabled), replyProgress: (args && args.replyProgress) || 'chat' })
      }
      if (method === 'loginStart') return Promise.resolve(opts.loginStart || { ok: true })
      return Promise.resolve({ ok: true })
    },
  }
  return {
    calls,
    personaSaves,
    globalSaves,
    ctx: {
      t: (key) => key,
      chrome: { get: () => true },
      config,
      settings: { locale: opts.locale || 'zh' },
      host,
    },
  }
}

function install(ctx) {
  const registered = []
  ctx.slots = {
    register: (meta, comp) => {
      registered.push({ meta, comp })
      return () => {}
    },
  }
  const factory = new Function('React', 'antd', clientSrc)(runtime.React, stubAntd)
  return { registered, dispose: factory(ctx) }
}

async function renderSeat(seatName, opts = {}) {
  const mk = makeCtx(opts)
  const { ctx } = mk
  const { registered, dispose } = install(ctx)
  const seat = registered.find((r) => r.meta.name === seatName)
  ok(Boolean(seat), `seat ${seatName} is registered`)
  const inst = runtime.mount(seat.comp, opts.props || {})
  await pump()
  inst.render()
  return { inst, registered, dispose, harness: mk }
}

// ── fixtures (fake values; never the real token) ────────────────────────────

const baseConfig = {
  enabled: false,
  botToken: 'FAKE-TOKEN-FOR-TESTS',
  accountId: 'abcdef@im.bot',
  baseUrl: 'https://ilinkai.weixin.qq.com',
  dmPolicy: 'allowlist',
  allowedUserIds: '',
  replyProgress: 'chat',
  chunkChars: 1800,
  chunkDelayMs: 1500,
  maxFileMB: 25,
  botAgent: '',
}
const loggedOut = { state: 'logged-out', connected: false, peerCount: 0, accountId: '', config: baseConfig }
const connected = { state: 'connected', connected: true, peerCount: 2, accountId: 'abcdef@im.bot', config: { ...baseConfig, enabled: true } }

// ── 1. load + seat registration ─────────────────────────────────────────────

const bootCtx = makeCtx({})
let bootError = null
let boot = null
try {
  boot = install(bootCtx.ctx)
} catch (e) {
  bootError = e
}
ok(!bootError, `client.js installs without throwing${bootError ? ` (${bootError.message})` : ''}`)
eq(typeof boot.dispose, 'function', 'client.js returns a disposer')

const seatIds = boot.registered.map((r) => `${r.meta.name}:${r.meta.id}`).sort()
deepEq(
  seatIds,
  ['plugin.config:wechat-channel', 'shell.main.plugin:wechat-channel', 'shell.nav.item:wechat-channel'],
  'exactly the three wechat-channel seats are registered',
)

// nav item: label + it switches the shell to this pack's page
{
  const navSeat = boot.registered.find((r) => r.meta.name === 'shell.nav.item')
  let switched = null
  const nav = runtime.mount(navSeat.comp, {
    mainView: 'chat',
    onMainViewChange: (v) => {
      switched = v
    },
    collapsed: false,
  })
  ok(leaves(nav.tree()).includes('微信渠道'), 'nav item renders its label')
  const clickable = elementsOf(nav.tree(), 'div').find((el) => typeof el.props.onClick === 'function')
  ok(Boolean(clickable), 'nav item is clickable')
  let opened = null
  globalThis.window = { dispatchEvent: (e) => { opened = e } }
  try {
    clickable.props.onClick()
  } finally {
    delete globalThis.window
  }
  eq(switched, 'plugin', 'nav item switches the shell to the pack page')
  ok(Boolean(opened), 'nav item dispatches a selector event')
  eq(opened && opened.detail && opened.detail.pluginId, 'wechat-channel', 'the selector event carries this pack slug')
  ok(opened && opened.type === 'fatiao:open-plugin-page', 'the selector event is fatiao:open-plugin-page')
  nav.unmount()
}
boot.dispose()

// ── 2. settings page, logged out (zh) ───────────────────────────────────────

{
  const { inst, dispose } = await renderSeat('shell.main.plugin', { locale: 'zh', status: loggedOut, config: baseConfig })
  const tree = inst.tree()

  // the page itself must scroll: the host .ft-main is height:100% + overflow:hidden
  eq(tree.type, 'div', 'settings page root is a div')
  eq(tree.props.style && tree.props.style.height, '100%', 'settings page root fills the host height')
  eq(tree.props.style && tree.props.style.overflowY, 'auto', 'settings page root scrolls')

  // Pairing covers the connection; the page's own settings are the channel
  // on/off switch, the progress level and the persona editor (policy/allowlist/
  // limits stay off the page).
  const ls = leaves(tree)
  eq(elementsOf(tree, 'textarea').length, 1, 'exactly one textarea (the persona editor)')
  ok(ls.includes('微信人设'), 'persona editor is rendered')
  // The channel on/off switch and the progress-message level ARE on the page
  // (2026-09-29); policy/allowlist/limits stay off it.
  for (const label of ['单聊策略', '白名单用户', '单文件上限']) {
    ok(!ls.includes(label), `setting row removed: ${label}`)
  }
  ok(ls.includes('开启微信渠道'), 'the channel on/off switch is on the page')
  ok(ls.includes('过程消息'), 'the progress-message selector is on the page')
  ok(!ls.includes('常用命令'), 'command guide is removed from the page')
  ok(!textOf(tree).includes('会话数'), 'conversation-count line is not rendered')
  ok(!textOf(tree).includes('Conversations'), 'conversation-count line is not rendered (en copy)')

  ok(ls.includes('连接微信'), 'connect button rendered while logged out')
  ok(!ls.includes('断开并清除登录'), 'disconnect button hidden while logged out')

  for (const cmd of ['/new', '/status', '/stop', '/help']) {
    ok(!textOf(tree).includes(cmd), `command guide entry removed: ${cmd}`)
  }

  inst.unmount()
  dispose()
}

// ── 3. settings page, connected (zh): buttons flip ──────────────────────────

{
  const { inst, dispose } = await renderSeat('shell.main.plugin', {
    locale: 'zh',
    status: connected,
    config: { ...baseConfig, enabled: true },
  })
  const tree = inst.tree()
  ok(!leaves(tree).includes('连接微信'), 'connect button hidden once connected')
  ok(leaves(tree).includes('断开并清除登录'), 'disconnect button rendered once connected')
  ok(leaves(tree).includes('已连接'), 'status badge reports connected')
  ok(leaves(tree).includes('机器人账号: abc***@im.bot'), 'the bot account is rendered masked')
  ok(!textOf(tree).includes('abcdef@im.bot'), 'the full bot account is never rendered')
  inst.unmount()
  dispose()
}

// ── 4. plugin.config seat keeps only the hint ───────────────────────────────

{
  const { inst, dispose } = await renderSeat('plugin.config', { locale: 'zh', status: loggedOut })
  const tree = inst.tree()
  ok(
    leaves(tree).includes('配对、登录和所有设置都在左侧栏的「微信渠道」页面里。'),
    'config seat explains where the page lives',
  )
  ok(leaves(tree).includes('打开微信渠道'), 'config seat links to the page')
  eq(elementsOf(tree, 'textarea').length, 0, 'config seat has no allowlist editor')
  ok(!leaves(tree).includes('连接微信'), 'config seat has no connect button')
  inst.unmount()
  dispose()
}

// ── 4b. controls stay disabled until status arrives ─────────────────────────

{
  const { inst, dispose } = await renderSeat('shell.main.plugin', { locale: 'zh', pendingStatus: true, pendingPersona: true })
  const tree = inst.tree()
  const sw = elementsOf(tree, stubAntd.Switch)[0]
  const sel = elementsOf(tree, stubAntd.Select)[0]
  const area = elementsOf(tree, 'textarea')[0]
  ok(Boolean(sw) && sw.props.disabled === true, 'the switch is disabled while status is still loading')
  ok(Boolean(sel) && sel.props.disabled === true, 'the select is disabled while status is still loading')
  ok(Boolean(area) && area.props.disabled === true, 'the persona editor waits for its text')
  inst.unmount()
  dispose()
}

// ── 5. the page saves only through the pack services, never the config IPC ─-

{
  let wrote = 0
  globalThis.window = {
    api: {
      pluginsSetConfig: () => {
        wrote++
        return Promise.resolve({ ok: true })
      },
    },
  }
  const { inst, dispose, harness } = await renderSeat('shell.main.plugin', { locale: 'zh', status: loggedOut, config: baseConfig })
  const tree = inst.tree()
  eq(elementsOf(tree, stubAntd.Radio).length, 0, 'no radio group is rendered')
  const switches = elementsOf(tree, stubAntd.Switch)
  eq(switches.length, 1, 'exactly one switch (channel on/off)')
  const selects = elementsOf(tree, stubAntd.Select)
  eq(selects.length, 1, 'exactly one select (progress level)')
  eq(selects[0].props.value, 'chat', 'the select shows the stored progress level')
  deepEq(
    selects[0].props.options.map((o) => o.value),
    ['chat', 'verbose', 'off'],
    'the select offers exactly off/chat/verbose',
  )
  eq(switches[0].props.disabled, false, 'the switch enables once status arrives')
  eq(selects[0].props.disabled, false, 'the select enables once status arrives')

  await pump(12)
  eq(wrote, 0, 'mounting the page writes no config')
  // The channel on/off switch and the progress-message level are the page's two
  // global settings (added 2026-09-29); both must save through the pack's own
  // PORT A service, never through pluginsSetConfig (that path would need the
  // token), and the patch must stay a single declared key.
  switches[0].props.onChange(true)
  await pump(12)
  inst.render()
  eq(harness.globalSaves.length, 1, 'toggling the switch saves once')
  eq(harness.globalSaves[0].enabled, true, 'the switch saves enabled=true')
  elementsOf(inst.tree(), stubAntd.Select)[0].props.onChange('verbose')
  await pump(12)
  inst.render()
  eq(harness.globalSaves.length, 2, 'picking a level saves once')
  eq(harness.globalSaves[1].replyProgress, 'verbose', 'the select saves replyProgress=verbose')
  for (const patch of harness.globalSaves) {
    const keys = Object.keys(patch)
    eq(keys.length, 1, `save patch carries exactly one key (${keys.join(',')})`)
    ok(
      keys.every((k) => declaredKeys.includes(k)),
      `save patch only uses declared option keys (${keys.join(',')})`,
    )
    ok(!('botToken' in patch) && !('accountId' in patch) && !('baseUrl' in patch), 'the save never round-trips the sign-in fields')
  }
  ok(!JSON.stringify(harness.globalSaves).includes('FAKE-TOKEN-FOR-TESTS'), 'the token never leaves through a save')
  eq(wrote, 0, 'global settings never go through pluginsSetConfig')

  inst.unmount()
  dispose()
}

// ── 5c. QR login / logout still work from the page ─────────────────────────

// The backend ships `qr = {size, rows:'0101…'}` built by qr.js; the page must
// draw THAT matrix. A 2×2 stub can't tell a correct drawing from an empty one,
// so test against the REAL matrix of a realistic iLink content URL and
// reconstruct the cell grid from the rendered run-length rects.
const REAL_URL = 'https://liteapp.weixin.qq.com/q/' + 'Ab3D9fGh1Jk2Lm4nPq5Rs6Tu7Vw8Xy0z'.repeat(3)
const REAL_QR = qrMatrixText(REAL_URL)

{
  const qrStub = { qr: REAL_QR, expiresInMs: 120000 }
  const { inst, dispose, harness } = await renderSeat('shell.main.plugin', {
    locale: 'zh',
    status: loggedOut,
    config: baseConfig,
    loginStart: qrStub,
  })
  const connect = elementsOf(inst.tree(), 'button').find((el) => typeof el.props.onClick === 'function')
  ok(Boolean(connect), 'connect button is clickable while logged out')
  connect.props.onClick()
  await pump(12)
  inst.render()
  const svgs = elementsOf(inst.tree(), 'svg')
  eq(svgs.length, 1, 'loginStart renders the QR svg')
  eq(svgs[0].props.viewBox, `0 0 ${REAL_QR.size} ${REAL_QR.size}`, 'QR svg is sized by the matrix')
  const black = elementsOf(inst.tree(), 'g').find((el) => el.props && el.props.fill === '#000')
  ok(Boolean(black), 'the dark cell layer exists')
  // Reconstruct the cell grid from the run-length rects and compare it to the
  // matrix cell for cell — the real "does the drawing match the wire" test.
  const painted = new Set()
  for (const rect of elementsOf(black, 'rect')) {
    const { x, y, width, height } = rect.props
    assert.equal(height, 1, 'runs are one cell tall')
    assert.ok(width >= 1, 'a run covers at least one cell')
    for (let dx = 0; dx < width; dx++) painted.add(`${y}:${x + dx}`)
  }
  const want = new Set()
  for (let y = 0; y < REAL_QR.size; y++) {
    for (let x = 0; x < REAL_QR.size; x++) if (REAL_QR.rows[y][x] === '1') want.add(`${y}:${x}`)
  }
  ok(want.size > 500, 'the realistic login matrix is a real QR code')
  deepEq([...painted].sort(), [...want].sort(), 'the drawn rects must reproduce the matrix cell for cell')
  ok(elementsOf(black, 'rect').length < want.size, 'runs compress the DOM (fewer rects than dark cells)')
  eq(elementsOf(inst.tree(), 'img').length, 0, 'no <img> data URL QR is rendered')
  ok(!clientSrc.includes('qrDataUrl') && !clientSrc.includes('qrcodeDataUrl'), 'the stale data-URL fields must not reappear in the UI half')
  inst.unmount()
  dispose()

  const conn = await renderSeat('shell.main.plugin', {
    locale: 'zh',
    status: connected,
    config: { ...baseConfig, enabled: true },
  })
  const confirm = elementsOf(conn.inst.tree(), 'div').find((el) => typeof el.props.onConfirm === 'function')
  ok(Boolean(confirm), 'disconnect is behind a confirm step')
  confirm.props.onConfirm()
  await pump(12)
  ok(conn.harness.calls.includes('logout'), 'confirming disconnect calls the logout service')
  conn.inst.unmount()
  conn.dispose()
}

// ── 5d. persona loads from the pack service and saves on blur ───────────────

{
  let wrote = 0
  globalThis.window = {
    api: {
      pluginsSetConfig: () => {
        wrote++
        return Promise.resolve({ ok: true })
      },
    },
  }
  const { inst, dispose, harness } = await renderSeat('shell.main.plugin', {
    locale: 'zh',
    status: loggedOut,
    config: baseConfig,
    persona: '你是小红。',
  })
  const tree = inst.tree()
  await pump(8)
  const area = elementsOf(inst.tree(), 'textarea')[0]
  ok(Boolean(area), 'persona textarea exists')
  eq(area.props.value, '你是小红。', 'persona text comes from personaGet')
  area.props.onChange({ target: { value: '你是小红。回答要短。' } })
  await pump(4)
  inst.render()
  const after = elementsOf(inst.tree(), 'textarea')[0]
  after.props.onBlur()
  await pump(8)
  const saved = harness.personaSaves
  eq(saved.length, 1, 'blur saves exactly once')
  eq(saved[0].text, '你是小红。回答要短。', 'save sends the edited persona text')
  deepEq(Object.keys(saved[0]), ['text'], 'personaSet carries exactly the text key')
  ok(!JSON.stringify(saved).includes('FAKE-TOKEN-FOR-TESTS'), 'the token never leaves through a persona save')
  eq(wrote, 0, 'the persona save never goes through pluginsSetConfig')
  inst.unmount()
  dispose()
}

// ── 6. non-zh locale renders English, never a raw key ───────────────────────

{
  const { inst, dispose } = await renderSeat('shell.main.plugin', { locale: 'en', status: loggedOut, config: baseConfig })
  const tree = inst.tree()
  const ls = leaves(tree)
  for (const label of ['Connect WeChat']) {
    ok(ls.includes(label), `en label rendered: ${label}`)
  }
  ok(!ls.includes('Common commands'), 'command guide removed (en)')
  for (const label of ['Direct message policy', 'Allowed users', 'Max file size']) {
    ok(!ls.includes(label), `setting row removed (en): ${label}`)
  }
  ok(ls.includes('Enable WeChat channel'), 'the channel switch is on the page (en)')
  ok(ls.includes('Progress messages'), 'the progress selector is on the page (en)')
  ok(!ls.includes('开启微信渠道'), 'en render shows no Chinese copy')
  ok(!textOf(tree).includes('plugin.wechat-channel.'), 'en render never shows a raw locale key')
  ok(!/plugin\.[a-z0-9-]+/.test(textOf(tree)), 'en render never shows any raw plugin key')
  // Secrets stay off the page: the card masks the bot account, and the token is
  // not rendered at all (status.config.botToken is empty by contract).
  ok(!textOf(tree).includes('abcdef@im.bot'), 'the full bot account is never rendered')
  ok(!textOf(tree).includes('FAKE-TOKEN-FOR-TESTS'), 'the token is never rendered')
  inst.unmount()
  dispose()
}

// ── 7. copy policy: the table carries no dev words ──────────────────────────

{
  const table = clientSrc.slice(clientSrc.indexOf('const STRINGS = {'), clientSrc.indexOf('const uiLang'))
  ok(table.length > 1000, 'copy table found in the source')
  for (const banned of ['插件', '工坊', '打包', 'seed', 'plugin']) {
    ok(!new RegExp(banned, 'i').test(table), `copy table has no dev word: ${banned}`)
  }
}

eq(consoleErrors.length, 0, `nothing logged console errors${consoleErrors[0] ? ` (${consoleErrors[0]})` : ''}`)

console.log(`wechat-channel ui selfcheck: ${passed} assertions passed`)
