// signal/ui.selfcheck.mjs — the settings-page contract for ui/client.js.
//
// pluginPacks.selfcheck only dry-runs client.js with inert stubs (nothing
// renders), so this file locks the rules the shared channel-pack contract makes
// easy to break by hand:
//   * no Modal / window.confirm (inline page only — the Windows flash history)
//   * every PORT A name the page calls is host-legal (camelCase/underscore) and
//     registered in backend.js — the dotted `bots.list` shape throws inside
//     hostBridge.registerService at pack load AND is rejected by the renderer IPC
//   * user-facing copy never contains internal words (插件/随包/工坊/打包/…)
//   * the 2026-09-29 settings slim-down: the switch + five kept rows render, the
//     five advanced knobs (and the 「高级」 section) do not, and dropping a copy
//     row cannot linger behind
//   * a save still echoes the FULL declared config — the save path replaces
//     config.json wholesale, so a snapshot missing one key would wipe it
//
// The second half renders the page through a tiny React/antd stub (same harness
// shape as telegram/qq ui.selfcheck.mjs): the host wraps this file with
// `new Function('React','antd', source)`, so the test supplies a hook runtime
// and inert antd tags, then drives the handlers React would call.
// Fully offline: no Electron, no real network.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createStore } from './store.js'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const clientSrc = readFileSync(join(PACK_DIR, 'ui', 'client.js'), 'utf8')
const backendSrc = readFileSync(join(PACK_DIR, 'backend.js'), 'utf8')
const declaredOptions = JSON.parse(readFileSync(join(PACK_DIR, 'options.json'), 'utf8')).options
const declaredKeys = declaredOptions.map((o) => o.key).sort()
const optionDefaults = Object.fromEntries(declaredOptions.map((o) => [o.key, o.default]))

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

// ── source-level checks ──────────────────────────────────────────────────────

await check('no Modal and no window.confirm (the page stays inline)', () => {
  assert.ok(!/antd\.Modal\b/.test(clientSrc), 'the pack must never open a Modal')
  assert.ok(!/window\.confirm/.test(clientSrc), 'confirmations go through antd Popconfirm')
})

