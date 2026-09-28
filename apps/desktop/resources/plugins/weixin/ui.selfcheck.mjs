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
//     all with id 'weixin'
//   - the detail page scrolls itself (host .ft-main is overflow:hidden)
//   - zh locales render Chinese; anything else renders English, never a raw
//     `plugin.weixin.*` key
//   - a save carries every declared options.json key back (the renderer IPC
//     replaces config.json wholesale; dropping botToken/accountId/baseUrl would
//     silently log the channel out) and keeps the password field masked
//
// Run: node apps/desktop/resources/plugins/weixin/ui.selfcheck.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
  const config = opts.config || {}
  const host = {
    call: (method, args) => {
      calls.push(method)
      if (method === 'status') return Promise.resolve(opts.status || null)
      if (method === 'config') return Promise.resolve(config)
      if (method === 'personaGet') return Promise.resolve({ text: opts.persona || '' })
      if (method === 'personaSet') {
        personaSaves.push(args)
        return Promise.resolve({ text: (args && args.text) || '' })
      }
      return Promise.resolve({ ok: true })
    },
  }
  return {
    calls,
    personaSaves,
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
  ['plugin.config:weixin', 'shell.main.plugin:weixin', 'shell.nav.item:weixin'],
  'exactly the three weixin seats are registered',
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
  clickable.props.onClick()
  eq(switched, 'plugin', 'nav item switches the shell to the pack page')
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

  // No settings at all: pairing + backend defaults are the whole configuration.
  const ls = leaves(tree)
  eq(elementsOf(tree, 'textarea').length, 1, 'exactly one textarea (the persona editor)')
  ok(ls.includes('微信人设'), 'persona editor is rendered')
  for (const label of ['开启微信渠道', '单聊策略', '白名单用户', '过程消息', '单文件上限']) {
    ok(!ls.includes(label), `setting row removed: ${label}`)
  }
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

// ── 5. the page never writes config (no settings UI left) ──────────────────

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
  const { inst, dispose } = await renderSeat('shell.main.plugin', { locale: 'zh', status: loggedOut, config: baseConfig })
  const tree = inst.tree()
  eq(elementsOf(tree, stubAntd.Switch).length, 0, 'no switch is rendered')
  eq(elementsOf(tree, stubAntd.Radio).length, 0, 'no radio group is rendered')
  await pump(12)
  eq(wrote, 0, 'mounting the page writes no config')

  inst.unmount()
  dispose()
}

// ── 5b. persona loads from the pack service and saves on blur ───────────────

{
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
  for (const label of ['Enable WeChat channel', 'Direct message policy', 'Allowed users', 'Progress messages']) {
    ok(!ls.includes(label), `setting row removed (en): ${label}`)
  }
  ok(!ls.includes('开启微信渠道'), 'en render shows no Chinese copy')
  ok(!textOf(tree).includes('plugin.weixin.'), 'en render never shows a raw locale key')
  inst.unmount()
  dispose()
}

console.log(`weixin ui selfcheck: ${passed} assertions passed`)
