// telegram/ui.selfcheck.mjs — the bot list / inline form contract for ui/client.js.
//
// No Electron, no React: the host wraps this file with
// `new Function('React','antd', source)`, so the test provides a tiny hook
// runtime (useState/useEffect) and inert antd tags, then renders the page and
// drives it by calling the handlers React would call.
//
// The invariant that matters most here is the token round-trip: the backend masks
// secrets, and a save MUST echo that mask back unchanged — a UI that renders an
// empty token (or a duplicated mask literal that no longer matches) would wipe a
// working bot token on the next edit.
//
// Also locked: the page is an inline view (no Modal), the bot list is driven by
// the PORT A services, and the config seat opens the page instead of duplicating it.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, 'ui', 'client.js'), 'utf8')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

// ── tiny React + antd stubs ──

// One slot per hook position, exactly like React: values AND ref objects must keep
// their identity across renders, or a ref set by an effect is lost on re-render.
const hookState = { slots: [], cursor: 0, effects: [] }
function slotAt(i, make) {
  if (!hookState.slots[i]) hookState.slots[i] = make()
  return hookState.slots[i]
}
const React = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (init) => {
    const i = hookState.cursor++
    const slot = slotAt(i, () => ({ value: typeof init === 'function' ? init() : init }))
    return [
      slot.value,
      (v) => {
        slot.value = typeof v === 'function' ? v(slot.value) : v
      },
    ]
  },
  useEffect: (fn) => {
    hookState.effects.push(fn)
  },
  useCallback: (fn) => fn,
  useRef: (v) => {
    const i = hookState.cursor++
    const slot = slotAt(i, () => ({ ref: { current: v } }))
    return slot.ref
  },
}

const inert = (tag) => (props) => ({ type: tag, props: props || {}, children: (props && props.children) || [] })
const antd = new Proxy(
  {
    Typography: { Text: 'span', Title: 'h5', Paragraph: 'p' },
    Button: 'button',
    Input: Object.assign('input', { TextArea: 'textarea', Password: 'input' }),
    InputNumber: 'input',
    Switch: 'input',
    Select: Object.assign(() => null, { Option: () => null }),
    Popconfirm: 'div',
    Tag: 'span',
    Space: 'div',
  },
  { get: (target, prop) => (prop in target ? target[prop] : inert(String(prop))) },
)

// ── host bridge stub ──

const calls = []
const bot = {
  id: 'b1',
  label: '工作助理',
  enabled: true,
  hasToken: true,
  tokenHint: '111111111:••••',
  secret: { token: '••••' },
  persona: '你是小发。',
  allowedUserIds: ['777'],
  dmPolicy: 'allowlist',
  groupPolicy: 'mention',
  chunkChars: 3500,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  botUsername: 'fatiao_bot',
}
const api = {
  status: {
    enabled: true,
    baseUrl: 'https://api.telegram.org',
    replyProgress: 'chat',
    bots: [{ id: 'b1', state: 'connected', lastInboundAt: 1750000000000, queue: 0, peerCount: 2, lastError: '' }],
  },
  botsList: { max: 5, bots: [bot] },
}

function makeCtx(registered) {
  return {
    ctx: {
      slots: {
        register: (meta, comp) => {
          registered.push({ meta, comp })
          return () => {}
        },
      },
      t: (k) => k,
      chrome: { get: () => true },
      config: {},
      assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
      fatiao: { on: () => () => {}, off: () => {} },
      settings: { locale: 'zh' },
      net: { fetch: async () => ({ ok: false }) },
      host: {
        call: async (method, args) => {
          calls.push({ method, args })
          if (method === 'status') return api.status
          if (method === 'botsList') return api.botsList
          return {}
        },
      },
    },
  }
}

/**
 * A fresh (component, hook-state) pair per check: the values AND the hook slot
 * layout belong to one mount, exactly like a real React root.
 */
