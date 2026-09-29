// qq/ui.selfcheck.mjs — the config page contract for ui/client.js.
//
// Pure node, no Electron: the host mounts a pack's UI with
// `new Function('React', 'antd', source)(React, antd)` and hands it a ctx. This
// file mounts the real client.js with a tiny hook runtime (state survives a
// render, effects flush, cleanups run) and drives the page.
//
// Contract under test:
//   - three seats, id === slug; no Modal anywhere (Windows flash regression)
//   - the global switch ships the FULL declared key set on every save
//   - 新增机器人 leads with 扫码绑定 (idle → waiting with the QR <img> →
//     bound/closes), the manual AppID/AppSecret fields stay behind 手动填写,
//     closing the form cancels a pending scan, and every PORT A name the UI
//     calls exists in backend.js under the host's method regex
//   - copy: no dev words, zh renders Chinese, en renders English
//
// Run: node apps/desktop/resources/plugins/qq-channel/ui.selfcheck.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { qrMatrixText } from './qr.js'

const here = dirname(fileURLToPath(import.meta.url))
const clientSrc = readFileSync(join(here, 'ui', 'client.js'), 'utf8')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

// ── antd stub (sentinels so the walker can find exact controls) ──

const stubAntd = new Proxy(
  {
    Typography: { Text: 'span' },
    Input: 'input',
    Button: 'button',
    Switch: 'antd-switch',
    Select: 'antd-select',
    Radio: { Group: 'radio-group', Button: 'radio-button' },
    Popconfirm: 'popconfirm',
    Empty: 'empty',
  },
  { get: (target, prop) => (prop in target ? target[prop] : 'div') },
)

// ── minimal hook runtime (state + effects, enough to drive the page) ──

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

// ── tree helpers ──

function walk(node, out = []) {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}
const elementsOf = (tree, type) => walk(tree).filter((n) => n.type === type)
const textOf = (tree) => {
  let out = ''
  for (const node of walk(tree)) {
    for (const child of node.children || []) if (typeof child === 'string' || typeof child === 'number') out += `${child} `
  }
  return out
}
const buttonByText = (tree, text) =>
  elementsOf(tree, 'button').find((b) => (b.children || []).some((c) => typeof c === 'string' && c.includes(text)))

/** Captures the page's intervals so the 2s poll can be fired deterministically. */
function captureIntervals() {
  const realSet = globalThis.setInterval
  const realClear = globalThis.clearInterval
  const timers = []
  globalThis.setInterval = (cb, ms) => {
    const t = { cb, ms, cleared: false }
    timers.push(t)
    return t
  }
  globalThis.clearInterval = (t) => {
    if (t && typeof t === 'object') t.cleared = true
  }
  return {
    tick() {
      for (const t of timers) if (!t.cleared) t.cb()
    },
    restore() {
      globalThis.setInterval = realSet
      globalThis.clearInterval = realClear
    },
  }
}

const pump = async (rounds = 10) => {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setTimeout(r, 0))
}

function harness(ctxOverrides = {}) {
  const registered = []
  const base = {
    slots: {
      register: (meta, comp) => {
        registered.push({ meta, comp })
        return () => {}
      },
    },
    t: (k) => k,
    chrome: { get: () => true },
    config: {},
    settings: { locale: 'zh' },
    host: { call: async () => ({ ok: true }) },
    ...ctxOverrides,
  }
  const mountFn = new Function('React', 'antd', clientSrc)(runtime.React, stubAntd)
  const dispose = mountFn(base)
  return { registered, dispose }
}

function renderSeat(h, name, props) {
  const entry = h.registered.find((r) => r.meta.name === name)
  assert.ok(entry, `seat not registered: ${name}`)
  return runtime.mount(entry.comp, props || {})
}

// ── 1. registration surface ──

await check('the page mounts with no window at all (host dry-run path)', () => {
  const timers = captureIntervals()
  try {
    const h = harness({})
    const inst = renderSeat(h, 'shell.main.plugin', {})
    assert.ok(inst.tree(), 'the seat rendered')
    inst.unmount()
    assert.equal(typeof h.dispose, 'function', 'the mount must return a disposer')
    h.dispose()
  } finally {
    timers.restore()
  }
})

await check('seats are registered with id === slug', () => {
  const h = harness({})
  assert.ok(h.registered.some((r) => r.meta.name === 'plugin.config' && r.meta.id === 'qq-channel'))
  assert.ok(h.registered.some((r) => r.meta.name === 'shell.main.plugin' && r.meta.id === 'qq-channel'))
  assert.ok(h.registered.some((r) => r.meta.name === 'shell.nav.item' && r.meta.id === 'qq-channel'))
})

