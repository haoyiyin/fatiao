// feishu/ui.selfcheck.mjs — rendered-UI contract for ui/client.js.
//
// pluginPacks.selfcheck only dry-runs client.js with inert stubs (nothing
// renders), so silent regressions — a raw `plugin.feishu-channel.*` key on screen, zh
// copy served to an English reader, a save that drops the masked secret, a page
// that lost its scroll container — would ship unseen. This harness mounts the
// real client.js with a small hook runtime and drives the page.
//
// Fully offline: PORT A calls go to a recorder, no React/antd/Electron needed.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { qrMatrixText } from './qr.js'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const clientSrc = readFileSync(join(PACK_DIR, 'ui', 'client.js'), 'utf8')

let passed = 0
let failed = 0

function ok(cond, label) {
  if (!cond) {
    failed++
    console.error(`FAIL - ${label}`)
    return false
  }
  passed++
  console.log(`ok - ${label}`)
  return true
}

// ── minimal hook runtime ──
//
// Renders a component for real (hooks keep their slot values across the re-render
// a setState triggers) without pulling React into the selfcheck.

function createRenderer({ strict = false } = {}) {
  const flush = () => new Promise((resolve) => setImmediate(resolve))
  // Hook slots per element path (a function component keeps its state across the
  // re-render a setState triggers, exactly like React would).
  const slotsByPath = new Map()
  let frame = null
  let markDirty = () => {}

  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(init) {
      // Capture the slot array (not the frame): a setter is called later, after
      // this component's frame has been popped.
      const slots = frame.slots
      const i = frame.index++
      if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
      return [
        slots[i],
        (value) => {
          const next = typeof value === 'function' ? value(slots[i]) : value
          if (next !== slots[i]) {
            slots[i] = next
            markDirty()
          }
        },
      ]
    },
    useEffect(fn) {
      const i = frame.index++
      if (!frame.seen.has(i)) {
        frame.seen.add(i)
        frame.effects.push({ entry: frame.entry, i, fn })
      }
    },
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    // Like React, a ref must keep its identity across renders: a polling chain
    // stores its timer there and a later render's stop() must find it.
    useRef(value) {
      const slots = frame.slots
      const i = frame.index++
      if (!(i in slots)) slots[i] = { current: value }
      return slots[i]
    },
  }

  function entryFor(path) {
    let entry = slotsByPath.get(path)
    if (!entry) {
      entry = { slots: [], seen: new Set(), cleanups: new Map(), fresh: true }
      slotsByPath.set(path, entry)
    }
    return entry
  }

  async function render(component, props = {}) {
    let tree = null
    for (let round = 0; round < 20; round++) {
      const state = { dirty: false }
      markDirty = () => {
        state.dirty = true
      }
      const effects = []
      const expand = (node, path) => {
        if (node === null || node === undefined || typeof node === 'boolean') return node
        if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}.${i}`))
        if (typeof node !== 'object') return node
        if (typeof node.type === 'function' && !FOREIGN.has(node.type)) {
          const entry = entryFor(path)
          const prev = frame
          // `seen` is per element path, not per round: an effect must run once per
          // mount, exactly like React's empty dependency array.
          frame = { index: 0, slots: entry.slots, seen: entry.seen, entry, effects }
          let out
          try {
            out = node.type(node.props)
          } finally {
            frame = prev
          }
          return expand(out, `${path}#`)
        }
        return { ...node, children: (node.children || []).map((child, i) => expand(child, `${path}.${i}`)) }
      }
      tree = expand(React.createElement(component, props), '')
      const runEffects = (records) => {
        for (const rec of records) {
          try {
            const cleanup = rec.fn()
            if (typeof cleanup === 'function') rec.entry.cleanups.set(rec.i, cleanup)
          } catch (err) {
            console.error('effect failed:', err)
          }
        }
      }
      // Freshly mounted components run their effects; React 18 StrictMode (dev)
      // then runs cleanup + effect AGAIN on that same mount. `strict` models it
      // so a ref/flag that is not re-armed in the effect body is caught here.
      const fresh = effects.filter((rec) => rec.entry.fresh)
      if (strict && fresh.length > 0) {
        runEffects(fresh)
        for (const rec of fresh) {
          const cleanup = rec.entry.cleanups.get(rec.i)
          if (typeof cleanup === 'function') {
            try {
              cleanup()
            } catch (err) {
              console.error('strict cleanup failed:', err)
            }
          }
        }
        for (const rec of fresh) rec.entry.fresh = false
        runEffects(fresh)
      } else {
        runEffects(effects)
      }
      for (let i = 0; i < 3; i++) await flush()
      if (!state.dirty) return tree
    }
    return tree
  }

  return { React, render, flush, slotsByPath }
}