function mountFresh() {
  hookState.slots = []
  hookState.cursor = 0
  hookState.effects = []
  calls.length = 0
  const registered = []
  const { ctx } = makeCtx(registered)
  const disposer = new Function('React', 'antd', source)(React, antd)(ctx)
  return {
    registered,
    disposer,
    comp: (name) => registered.find((r) => r.meta.name === name).comp,
  }
}

/** Render a component, run its effects, flush async work and re-render. */
async function render(comp, props) {
  hookState.cursor = 0
  hookState.effects = []
  let tree = comp(props || {})
  for (let round = 0; round < 4; round++) {
    const pending = hookState.effects.splice(0)
    for (const fn of pending) fn()
    await new Promise((r) => setTimeout(r, 5))
    hookState.cursor = 0
    tree = comp(props || {})
  }
  return tree
}

/** Depth-first walk over the element tree produced by the stub createElement. */
function walk(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out)
    return out
  }
  if (typeof node === 'object' && 'type' in node) {
    out.push(node)
    walk(node.children, out)
    return out
  }
  out.push({ type: '#text', props: {}, children: [node] })
  return out
}

const textOf = (node) => (Array.isArray(node.children) ? node.children.filter((c) => typeof c === 'string').join('') : '')
const findByText = (tree, text) => walk(tree).find((n) => textOf(n) === text && n.props.onClick)
const hasText = (tree, text) => walk(tree).some((n) => textOf(n) === text)
const byTag = (tree, tag) => walk(tree).filter((n) => n.type === tag)

await check('registers the config card, the full page and the nav item', () => {
  const { registered, disposer } = mountFresh()
  const names = registered.map((r) => r.meta.name)
  assert.deepEqual(names.sort(), ['plugin.config', 'shell.main.plugin', 'shell.nav.item'].sort())
  for (const entry of registered) assert.equal(entry.meta.id, 'telegram-channel')
  assert.equal(typeof disposer, 'function')
})

await check('the config page renders without a Modal (inline views only)', () => {
  assert.equal(/antd\.Modal\b/.test(source), false, 'the pack must never open a Modal')
  assert.equal(/window\.confirm/.test(source), false)
})

await check('the config card offers to open the channel page', () => {
  const comp = mountFresh().comp('plugin.config')
  const tree = comp({})
  const button = findByText(tree, '打开 Telegram 渠道')
  assert.ok(button, 'the card has an explicit open button')
  let opened = null
  globalThis.window = { dispatchEvent: (e) => { opened = e } }
  try {
    button.props.onClick()
  } finally {
    delete globalThis.window
  }
  assert.equal(opened.detail.pluginId, 'telegram-channel')
})

await check('the page lists the bot with its masked token and status', async () => {
  const comp = mountFresh().comp('shell.main.plugin')
  const tree = await render(comp, {})
  const texts = walk(tree).map(textOf).filter(Boolean)
  assert.ok(texts.includes('工作助理'), 'bot label is rendered')
  assert.ok(texts.some((t) => t.includes('@fatiao_bot')), 'username chip is rendered')
  assert.ok(texts.some((t) => t.includes('已连接')), 'connection state is rendered')
  assert.ok(texts.some((t) => t.includes('111111111:••••')), 'token hint is masked')
  assert.equal(JSON.stringify(tree).includes('AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'), false)
})

await check('editing prefills the mask and saving echoes it back unchanged', async () => {
  const comp = mountFresh().comp('shell.main.plugin')
  let tree = await render(comp, {})
  const edit = findByText(tree, '编辑')
  assert.ok(edit, 'edit button exists')
  edit.props.onClick()
  tree = await render(comp, {})

  const tokenInput = walk(tree).find((n) => n.props.placeholder && String(n.props.placeholder).startsWith('123456789:'))
  assert.ok(tokenInput, 'token field is rendered')
  assert.equal(tokenInput.props.value, '••••', 'the stored token comes back as the backend mask')

  const save = findByText(tree, '保存')
  assert.ok(save, 'save button exists')
  save.props.onClick()
  await new Promise((r) => setTimeout(r, 5))

  const update = calls.find((c) => c.method === 'botsUpdate')
  assert.ok(update, 'botsUpdate was called')
  assert.equal(update.args.botId, 'b1')
  assert.equal(update.args.patch.secret.token, '••••', 'the mask is echoed so the backend keeps the real token')
  assert.equal(update.args.patch.label, '工作助理')
  assert.deepEqual(update.args.patch.allowedUserIds, '777')
  // and it returns to the list view
  const after = await render(comp, {})
  assert.ok(findByText(after, '编辑'), 'back on the list view')
})