await check('no Modal is used anywhere (Windows flash regression)', () => {
  assert.ok(!/antd\.Modal\b/.test(clientSrc), 'the config page must stay an inline view')
})

// ── 2. global settings ──

await check('the global switch reflects config and saving ships the FULL declared key set', async () => {
  const sent = []
  const calls = []
  const timers = captureIntervals()
  globalThis.window = {
    api: {
      pluginsSetConfig: (args) => {
        sent.push(args)
        return Promise.resolve({ ok: true })
      },
    },
  }
  try {
    const h = harness({
      config: { enabled: false, baseUrl: 'https://custom.example', replyProgress: 'verbose' },
      host: {
        call: (name, args) => {
          calls.push({ name, args })
          return Promise.resolve({ ok: true, value: {} })
        },
      },
    })
    const inst = renderSeat(h, 'shell.main.plugin', {})
    await pump()
    inst.render()
    const nodes = walk(inst.tree())
    const switches = nodes.filter((n) => n.type === 'antd-switch')
    assert.equal(switches.length, 1, 'with no bots there is exactly one switch: the global one')
    assert.equal(switches[0].props.checked, false, 'the switch reflects the stored enabled:false')
    const select = nodes.find((n) => n.type === 'antd-select')
    assert.ok(select, 'the progress selector is rendered')
    assert.equal(select.props.value, 'verbose')
    assert.deepEqual(
      select.props.options.map((o) => o.value).sort(),
      ['chat', 'off', 'verbose'],
    )

    switches[0].props.onChange(true)
    await pump()
    assert.equal(sent.length, 1, 'the switch saves immediately')
    assert.equal(sent[0].pluginId, 'qq-channel')
    const declared = JSON.parse(readFileSync(join(here, 'options.json'), 'utf8')).options.map((o) => o.key).sort()
    assert.deepEqual(Object.keys(sent[0].config).sort(), declared, 'every declared key must be carried')
    assert.equal(sent[0].config.enabled, true)
    assert.equal(sent[0].config.baseUrl, 'https://custom.example', 'baseUrl is not rendered but must survive')
    assert.equal(sent[0].config.replyProgress, 'verbose', 'a switch flip must not reset the other keys')
    assert.ok(calls.some((c) => c.name === 'sync'), 'the backend is asked to re-sync the connections')

    select.props.onChange('off')
    await pump()
    assert.equal(sent.length, 2)
    assert.equal(sent[1].config.replyProgress, 'off')
    assert.equal(sent[1].config.enabled, true, 'a select change must keep the value the switch just set')
    assert.equal(sent[1].config.baseUrl, 'https://custom.example')
    inst.unmount()
    h.dispose()
  } finally {
    delete globalThis.window
    timers.restore()
  }
})