await check('every PORT A call is host-legal and registered in backend.js', () => {
  const names = [...new Set([...clientSrc.matchAll(/\b(?:call|act)\(\s*'([^']+)'/g)].map((m) => m[1]))]
  assert.ok(names.length >= 5, `expected several PORT A calls, found ${names.length}`)
  const registered = [...backendSrc.matchAll(/bridge\.registerService\('([^']+)'/g)].map((m) => m[1])
  assert.ok(registered.length >= 5, 'backend.js registers services')
  for (const name of names) {
    assert.ok(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name), `host gate would reject this method: ${name}`)
    assert.ok(registered.includes(name), `ui/client.js calls '${name}' but backend.js registers [${registered.join(', ')}]`)
  }
})

await check('the channel switch reflects the config and waits for the snapshot', () => {
  // Regression lock (2026-09-29): the switch used `checked: form.enabled !== false`
  // with `disabled: busy`, and `form` is seeded asynchronously from status.config —
  // so an OFF channel rendered as ON, and a click before the snapshot reached
  // persist() (which refuses to save without it) and surfaced a save error.
  assert.ok(!/checked: form\.enabled !== false/.test(clientSrc), 'the switch must not assume ON while the form is empty')
  assert.ok(/const channelEnabled =/.test(clientSrc), 'the switch reads the derived channelEnabled value')
  assert.ok(/checked: channelEnabled/.test(clientSrc), 'the switch is bound to channelEnabled')
  assert.ok(/disabled: busy \|\| !status/.test(clientSrc), 'the switch is disabled until the status snapshot arrives')
})

await check('the channel switch sits on one line with its label', () => {
  // Regression lock (2026-09-29): the switch used the column `row()` helper, whose
  // children stretch, so the switch occupied a whole row.
  assert.ok(!/row\(\s*tk\('settings\.enabled'\)/.test(clientSrc), 'the switch must not use the column row() helper')
  const i = clientSrc.indexOf('checked: channelEnabled')
  assert.ok(i > 0, 'the switch is bound to channelEnabled')
  const before = clientSrc.slice(Math.max(0, i - 900), i)
  assert.ok(/flexDirection: 'row'/.test(before), 'the switch lives in a row flex container')
  assert.ok(/alignItems: 'center'/.test(before), 'the switch row centers its label')
})

await check('replyProgress uses the canonical copy and the canonical default', async () => {
  const declared = declaredOptions.find((o) => o.key === 'replyProgress')
  assert.deepEqual(declared.choices, ['off', 'chat', 'verbose'], 'the three choices are unchanged')
  assert.equal(declared.default, 'verbose', 'options.json declares the canonical verbose default')

  // The page's own fallback and choice list must not drift from options.json.
  const choices = /const PROGRESS_CHOICES = (\[[^\]]*\])/.exec(clientSrc)
  assert.ok(choices, 'the page declares its choice list')
  assert.deepEqual(JSON.parse(choices[1].replace(/'/g, '"')), declared.choices)
  assert.ok(
    clientSrc.includes(`const DEFAULT_REPLY_PROGRESS = '${declared.default}'`),
    'the page fallback equals the declared default',
  )

  // Same hint sentence as the other channel packs, with this channel's name.
  assert.ok(
    clientSrc.includes("'工具在跑时要不要在 Signal 里冒一行进度；「详细」连中间叙述和每个工具都会发。'"),
    'zh hint carries the verbose clause',
  )
  assert.ok(
    clientSrc.includes("'Whether tool progress shows up in Signal; “verbose” also sends narration and every tool.'"),
    'en hint carries the verbose clause',
  )

  // Behaviour, not text: an absent or unrecognised value resolves to the default.
  const root = mkdtempSync(join(tmpdir(), 'fatiao-sig-progress-'))
  const dir = join(root, 'agent', 'plugins', 'signal-channel')
  mkdirSync(dir, { recursive: true })
  const store = createStore({ dataRoot: root, hostCall: async () => ({}), warn: () => {} })
  assert.equal(store.readConfig().replyProgress, declared.default, 'a fresh install gets the default')
  for (const raw of ['off', 'chat', 'verbose', 'bogus', '', null, 7]) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ replyProgress: raw }))
    const want = raw === 'off' || raw === 'chat' || raw === 'verbose' ? raw : declared.default
    assert.equal(store.readConfig().replyProgress, want, `replyProgress ${JSON.stringify(raw)} resolves to ${want}`)
  }
})

await check('user-facing copy has no internal words', () => {
  // Only the copy tables (STRINGS), not the rest of the source: i18n KEYS like
  // 'plugin.signal-channel.panel.title' and seat names ('shell.main.plugin') are internal
  // identifiers that never render.
  const start = clientSrc.indexOf('const STRINGS = {')
  const end = clientSrc.indexOf('const uiLang =')
  assert.ok(start >= 0 && end > start, 'the copy table was located')
  const copyText = [...clientSrc.slice(start, end).matchAll(/'((?:[^'\\]|\\.)*)'/g)].map((m) => m[1]).join('\n')
  assert.ok(!/(插件|随包|工坊|打包|plugin|bundled|workshop|seed|packaging)/i.test(copyText), 'user-facing copy has no internal words')
})

await check('nav item dispatches fatiao:open-plugin-page with the pack slug (no early return)', () => {
  const block = clientSrc.slice(clientSrc.indexOf('const SignalNavItem'), clientSrc.indexOf('const active = mainView'))
  const open = block.slice(block.indexOf('const open = () =>'), block.indexOf('const active ='))
  assert.ok(open.includes("new CustomEvent('fatiao:open-plugin-page'"), 'nav open() must dispatch the selector event')
  assert.ok(open.includes('pluginId: SLUG'), 'the event carries the pack slug')
  const dispatchIdx = open.indexOf('fatiao:open-plugin-page')
  const switcherIdx = open.indexOf("switcherRef.current('plugin')")
  // The host picks the page by pluginId; switching the view alone lands on the
  // first registered page (wrong pack once several ship one).
  assert.ok(switcherIdx > dispatchIdx, 'the dispatch must come first — an early return on the switcher strands the page selector')
})

await check('the advanced knobs are gone from the page source and copy', () => {
  const removed = ['chunkDelayMs', 'maxFileMB', 'botAgent', 'advanced', 'javaPath', 'cliPath', 'pathHint']
  for (const key of removed) {
    assert.ok(!clientSrc.includes(`tk('settings.${key}')`), `settings.${key} must not render on the page`)
    assert.ok(!clientSrc.includes(`'settings.${key}'`), `settings.${key} must not stay in the copy tables`)
  }
  // The rows below chunkChars are exactly the ones that had to disappear. The
  // knobs themselves stay declared in options.json + store DEFAULTS (asserted by
  // the round-trip check below and backend.selfcheck).
  assert.ok(clientSrc.includes("tk('settings.chunkChars')"), 'chunkChars stays on the page')
})

// ── tiny React + antd stubs ──────────────────────────────────────────────────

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
    Progress: 'div',
    Tag: 'span',
    Space: 'div',
  },
  { get: (target, prop) => (prop in target ? target[prop] : inert(String(prop))) },
)