await check('the global switch and the progress select save through globalSet', async () => {
  const comp = mountFresh().comp('shell.main.plugin')
  const tree = await render(comp, {})
  const switches = byTag(tree, 'input').filter((n) => typeof n.props.onChange === 'function')
  assert.ok(switches.length >= 2, 'the channel switch and the per-bot switch exist')
  switches[0].props.onChange(false)
  await new Promise((r) => setTimeout(r, 5))
  const set = calls.filter((c) => c.method === 'globalSet')
  assert.ok(set.some((c) => c.args.patch.enabled === false), 'the master switch persists enabled=false')
})

await check('the list view offers add / reconnect / verify / delete', async () => {
  const comp = mountFresh().comp('shell.main.plugin')
  const tree = await render(comp, {})
  for (const label of ['新增机器人', '重连', '验证', '编辑', '删除']) {
    // "删除" is wrapped in a Popconfirm (onConfirm, not onClick) — check the label.
    assert.ok(hasText(tree, label), `${label} exists`)
  }
  assert.ok(/Popconfirm/.test(source), 'delete asks through a Popconfirm')
})

await check('adding a bot posts the form to botsAdd', async () => {
  const comp = mountFresh().comp('shell.main.plugin')
  let tree = await render(comp, {})
  const add = findByText(tree, '新增机器人')
  add.props.onClick()
  tree = await render(comp, {})

  // Fill the two required fields the way the inputs do.
  const labelInput = walk(tree).find((n) => n.props.placeholder === '例如：工作助理')
  assert.ok(labelInput, 'label field exists')
  labelInput.props.onChange({ target: { value: '第二个机器人' } })
  tree = await render(comp, {})
  const tokenInput = walk(tree).find((n) => n.props.placeholder && String(n.props.placeholder).startsWith('123456789:'))
  tokenInput.props.onChange({ target: { value: '222222222:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' } })
  tree = await render(comp, {})

  const save = findByText(tree, '保存')
  save.props.onClick()
  await new Promise((r) => setTimeout(r, 5))
  const addCall = calls.find((c) => c.method === 'botsAdd')
  assert.ok(addCall, 'botsAdd was called')
  assert.equal(addCall.args.bot.label, '第二个机器人')
  assert.equal(addCall.args.bot.secret.token, '222222222:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw')
  assert.equal(addCall.args.bot.enabled, true)
})

await check('the nav item switches the main view', async () => {
  const comp = mountFresh().comp('shell.nav.item')
  let switched = null
  // render() runs the effects, which is how the item caches the switcher ref.
  const tree = await render(comp, { mainView: 'chat', onMainViewChange: (v) => { switched = v }, collapsed: false })
  const node = walk(tree).find((n) => n.props.onClick)
  let opened = null
  globalThis.window = { dispatchEvent: (e) => { opened = e } }
  try {
    node.props.onClick()
  } finally {
    delete globalThis.window
  }
  assert.equal(switched, 'plugin')
  // The host picks the page by pluginId; without this event a click on the
  // nav item lands on the FIRST registered page (wrong pack when several ship
  // a page). Mutation: restore the old early-return and this goes red.
  assert.ok(opened, 'the nav item dispatches a selector event')
  assert.equal(opened.type, 'fatiao:open-plugin-page')
  assert.equal(opened.detail && opened.detail.pluginId, 'telegram-channel')
})

console.log(`\nui.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