await check('every PORT A call the UI makes is registered and passes the host gate', () => {
  // The dotted `bots.list` variant that used to live here threw inside
  // hostBridge.registerService at pack load AND was rejected by the renderer IPC
  // router — with the pack's selfchecks green, because their stub bridge accepts
  // any name. This ties the two halves (UI call sites ⇄ backend service keys)
  // together and mirrors the host's method regex.
  const names = [...new Set([...clientSrc.matchAll(/\bcall\('([^']+)'/g)].map((m) => m[1]))]
  assert.ok(names.length >= 8, `expected several PORT A calls, found ${names.length}`)
  const backend = readFileSync(join(here, 'backend.js'), 'utf8')
  const block = backend.slice(backend.indexOf('const services = {'), backend.indexOf('// ── send-file native tool'))
  const registered = [...block.matchAll(/^ {2}([A-Za-z][A-Za-z0-9_]*):/gm)].map((m) => m[1])
  assert.ok(registered.length >= 12, 'the services block was located')
  for (const name of names) {
    assert.ok(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name), `host gate would reject this method: ${name}`)
    assert.ok(registered.includes(name), `ui/client.js calls '${name}' but backend.js registers [${registered.join(', ')}]`)
  }
})

// ── 3. scan-to-bind (扫码绑定) ──

// The backend ships `qr = {size, rows:'0101…'}` built by qr.js; the UI must
// draw THAT matrix. A fabricated 3×3 stub can't tell a correct drawing from an
// empty one, so the page tests below use the REAL 37×37 matrix of the real
// connect URL and reconstruct the grid from the rendered run-length rects.
const REAL_URL = 'https://q.qq.com/qqbot/openclaw/connect.html?task_id=TASK-1&source=fatiao&_wv=2'
const REAL_QR = qrMatrixText(REAL_URL)

/** A page harness whose host answers status/pairStart/pairPoll/pairCancel.
 *  `pairStartQueue` scripts per-call pairStart replies (superseded starts). */
function pairHarness({ locale = 'zh', pairStartQueue = null } = {}) {
  const calls = []
  const state = {
    bots: [],
    pairPoll: { status: 'pending' },
    qr: REAL_QR,
  }
  let startIdx = 0
  const host = {
    call: async (name, args) => {
      calls.push({ name, args })
      if (name === 'status') {
        return {
          slug: 'qq-channel',
          enabled: true,
          baseUrl: 'https://api.bot.qq.com',
          replyProgress: 'chat',
          bots: state.bots,
          config: { enabled: true, baseUrl: 'https://api.bot.qq.com', replyProgress: 'chat' },
        }
      }
      if (name === 'pairStart') {
        if (pairStartQueue && startIdx < pairStartQueue.length) return pairStartQueue[startIdx++]
        return { taskId: 'TASK-1', qr: state.qr, expiresInMs: 300000 }
      }
      if (name === 'pairPoll') return state.pairPoll
      return { ok: true }
    },
  }
  const timers = captureIntervals()
  const h = harness({ host, settings: { locale } })
  const inst = renderSeat(h, 'shell.main.plugin', {})
  const cleanup = () => {
    inst.unmount()
    h.dispose()
    timers.restore()
  }
  return { h, inst, calls, state, timers, cleanup }
}

const openedForm = async (inst, timers, addLabel = '新增机器人') => {
  await pump()
  inst.render()
  const add = buttonByText(inst.tree(), addLabel)
  assert.ok(add, `the list view offers ${addLabel}`)
  add.props.onClick()
  await pump()
  return inst.render()
}

await check('the add-bot form leads with 扫码绑定 and hides the manual fields', async () => {
  const { inst, calls, timers, cleanup } = pairHarness({})
  try {
    const form = await openedForm(inst, timers)
    const scan = buttonByText(form, '扫码绑定')
    assert.ok(scan, 'the primary scan action is on the form')
    assert.equal(elementsOf(form, 'input').length, 0, 'no manual input before 手动填写')
    assert.ok(!buttonByText(form, '保存'), 'nothing to save while the scan path is showing')
    assert.ok(buttonByText(form, '手动填写'), 'the manual fallback toggle is present')
    assert.ok(!calls.some((c) => c.name === 'pairStart'), 'opening the form must not start a scan')
  } finally {
    cleanup()
  }
})

await check('scan → waiting draws the REAL matrix (cells reconstructed from the run-length rects)', async () => {
  const { inst, calls, state, timers, cleanup } = pairHarness({})
  try {
    const form = await openedForm(inst, timers)
    buttonByText(form, '扫码绑定').props.onClick()
    await pump()
    const waiting = inst.render()
    const svg = elementsOf(waiting, 'svg').find((n) => String(n.props.viewBox || '') === `0 0 ${REAL_QR.size} ${REAL_QR.size}`)
    assert.ok(svg, 'the QR renders as an inline SVG with the matrix viewBox')
    const black = elementsOf(svg, 'g').find((n) => n.props && n.props.fill === '#000')
    assert.ok(black, 'the dark cell layer exists')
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
    assert.ok(want.size > 500, 'the real connect-URL matrix is a real QR code')
    assert.deepEqual(painted, want, 'the drawn rects must reproduce the matrix cell for cell')
    assert.ok(elementsOf(black, 'rect').length < want.size, 'runs compress the DOM (strictly fewer rects than dark cells)')
    assert.ok(!elementsOf(waiting, 'input').length, 'manual fields still collapsed while scanning')
    assert.ok(textOf(waiting).includes('用手机 QQ 扫码完成绑定'), 'the scan hint is rendered')
    assert.ok(calls.some((c) => c.name === 'pairStart'), 'pairStart was called')

    timers.tick()
    await pump()
    assert.ok(calls.some((c) => c.name === 'pairPoll'), 'the page polls the bind task while pending')

    // Bound: the backend already created the bot; the page drops the QR and
    // shows the new row from the next status refresh.
    state.pairPoll = { status: 'completed', botId: 'b1' }
    state.bots = [{ id: 'b1', label: 'QQ 机器人', enabled: true, state: 'connecting', appIdHint: '1234…56', hasSecret: true }]
    timers.tick()
    await pump()
    const done = inst.render()
    assert.ok(!buttonByText(done, '扫码绑定'), 'the form closed on success')
    assert.ok(!elementsOf(done, 'img').some((n) => String(n.props.src || '').includes('QR-PLACEHOLDER')), 'the QR is gone')
    assert.ok(textOf(done).includes('QQ 机器人'), 'the paired bot appears in the list')
    assert.ok(textOf(done).includes('已绑定'), 'the bound state is shown')
    assert.ok(!calls.some((c) => c.name === 'pairCancel'), 'a completed scan is not cancelled')
  } finally {
    cleanup()
  }
})

await check('a stale qrDataUrl reply never enters the waiting state (the wire is {size, rows})', async () => {
  // The 232 KB data: URL that never reached the renderer: if it ever comes
  // back, the page must NOT show a waiting state without a drawable matrix.
  const { inst, timers, cleanup } = pairHarness({
    pairStartQueue: [{ taskId: 'T', qrDataUrl: 'data:image/svg+xml;base64,' + 'A'.repeat(2048), expiresInMs: 300000 }],
  })
  try {
    const form = await openedForm(inst, timers)
    buttonByText(form, '扫码绑定').props.onClick()
    await pump()
    const after = inst.render()
    assert.ok(!elementsOf(after, 'svg').some((n) => String(n.props.viewBox || '').startsWith('0 0 ')), 'no QR is drawn')
    assert.ok(!textOf(after).includes('等待扫码'), 'no fake waiting state')
    assert.ok(!clientSrc.includes('qrDataUrl'), 'the stale data-URL field must not reappear in the UI half')
  } finally {
    cleanup()
  }
})

await check('a late superseded start reply (no QR) is ignored and keeps the live QR', async () => {
  const { inst, calls, timers, cleanup } = pairHarness({
    // Click 1 owns the QR; click 2's reply loses the race and comes back as the
    // idle snapshot (no qr) AFTER it. Without the `if (!qr) return` guard the
    // second reply would clobber the live QR with an empty waiting state.
    pairStartQueue: [{ taskId: 'TASK-1', qr: REAL_QR, expiresInMs: 300000 }, { status: 'idle' }],
  })
  try {
    const form = await openedForm(inst, timers)
    const scan = buttonByText(form, '扫码绑定')
    scan.props.onClick()
    scan.props.onClick()
    await pump()
    const waiting = inst.render()
    assert.equal(calls.filter((c) => c.name === 'pairStart').length, 2, 'both clicks hit pairStart (the backend dedupes)')
    const svg = elementsOf(waiting, 'svg').find((n) => String(n.props.viewBox || '') === `0 0 ${REAL_QR.size} ${REAL_QR.size}`)
    assert.ok(svg, 'the live QR survives the late superseded reply')
    assert.ok(textOf(waiting).includes('等待扫码'), 'the page is in the waiting state')
    assert.ok(!textOf(waiting).includes('绑定失败'), 'the superseded idle snapshot is not an error')
  } finally {
    cleanup()
  }
})

await check('expired and retcode errors render their terminal copy, not a spinner', async () => {
  const first = pairHarness({})
  try {
    const form = await openedForm(first.inst, first.timers)
    buttonByText(form, '扫码绑定').props.onClick()
    await pump()
    first.state.pairPoll = { status: 'expired' }
    first.timers.tick()
    await pump()
    const expired = textOf(first.inst.render())
    assert.ok(expired.includes('二维码已过期'), 'the expired state is explained')
  } finally {
    first.cleanup()
  }

  const second = pairHarness({})
  try {
    const form = await openedForm(second.inst, second.timers)
    buttonByText(form, '扫码绑定').props.onClick()
    await pump()
    second.state.pairPoll = { status: 'error', error: 'QQ 扫码绑定失败：查询绑定结果失败 [retcode 41001]：revoked' }
    second.timers.tick()
    await pump()
    const errored = textOf(second.inst.render())
    assert.ok(errored.includes('绑定失败'), 'the error state is rendered')
    assert.ok(errored.includes('retcode 41001'), 'the platform retcode reaches the user')
  } finally {
    second.cleanup()
  }
})

await check('closing the form mid-scan cancels the bind task', async () => {
  const { inst, calls, timers, cleanup } = pairHarness({})
  try {
    const form = await openedForm(inst, timers)
    buttonByText(form, '扫码绑定').props.onClick()
    await pump()
    const waiting = inst.render()
    buttonByText(waiting, '取消').props.onClick()
    await pump()
    const closed = inst.render()
    assert.ok(!buttonByText(closed, '扫码绑定'), 'the form closed')
    assert.ok(calls.some((c) => c.name === 'pairCancel'), 'the pending task was cancelled')
  } finally {
    cleanup()
  }
})

await check('unmounting the page cancels a pending scan (no poll loop outlives the page)', async () => {
  const { inst, calls, timers, cleanup } = pairHarness({})
  try {
    const form = await openedForm(inst, timers)
    buttonByText(form, '扫码绑定').props.onClick()
    await pump()
    assert.ok(buttonByText(inst.render(), '取消'), 'a scan is pending before the unmount')
    inst.unmount()
    await pump()
    assert.ok(calls.some((c) => c.name === 'pairCancel'), 'the pending bind task was cancelled on unmount')
    const pollsBefore = calls.filter((c) => c.name === 'pairPoll').length
    timers.tick()
    await pump()
    assert.equal(calls.filter((c) => c.name === 'pairPoll').length, pollsBefore, 'the page poll interval was cleared')
  } finally {
    cleanup()
  }
})

await check('手动填写 reveals the AppID/AppSecret fallback and a save button', async () => {
  const { inst, calls, timers, cleanup } = pairHarness({})
  try {
    const form = await openedForm(inst, timers)
    buttonByText(form, '手动填写').props.onClick()
    await pump()
    const manual = inst.render()
    const inputs = elementsOf(manual, 'input')
    assert.ok(inputs.length >= 2, `expected the AppID/AppSecret inputs, found ${inputs.length}`)
    assert.ok(buttonByText(manual, '保存'), 'the manual path can be saved')
    assert.ok(buttonByText(manual, '改用手机扫码'), 'the user can switch back to scanning')
    assert.ok(textOf(manual).includes('AppID'), 'the manual copy mentions AppID')
    assert.ok(!calls.some((c) => c.name === 'pairStart'), 'opening the manual form must not start a scan')
  } finally {
    cleanup()
  }
})

// ── 4. config seat / nav / copy ──

await check('the config seat is only a pointer at the page', async () => {
  globalThis.window = { dispatchEvent: () => {} }
  try {
    const h = harness({})
    const inst = renderSeat(h, 'plugin.config', {})
    const nodes = walk(inst.tree())
    const buttons = elementsOf(inst.tree(), 'button')
    assert.ok(buttons.length >= 1, 'the hint card has the open button')
    buttons[0].props.onClick()
    assert.ok(nodes.length > 0)
    inst.unmount()
    h.dispose()
  } finally {
    delete globalThis.window
  }
})

await check('the nav item dispatches the page selector event with this pack slug', () => {
  // The stub runtime does not run the switcherRef effect, so assert the source
  // order instead: the dispatch must come first (a switcher early-return
  // strands it).
  const block = clientSrc.slice(clientSrc.indexOf('const QqNavItem'), clientSrc.indexOf('const active = mainView'))
  const open = block.slice(block.indexOf('const open = () =>'), block.indexOf('const active ='))
  assert.ok(open.includes("new CustomEvent('fatiao:open-plugin-page'"), 'nav open() must dispatch the selector event')
  assert.ok(open.includes("pluginId: 'qq-channel'"), 'the event carries this pack slug')
  const dispatchIdx = open.indexOf('fatiao:open-plugin-page')
  const switcherIdx = open.indexOf("switcherRef.current('plugin')")
  assert.ok(switcherIdx > dispatchIdx, 'the dispatch must come before the switcher call')
})

await check('copy table: no dev words, zh renders Chinese, en renders English', async () => {
  const table = clientSrc.slice(clientSrc.indexOf('const STRINGS = {'), clientSrc.indexOf('const uiLang'))
  assert.ok(table.length > 1000, 'copy table found in the source')
  for (const banned of ['插件', '工坊', '打包', 'seed', 'plugin']) {
    assert.ok(!new RegExp(banned, 'i').test(table), `copy table has no dev word: ${banned}`)
  }

  const zh = pairHarness({ locale: 'zh' })
  try {
    const tree = await openedForm(zh.inst, zh.timers)
    assert.ok(textOf(tree).includes('扫码绑定'), 'zh renders Chinese')
    assert.ok(!/plugin\.qq-channel\./.test(textOf(tree)), 'no raw i18n keys are rendered')
  } finally {
    zh.cleanup()
  }

  const en = pairHarness({ locale: 'en' })
  try {
    const tree = await openedForm(en.inst, en.timers, 'Add bot')
    const text = textOf(tree)
    assert.ok(text.includes('Scan to bind'), 'en renders English')
    assert.ok(!text.includes('扫码绑定'), 'en render shows no Chinese copy')
    assert.ok(!/plugin\.qq-channel\./.test(text), 'no raw i18n keys are rendered (en)')
  } finally {
    en.cleanup()
  }
})

console.log(`\nui.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