// The most recently mounted harness owns the renderer (each mount gets fresh
// hook slots, so one check can never inherit another's state).
let activeRender = null
const flush = () => new Promise((resolve) => setImmediate(resolve))
const render = (component, props = {}) => {
  assert.ok(activeRender, 'render() before makeHarness()')
  return activeRender(component, props)
}

// antd stub: element types are plain strings so the tree walker can find them.
// `Input` needs child members, so it is a component function — and because it is
// NOT one of this pack's components, the expander must treat it as a leaf.
const InputStub = Object.assign(function Input() {}, { TextArea: 'textarea', Password: 'input-password' })
const FOREIGN = new Set([InputStub])
const antd = {
  Typography: { Text: 'span' },
  Button: 'button',
  Input: InputStub,
  Switch: 'switch',
  Select: 'select',
  Radio: { Group: 'radio-group', Button: 'radio-button' },
  InputNumber: 'input-number',
  Popconfirm: 'popconfirm',
  Tag: 'tag',
  Alert: 'alert',
}

// ── harness ──

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}

/** Every string rendered in the tree (for copy assertions). */
function textOf(tree) {
  const parts = []
  walk(tree, (node) => {
    for (const child of node.children || []) {
      if (typeof child === 'string') parts.push(child)
      else if (typeof child === 'number') parts.push(String(child))
    }
    // antd renders these props as text (Alert message, Tooltip title, …); the
    // pack's copy assertions must see them too.
    for (const key of ['message', 'title', 'label', 'placeholder']) {
      if (typeof node.props?.[key] === 'string') parts.push(node.props[key])
    }
  })
  return parts.join(' | ')
}

function findByText(tree, text, type) {
  let found = null
  walk(tree, (node) => {
    if (found) return
    if (type && node.type !== type) return
    const children = (node.children || []).map((c) => (typeof c === 'string' ? c : '')).join('')
    if (children.includes(text)) found = node
  })
  return found
}

function findByType(tree, type) {
  let found = null
  walk(tree, (node) => {
    if (!found && node.type === type) found = node
  })
  return found
}

function makeHarness({ locale, status, handler, pendingStatus = false, strict = false }) {
  const calls = []
  const registered = new Map()
  const ctx = {
    slots: {
      register(meta, comp) {
        registered.set(meta.name, { meta, comp })
        return () => registered.delete(meta.name)
      },
    },
    // Raw key + no host overlay: the pack must fall back to its own table.
    t: (key) => key,
    chrome: { get: () => true },
    settings: { locale },
    host: {
      call: async (method, args) => {
        calls.push({ method, args })
        // The fixture always answers `status` (the page polls it constantly) —
        // unless the check specifically wants the "not loaded yet" state.
        if (method === 'status') return pendingStatus ? new Promise(() => {}) : status
        if (handler) {
          const res = handler(method, args)
          if (res !== undefined) return res
        }
        return { ok: true }
      },
    },
  }
  const local = createRenderer({ strict })
  const mount = new Function('React', 'antd', clientSrc)(local.React, antd)
  const disposer = mount(ctx)
  const doRender = (component, props = {}) => local.render(component, props)
  activeRender = doRender
  return { ctx, registered, calls, disposer, render: doRender, flush: local.flush, r: local }
}

// ── fixtures ──

const BOT = {
  id: 'bot-a',
  label: '工作助理',
  enabled: true,
  appId: 'cli_a',
  appSecret: '••••',
  persona: '你是小发',
  dmPolicy: 'allowlist',
  allowedUserIds: ['ou_a'],
  groupPolicy: 'mention',
  chunkChars: 4000,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  state: 'online',
  online: true,
  appName: '工作助理应用',
  botOpenId: 'ou_bot_cli_a',
  lastError: '',
  lastInboundAt: Date.now(),
  queue: 2,
}

const STATUS = {
  slug: 'feishu-channel',
  enabled: true,
  baseUrl: 'https://open.feishu.cn',
  replyProgress: 'chat',
  running: 1,
  queue: 2,
  maxBots: 5,
  bots: [BOT],
  consoleUrl: 'https://open.feishu.cn/app',
  receiveDocUrl: 'https://open.feishu.cn/document/…',
}