// window stub: the page saves through the renderer IPC (full snapshot) and opens
// the page through a CustomEvent; both are captured, nothing runs.
const setConfigCalls = []
const windowStub = {
  api: {
    pluginsSetConfig: async (args) => {
      setConfigCalls.push(args)
      return { ok: true, value: {} }
    },
  },
  dispatchEvent: () => {},
}
globalThis.window = windowStub

/**
 * A fresh (component, hook-state) pair per check: the values AND the hook slot
 * layout belong to one mount, exactly like a real React root.
 */
function mountFresh(status) {
  hookState.slots = []
  hookState.cursor = 0
  hookState.effects = []
  setConfigCalls.length = 0
  const registered = []
  const calls = []
  const ctx = {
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
        if (method === 'status') return status
        return {}
      },
    },
  }
  const disposer = new Function('React', 'antd', clientSrc)(React, antd)(ctx)
  return { registered, disposer, calls, comp: (name) => registered.find((r) => r.meta.name === name).comp }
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
const hasText = (tree, text) => walk(tree).some((n) => textOf(n) === text)
const byTag = (tree, tag) => walk(tree).filter((n) => n.type === tag)

/** Host-side config the page renders from; removed-from-page keys keep distinct
 * values so the round-trip check can prove a save does not reset them. */
const CONFIG = {
  ...optionDefaults,
  enabled: true,
  dmPolicy: 'allowlist',
  allowedUserIds: '+491234',
  persona: '你是小发。',
  replyProgress: 'chat',
  chunkChars: 1800,
  chunkDelayMs: 777,
  maxFileMB: 42,
  botAgent: 'agent-x',
  javaPath: '/opt/java',
  cliPath: '/opt/signal-cli',
}

/** Backend `status()` snapshot the page renders from. */
function statusFixture(overrides = {}) {
  return {
    state: 'connected',
    enabled: true,
    maskedAccount: '+49***34',
    runtime: { supported: true, ready: true, hasJre: true, hasApp: true, downloadBytes: 0 },
    pairing: null,
    lastError: '',
    config: CONFIG,
    ...overrides,
  }
}

// ── render checks ────────────────────────────────────────────────────────────

await check('the kept rows render (switch + five settings)', async () => {
  const comp = mountFresh(statusFixture()).comp('shell.main.plugin')
  const tree = await render(comp, {})
  for (const label of [
    '开启 Signal 渠道',
    '谁能和它对话',
    '允许的联系人',
    '人设（仅 Signal 会话）',
    '过程消息',
    '文本分片长度',
  ]) {
    assert.ok(hasText(tree, label), `the kept row '${label}' renders`)
  }
  // The switch itself: one checked input bound to enabled.
  const switchInput = byTag(tree, 'input').find((n) => n.props.checked === true)
  assert.ok(switchInput, 'the enable switch renders checked for an on channel')
})