// ── checks ──

// Static copy-table guard: every literal tk('…') key must exist in COPY (a
// missing one renders the raw `plugin.feishu-channel.x` suffix on screen — the exact
// failure a mechanical copy-table refactor produces), and both languages must
// be present for every key.
{
  const copyKeys = new Set([...clientSrc.matchAll(/^ {4}'([a-zA-Z0-9._-]+)': \[/gm)].map((m) => m[1]))
  const literalKeys = new Set([...clientSrc.matchAll(/tk\('([a-zA-Z0-9._-]+)'\)/g)].map((m) => m[1]))
  const missing = [...literalKeys].filter((k) => !copyKeys.has(k))
  ok(missing.length === 0, `every tk() key exists in the copy table (missing: ${missing.join(',') || 'none'})`)
  const dynamicPrefixes = [...clientSrc.matchAll(/tk\((`|')([a-zA-Z0-9._-]*)\1 \+/g)].map((m) => m[2])
  for (const prefix of dynamicPrefixes) {
    const covered = [...copyKeys].filter((k) => k.startsWith(prefix))
    ok(covered.length >= 2, `dynamic tk('${prefix}' + …) keys all exist (${covered.length})`)
  }
  const rows = [...clientSrc.matchAll(/^ {4}'([a-zA-Z0-9._-]+)': \[([\s\S]*?)\],?$/gm)]
  ok(rows.length === copyKeys.size, 'copy rows parsed')
  ok(clientSrc.includes("'panel.note': ["), 'the long page note survived the table refactor')
  // Copy discipline (shared channel-pack contract): user-facing strings never
  // contain internal words.
  const copyText = rows.map((m) => m[2]).join('\n')
  ok(!/(插件|随包|工坊|打包|plugin|bundled|workshop|seed|packaging)/i.test(copyText), 'user-facing copy has no internal words')
}

ok(clientSrc.includes("name: 'plugin.config', id: 'feishu-channel'"), 'registers the config seat with id=feishu')
ok(clientSrc.includes("name: 'shell.main.plugin', id: 'feishu-channel'"), 'registers the full page seat')
ok(!/antd\.Modal\b/.test(clientSrc), 'no Modal anywhere (inline form only)')
ok(/overflowY: 'auto'/.test(clientSrc), 'the page scrolls itself (host .ft-main is overflow:hidden)')
ok(!/window\.api\./.test(clientSrc), 'the page never touches window.api directly (PORT A only)')

{
  const { registered, disposer } = makeHarness({ locale: 'zh', status: STATUS })
  ok(registered.has('plugin.config') && registered.has('shell.main.plugin') && registered.has('shell.nav.item'), 'three seats registered')
  ok(typeof disposer === 'function', 'the mount returns a disposer')
}

// zh render
{
  const { registered, calls } = makeHarness({ locale: 'zh', status: STATUS })
  const Page = registered.get('shell.main.plugin').comp
  const tree = await render(Page)
  const text = textOf(tree)
  ok(calls.some((c) => c.method === 'status'), 'the page asks PORT A for status')
  ok(text.includes('飞书渠道'), 'zh title')
  ok(text.includes('在线'), 'zh connection state')
  ok(text.includes('工作助理'), 'the bot label is shown')
  ok(text.includes('待重发'), 'queue label')
  ok(!/plugin\.feishu-channel\./.test(text), 'no raw i18n key on screen')
  ok(!text.includes('Lark Channel'), 'zh locale shows the Chinese name, not the English one')
  ok(text.includes('飞书') && text.includes('Lark'), 'the brand selector still spells out both services')
  ok(!/open\.(feishu|larksuite)\.cn/.test(text), 'no service host is rendered (hosts live in brands.js)')
  // The bot row tags its brand.
  const tag = findByType(tree, 'tag')
  ok(Boolean(tag) && textOf(tag).includes('飞书'), 'the bot row shows its brand')
}

// en render (the host overlay is absent → the pack's own table must serve English)
{
  const { registered } = makeHarness({ locale: 'en', status: STATUS })
  const Page = registered.get('shell.main.plugin').comp
  const text = textOf(await render(Page))
  ok(text.includes('Lark Channel'), 'en title')
  ok(text.includes('Online'), 'en connection state')
  ok(!/plugin\.feishu-channel\./.test(text), 'no raw i18n key on screen (en)')
  ok(!text.includes('飞书渠道'), 'en locale never falls back to Chinese copy')
}

// the inline form: open, validate, save
{
  const calls = []
  const { registered, r } = makeHarness({
    locale: 'zh',
    status: STATUS,
    handler: (method, args) => {
      calls.push({ method, args })
      return { ok: true, status: STATUS }
    },
  })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  const addBtn = findByText(tree, '新增机器人', 'button')
  ok(Boolean(addBtn), 'the list has an Add-bot button')
  await addBtn.props.onClick()
  await flush()
  tree = await render(Page)
  let text = textOf(tree)
  ok(text.includes('扫码创建应用'), 'a new bot opens on the scan-to-create flow')
  ok(!text.includes('App Secret'), 'credential fields stay behind the manual fallback')
  await findByText(tree, '改用手动填写', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  text = textOf(tree)
  ok(text.includes('手动填写'), 'the manual fallback is an inline view (no Modal)')
  ok(text.includes('App Secret'), 'the credential fields are shown')
  ok(text.includes('人设'), 'per-bot persona field')

  // saving with empty fields must not call the backend
  const saveBtn = findByText(tree, '保存', 'button')
  const before = calls.filter((c) => c.method === 'botsAdd').length
  await saveBtn.props.onClick()
  await flush()
  tree = await render(Page)
  text = textOf(tree)
  ok(calls.filter((c) => c.method === 'botsAdd').length === before, 'an incomplete form is not saved')
  ok(text.includes('请填写名称'), 'and the page says why')

  // fill it in and save
  const setField = async (type, patch) => {
    const node = findByType(tree, type)
    assert.ok(node, `field ${type} exists`)
    node.props.onChange({ target: { value: patch } })
    await flush()
    tree = await render(Page)
  }
  const inputs = () => {
    const out = []
    walk(tree, (node) => {
      if (node.type === antd.Input) out.push(node)
    })
    return out
  }
  const textareas = () => {
    const out = []
    walk(tree, (node) => {
      if (node.type === 'textarea') out.push(node)
    })
    return out
  }
  await setField(antd.Input, '工作助理') // 名称
  inputs()[1].props.onChange({ target: { value: 'cli_new' } }) // App ID
  await flush()
  tree = await render(Page)
  await setField(antd.Input.Password, 'super-secret') // App Secret
  textareas()[1].props.onChange({ target: { value: 'ou_a\nou_b' } }) // 白名单
  await flush()
  tree = await render(Page)
  ok(textareas()[0].props.value === '', 'a brand-new bot starts with an empty persona')
  textareas()[0].props.onChange({ target: { value: '你是小发' } })
  await flush()
  tree = await render(Page)
  await findByText(tree, '保存', 'button').props.onClick()
  await flush()
  const saved = calls.filter((c) => c.method === 'botsAdd').pop()
  ok(Boolean(saved), 'the filled form calls botsAdd')
  ok(saved.args.appId === 'cli_new', 'appId travels')
  ok(saved.args.appSecret === 'super-secret', 'the typed secret travels')
  ok(JSON.stringify(saved.args.allowedUserIds) === JSON.stringify(['ou_a', 'ou_b']), 'the allowlist is split into an array')
  ok(saved.args.groupPolicy === 'mention' && saved.args.dmPolicy === 'allowlist', 'policies have sane defaults')
  ok(saved.args.persona === '你是小发', 'the persona textarea travels')
  ok(!('slug' in saved.args) && !('chunkChars' in saved.args === false), 'payload keeps only the bot fields')
}

// scan-to-create: QR, waiting/slow_down, cancel stops the client polling
{
  const calls = []
  let polls = 0
  const PAIR_START = {
    status: 'polling',
    userCode: 'uc-1',
    qr: { size: 3, rows: ['111', '101', '111'] },
    verificationUrl: 'https://example.invalid/page/launcher?user_code=uc-1&addons=zz',
    fallbackUrl: `${STATUS.baseUrl}/page/cli?user_code=uc-1`,
    intervalMs: 20,
    expiresInMs: 600000,
  }
  const { registered } = makeHarness({
    locale: 'zh',
    status: STATUS,
    handler: (method, args) => {
      calls.push({ method, args })
      if (method === 'pairStart') return PAIR_START
      if (method === 'pairPoll') {
        polls++
        return polls === 1 ? { status: 'polling' } : { status: 'slow_down', intervalMs: 20000 }
      }
      return { ok: true }
    },
  })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  await findByText(tree, '新增机器人', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  await findByText(tree, '扫码创建应用', 'button').props.onClick()
  await flush()
  await flush()
  tree = await render(Page)
  ok(calls.some((c) => c.method === 'pairStart'), 'the scan button starts a device grant')
  const startCall = calls.find((c) => c.method === 'pairStart')
  ok(startCall && startCall.args && startCall.args.brand === 'feishu', 'pairStart carries the selected brand')
  const svg = findByType(tree, 'svg')
  ok(Boolean(svg) && String(svg.props.viewBox) === '0 0 3 3', 'the QR renders as an inline SVG from the matrix')
  let rects = 0
  walk(tree, (n) => {
    if (n && n.type === 'rect') rects += 1
  })
  ok(rects >= 4, 'the matrix becomes rects')
  let text = textOf(tree)
  ok(text.includes('等待扫码'), 'waiting copy is shown')
  ok(!text.includes('Waiting for the scan'), 'zh locale never falls back to English QR copy')
  ok(text.includes(`${STATUS.baseUrl}/page/cli`), 'the fallback link is shown')
  await new Promise((r) => setTimeout(r, 80))
  tree = await render(Page)
  text = textOf(tree)
  ok(text.includes('已扫码，正在确认'), 'slow_down shows its own copy')
  await findByText(tree, '取消扫码', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  ok(calls.some((c) => c.method === 'pairCancel'), 'stopping the scan cancels the backend session')
  ok(Boolean(findByText(tree, '扫码创建应用', 'button')), 'back to the scan start state')
  const after = calls.filter((c) => c.method === 'pairPoll').length
  await new Promise((r) => setTimeout(r, 90))
  ok(calls.filter((c) => c.method === 'pairPoll').length === after, 'cancelling stops the client-side polling')
}

// scan-to-create: the drawn QR is the backend matrix, cell for cell
{
  // Realistic launcher URL (pair.js shape: tracking params + the gzipped addons
  // blob) — long enough to be a real multi-block matrix (size 69), not version 1.
  const QR_URL =
    'https://accounts.example.test/page/launcher?user_code=uc-real&from=sdk' +
    '&source=node-sdk%2Ffatiao-channel&tp=sdk' +
    '&addons=H4sIAAAAAAAAE22OSwoCMRBE79LrMKDLXEUkxEwRAuZDdycgQ-5uEARFt_Xqd1BjCJSscochCbVByB6kKL4s_UIp2wwRH2EFZXde3K0qmQ-wtXNzWaJl-L2W--ObRq69Oa9_LGu9dg6g6zSEgaKv9aTIPze2dx8jIA24cVqxOZ8Dj0bdxQAAAA' +
    '&createOnly=true'
  const matrix = qrMatrixText(QR_URL)
  const size = matrix.size
  const { registered } = makeHarness({
    locale: 'zh',
    status: STATUS,
    handler: (method) =>
      method === 'pairStart'
        ? {
            status: 'polling',
            userCode: 'uc-real',
            qr: matrix,
            fallbackUrl: `${STATUS.baseUrl}/page/cli?user_code=uc-real`,
            intervalMs: 20000,
            expiresInMs: 600000,
          }
        : { status: 'polling' },
  })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  await findByText(tree, '新增机器人', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  await findByText(tree, '扫码创建应用', 'button').props.onClick()
  await flush()
  await flush()
  tree = await render(Page)

  let svg = null
  walk(tree, (n) => {
    if (!svg && n.type === 'svg' && String(n.props.viewBox) === `0 0 ${size} ${size}`) svg = n
  })
  ok(Boolean(svg), `the QR svg uses the backend matrix size (${size})`)
  if (svg) {
    const [bg, dark] = svg.children
    ok(
      Boolean(bg) && bg.type === 'rect' && bg.props.x === 0 && bg.props.y === 0 &&
        bg.props.width === size && bg.props.height === size && bg.props.fill === '#fff',
      'a white rect covers the whole viewBox (QR background)',
    )
    const grid = []
    for (let y = 0; y < size; y++) grid.push(new Array(size).fill('0'))
    let inBounds = true
    walk(dark, (n) => {
      if (n.type !== 'rect') return
      const { x, y, width, height } = n.props
      if (height !== 1 || width < 1 || y < 0 || y >= size || x < 0 || x + width > size) inBounds = false
      else for (let i = 0; i < width; i++) grid[y][x + i] = '1'
    })
    const drawn = grid.map((row) => row.join(''))
    ok(inBounds, 'every dark run stays inside the matrix')
    ok(drawn.join('\n') === matrix.rows.join('\n'), 'the drawn grid equals the backend matrix cell for cell')
    const FINDER = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111']
    const finderAt = (ox, oy) => FINDER.every((row, dy) => drawn[oy + dy].slice(ox, ox + 7) === row)
    ok(finderAt(0, 0) && finderAt(size - 7, 0) && finderAt(0, size - 7), 'the three finder patterns are drawn')
    ok(textOf(tree).includes('user_code=uc-real'), 'the fallback link carries the user code')
  }
}

// brand selector: present in both flows, drives the scan and the saved record
{
  const calls = []
  const { registered } = makeHarness({
    locale: 'zh',
    status: STATUS,
    handler: (method, args) => {
      calls.push({ method, args })
      if (method === 'pairStart') {
        return {
          status: 'polling',
          userCode: 'uc-b',
          qr: { size: 3, rows: ['111', '101', '111'] },
          fallbackUrl: `${STATUS.baseUrl}/page/cli?user_code=uc-b`,
          intervalMs: 20000,
          expiresInMs: 600000,
        }
      }
      if (method === 'pairPoll') return { status: 'polling' }
      return { ok: true, status: STATUS }
    },
  })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  await findByText(tree, '新增机器人', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  // Scan flow: the selector is on screen before the QR button.
  const larkRadio = findByText(tree, 'Lark', 'radio-button')
  ok(Boolean(larkRadio), 'the scan flow shows the brand selector')
  const brandGroup = findByType(tree, 'radio-group')
  ok(Boolean(brandGroup), 'the brand selector is a radio group')
  brandGroup.props.onChange({ target: { value: 'lark' } })
  await flush()
  tree = await render(Page)
  await findByText(tree, '扫码创建应用', 'button').props.onClick()
  await flush()
  await flush()
  const started = calls.find((c) => c.method === 'pairStart')
  ok(started && started.args && started.args.brand === 'lark', 'the selected brand rides pairStart')
  await findByText(await render(Page), '取消扫码', 'button').props.onClick()
  await flush()
  // Manual flow: the save payload carries the same brand.
  tree = await render(Page)
  await findByText(tree, '改用手动填写', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  ok(Boolean(findByText(tree, 'Lark', 'radio-button')), 'the manual flow keeps the brand selector')
  const fields = []
  walk(tree, (node) => {
    if (node.type === antd.Input) fields.push(node)
  })
  fields[0].props.onChange({ target: { value: 'Lark 机器人' } })
  fields[1].props.onChange({ target: { value: 'cli_lark_new' } })
  await flush()
  tree = await render(Page)
  const pass = findByType(tree, 'input-password')
  pass.props.onChange({ target: { value: 's3cret' } })
  await flush()
  tree = await render(Page)
  await findByText(tree, '保存', 'button').props.onClick()
  await flush()
  const added = calls.filter((c) => c.method === 'botsAdd').pop()
  ok(added && added.args.brand === 'lark', 'the manual save carries the selected brand')
}

// React 18 StrictMode (dev) double-mount: the QR must still render
{
  // Regression: PairPanel's unmount cleanup set `aliveRef.current = false` and
  // the effect never re-armed it, so after StrictMode's mount→cleanup→mount the
  // pairStart resolution was dropped (and the poll loop never started): the
  // backend logged "app registration started" while the page stayed on the
  // start screen.
  const calls = []
  const PAIR_START = {
    status: 'polling',
    userCode: 'uc-strict',
    qr: qrMatrixText('https://accounts.feishu.cn/page/launcher?user_code=uc-strict&addons=zz'),
    fallbackUrl: `${STATUS.baseUrl}/page/cli?user_code=uc-strict`,
    intervalMs: 20000,
    expiresInMs: 600000,
  }
  const { registered } = makeHarness({
    locale: 'zh',
    status: STATUS,
    strict: true,
    handler: (method, args) => {
      calls.push({ method, args })
      if (method === 'pairStart') return PAIR_START
      if (method === 'pairPoll') return { status: 'polling' }
      return { ok: true }
    },
  })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  await findByText(tree, '新增机器人', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  await findByText(tree, '扫码创建应用', 'button').props.onClick()
  await flush()
  await flush()
  tree = await render(Page)
  const startCall = calls.find((c) => c.method === 'pairStart')
  ok(Boolean(startCall), 'StrictMode: the scan still starts a device grant')
  const svg = findByType(tree, 'svg')
  ok(Boolean(svg) && String(svg.props.viewBox) === `0 0 ${PAIR_START.qr.size} ${PAIR_START.qr.size}`, 'StrictMode double-mount: the QR still renders')
  ok(textOf(tree).includes('等待扫码'), 'StrictMode: the waiting state applies after the remount')
}

// scan-to-create: denied -> retry -> expired -> retry -> completed (+ other-brand warning)
{
  const states = [
    { status: 'denied' },
    { status: 'expired' },
    { status: 'completed', mismatch: true, brand: 'lark', botId: 'b9', botLabel: '新机器人' },
  ]
  let starts = 0
  let step = 0
  const calls = []
  const { registered } = makeHarness({
    locale: 'zh',
    status: STATUS,
    handler: (method, args) => {
      calls.push({ method, args })
      if (method === 'pairStart') {
        starts++
        return {
          status: 'polling',
          userCode: 'uc-2',
          qr: { size: 3, rows: ['111', '101', '111'] },
          fallbackUrl: `${STATUS.baseUrl}/page/cli?user_code=uc-2`,
          intervalMs: 20,
          expiresInMs: 600000,
        }
      }
      if (method === 'pairPoll') return states[Math.min(step++, states.length - 1)]
      return { ok: true }
    },
  })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  await findByText(tree, '新增机器人', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  await findByText(tree, '扫码创建应用', 'button').props.onClick()
  await flush()
  await flush()
  tree = await render(Page)
  let text = textOf(tree)
  ok(text.includes('你在手机上取消了授权'), 'denied copy')
  await findByText(tree, '重新生成二维码', 'button').props.onClick()
  await flush()
  await flush()
  tree = await render(Page)
  text = textOf(tree)
  ok(text.includes('二维码已过期'), 'expired copy')
  await findByText(tree, '重新生成二维码', 'button').props.onClick()
  await flush()
  await flush()
  tree = await render(Page)
  text = textOf(tree)
  ok(text.includes('应用已创建'), 'completed copy')
  ok(text.includes('另一套服务'), 'the other-service warning is shown when the brand differs')
  const pollCount = calls.filter((c) => c.method === 'pairPoll').length
  await new Promise((r) => setTimeout(r, 60))
  ok(calls.filter((c) => c.method === 'pairPoll').length === pollCount, 'a terminal state stops the polling')
  ok(starts === 3, 'each retry starts a fresh device grant')
  await findByText(tree, '完成', 'button').props.onClick()
  await flush()
  ok(Boolean(findByText(await render(Page), '新增机器人', 'button')), 'Done returns to the bot list')
}

// scan-to-create: a failed pairStart surfaces the reason and offers the button again
{
  const { registered } = makeHarness({
    locale: 'zh',
    status: STATUS,
    handler: (method) => {
      if (method === 'pairStart') throw new Error('注册服务暂不可用')
      return { ok: true }
    },
  })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  await findByText(tree, '新增机器人', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  await findByText(tree, '扫码创建应用', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  const text = textOf(tree)
  ok(text.includes('注册服务暂不可用'), 'a failed pairStart surfaces the reason')
  ok(Boolean(findByText(tree, '扫码创建应用', 'button')), 'and the page can try again')
}

// per-bot actions on the list
{
  const { registered, calls } = makeHarness({ locale: 'zh', status: STATUS, handler: (m) => ({ ok: true, status: STATUS }) })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  const switches = []
  walk(tree, (node) => {
    if (node.type === 'switch') switches.push(node)
  })
  ok(switches.length >= 2, 'the global switch and per-bot switches all render')
  // The row switch is the last one in document order; the first is the channel switch.
  await switches[switches.length - 1].props.onChange(false)
  await flush()
  const call = calls.filter((c) => c.method === 'botsSetEnabled').pop()
  ok(Boolean(call) && call.args.id === 'bot-a' && call.args.enabled === false, 'the row switch disables that bot')
  tree = await render(Page)
  const reconnect = findByText(tree, '重连', 'button')
  ok(Boolean(reconnect), 'reconnect action exists')
  await reconnect.props.onClick()
  await flush()
  ok(calls.some((c) => c.method === 'botsReconnect'), 'reconnect hits PORT A')
}

// masked secret must be carried back unchanged when editing
{
  const { registered, calls } = makeHarness({ locale: 'zh', status: STATUS, handler: (m) => ({ ok: true, status: STATUS }) })
  const Page = registered.get('shell.main.plugin').comp
  let tree = await render(Page)
  await findByText(tree, '编辑', 'button').props.onClick()
  await flush()
  tree = await render(Page)
  const maskField = findByType(tree, 'input-password')
  ok(maskField.props.value === '••••', 'the stored secret is shown as the mask')
  await findByText(tree, '保存', 'button').props.onClick()
  await flush()
  const saved = calls.filter((c) => c.method === 'botsUpdate').pop()
  ok(Boolean(saved) && saved.args.appSecret === '••••', 'the mask is sent back, never blanked')
  ok(saved.args.id === 'bot-a', 'update targets the edited bot')
}

// disabled channel: the global switch still renders, the list stays visible
{
  const { registered } = makeHarness({ locale: 'zh', status: { ...STATUS, enabled: false, bots: [] } })
  const Page = registered.get('shell.main.plugin').comp
  const text = textOf(await render(Page))
  ok(text.includes('开启飞书渠道'), 'the global switch is on the page')
  ok(text.includes('还没有机器人'), 'the empty state explains how to start')
}

// config page seat + nav item render without props
{
  const { registered } = makeHarness({ locale: 'zh', status: STATUS })
  const hint = textOf(await render(registered.get('plugin.config').comp, {}))
  ok(hint.includes('左侧栏'), 'the config seat points at the sidebar page')
  const nav = textOf(await render(registered.get('shell.nav.item').comp, { mainView: 'plugin' }))
  ok(nav.includes('飞书渠道'), 'the nav item renders its label')
  // The host picks the page by pluginId: this pack must announce ITS OWN slug,
  // never another pack's (a copy-paste slip here shipped before). Fresh harness
  // so the nav effect caches the switcher (already-seen path = no re-run).
  const clickHarness = makeHarness({ locale: 'zh', status: STATUS })
  let opened = null
  globalThis.window = { dispatchEvent: (e) => { opened = e } }
  try {
    let clickable = null
    walk(await render(clickHarness.registered.get('shell.nav.item').comp, { mainView: 'plugin', onMainViewChange: () => {} }), (node) => {
      if (!clickable && node.props && typeof node.props.onClick === 'function') clickable = node
    })
    ok(Boolean(clickable), 'the nav item is clickable')
    clickable.props.onClick()
  } finally {
    delete globalThis.window
  }
  ok(opened && opened.type === 'fatiao:open-plugin-page', 'the nav item dispatches the page selector event')
  ok(opened && opened.detail && opened.detail.pluginId === 'feishu-channel', 'the selector event carries its own slug, never another pack\u2019s')
}

// status not loaded yet: the settings card must not write a half-known config
{
  const { registered, calls } = makeHarness({ locale: 'zh', status: undefined, pendingStatus: true })
  const Page = registered.get('shell.main.plugin').comp
  const tree = await render(Page)
  const selects = []
  walk(tree, (node) => {
    if (node.type === 'select') selects.push(node)
  })
  const channelSwitch = findByType(tree, 'switch')
  // One select only: the service endpoint is pinned per pack (feishu vs lark are
  // separate packs now), so the settings card shows on/off + progress level.
  ok(selects.length === 1 && Boolean(channelSwitch), 'the settings card renders before status arrives')
  ok(channelSwitch.props.disabled === true && selects.every((s) => s.props.disabled === true), 'every settings control is disabled until status loads')
  // The bug this locks: `saveSettings` used to build the payload from `status || {}`,
  // so touching the address select wrote enabled:false and switched the channel off.
  selects[0].props.onChange('chat')
  await flush()
  ok(calls.filter((c) => c.method === 'configSet').length === 0, 'no config is written before status loads')
}

// harness sanity: a setState from an event handler must be visible next render
{
  const local = createRenderer()
  const Counter = () => {
    const [n, setN] = local.React.useState(0)
    return local.React.createElement('div', null, local.React.createElement('button', { onClick: () => setN((v) => v + 1) }, `count:${n}`))
  }
  let tree = await local.render(Counter)
  ok(textOf(tree).includes('count:0'), 'harness: initial state renders')
  await findByText(tree, 'count:0', 'button').props.onClick()
  tree = await local.render(Counter)
  ok(textOf(tree).includes('count:1'), 'harness: state updates re-render')
}

console.log(`\nui.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