await check('the removed rows do not render', async () => {
  const comp = mountFresh(statusFixture()).comp('shell.main.plugin')
  const tree = await render(comp, {})
  // Old (pre-slim) labels — a reintroduced row whose copy key was deleted would
  // render the raw key instead, which the source check above already rejects.
  const removedLabels = [
    '分片间隔(毫秒)',
    '单文件上限(MB)',
    '客户端标识（一般不用填）',
    '高级：自定义运行环境',
    'Java 路径',
    'signal-cli 路径',
  ]
  for (const label of removedLabels) {
    assert.ok(!hasText(tree, label), `the removed row '${label}' must not render`)
  }
  for (const key of ['chunkDelayMs', 'maxFileMB', 'botAgent', 'javaPath', 'cliPath']) {
    assert.ok(!hasText(tree, `settings.${key}`), `the raw copy key 'settings.${key}' must not leak to the page`)
  }
  // No leftover value of a removed field either (would mean a hidden control).
  assert.ok(!walk(tree).some((n) => String(n.props && n.props.value) === 'agent-x'), 'no hidden botAgent control')
})

await check('the waiting-link state draws the QR with run-length rects (never an img)', async () => {
  const qr = { size: 3, rows: ['111', '100', '011'] } // two runs on the last row
  const comp = mountFresh(
    statusFixture({
      state: 'waiting-link',
      pairing: { uri: 'sgnl://linkdevice?uuid=x', qr, startedAt: Date.now(), expiresAt: Date.now() + 60_000 },
    }),
  ).comp('shell.main.plugin')
  const tree = await render(comp, {})
  // The canvas is an svg sized by the matrix, with one rect per run of 1s.
  const svg = byTag(tree, 'svg').find((n) => n.props && n.props.viewBox === '0 0 3 3')
  assert.ok(svg, 'the QR renders as an svg with viewBox 0 0 size size')
  const rects = byTag(tree, 'rect')
  assert.ok(rects.some((n) => n.props.width === 3 && n.props.height === 1 && n.props.y === 0), 'row 0 is one run of 3')
  assert.ok(rects.some((n) => n.props.width === 2 && n.props.y === 2 && n.props.x === 1), 'row 2 run-length rect starts at x=1')
  assert.equal(byTag(tree, 'img').length, 0, 'no <img> data URL QR is rendered')
})

await check('a save still round-trips the full declared key set', async () => {
  const comp = mountFresh(statusFixture()).comp('shell.main.plugin')
  let tree = await render(comp, {})
  // Edit chunkChars (the only remaining number field) and blur to save.
  const field = byTag(tree, 'input').find((n) => n.props.value === 1800 && typeof n.props.onBlur === 'function')
  assert.ok(field, 'the chunkChars number field renders with its stored value')
  field.props.onChange(900)
  tree = await render(comp, {})
  const edited = byTag(tree, 'input').find((n) => n.props.value === 900 && typeof n.props.onBlur === 'function')
  assert.ok(edited, 'the edited value is bound back into the field')
  edited.props.onBlur()
  await new Promise((r) => setTimeout(r, 5))

  assert.equal(setConfigCalls.length, 1, 'the save went through pluginsSetConfig once')
  const sent = setConfigCalls[0]
  assert.equal(sent.pluginId, 'signal-channel')
  // Full snapshot: every declared option key is present, edited one updated,
  // removed-from-page ones untouched. Dropping any key here would erase it from
  // config.json (pluginsSetConfig replaces the file wholesale).
  assert.deepEqual(Object.keys(sent.config).sort(), declaredKeys, 'the snapshot carries every options.json key')
  assert.equal(sent.config.chunkChars, 900, 'the edit is saved')
  for (const removed of ['chunkDelayMs', 'maxFileMB', 'botAgent', 'javaPath', 'cliPath']) {
    assert.equal(sent.config[removed], CONFIG[removed], `${removed} keeps its value through a page save`)
  }
})

console.log(`\nsignal/ui.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
