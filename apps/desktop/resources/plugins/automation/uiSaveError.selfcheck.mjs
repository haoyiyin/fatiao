// automation/uiSaveError.selfcheck.mjs — #198: a save rejection shows ITS OWN reason.
//
// Run: node apps/desktop/resources/plugins/automation/uiSaveError.selfcheck.mjs
//
// WHY: the page used to answer every rejected job op with the generic localized
// key (`plugin.automation.errors.save` → "Save failed" / 「保存失败」), and the
// catch took no argument at all — so the precise, already-localized reason the
// pack backend throws (backend.js upsertJobOp → upsertPluginJob → cronErrorText,
// e.g. 「这个智能体的定时任务已达上限（20 个），先删除一个再新建。」) never
// reached the user. QA-1029c #198 measured exactly that collapse.
//
// This gate mounts the REAL ui/client.js through the host's own wrapper
// (`new Function('React','antd', src)`), drives real handlers, and asserts the
// toast text — it does not re-implement the mapping:
//
//   (i)   `upsertJob` rejects with a non-empty string  → the toast IS that string
//         (and not the generic key);
//   (ii)  `upsertJob` rejects with a NON-string (number) → the localized generic
//         key is used (never '', never "undefined");
//   (iii) the save keeps the form open and clears the saving flag;
//   (iv)  the OTHER three op call sites (setJobEnabled / removeJob / runJobNow)
//         surface their own reason too — the spec's "one shape, six call sites".
//
// Mutation contract: reverting any `.catch((e) => …rejectionText(e, …))` to the
// old `.catch(() => …t('…errors.save'))` turns the matching check RED by name.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(HERE, 'ui', 'client.js'), 'utf8')

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.stack ? e.stack : e)
  }
}

// ── tiny React + antd stubs (same shape as the agents page suite) ──────────

const hookState = { cursor: 0, effects: [], key: 'root', counts: new Map(), namespaces: new Map() }
function namespace() {
  let ns = hookState.namespaces.get(hookState.key)
  if (!ns) {
    ns = { slots: [] }
    hookState.namespaces.set(hookState.key, ns)
  }
  return ns
}
function slotAt(i, make) {
  const ns = namespace()
  if (!ns.slots[i]) ns.slots[i] = make()
  return ns.slots[i]
}
function callComponent(type, props) {
  const name = type.name || 'Anonymous'
  const idx = hookState.counts.get(name) || 0
  hookState.counts.set(name, idx + 1)
  const key = `${name}#${idx}`
  const prevKey = hookState.key
  const prevCursor = hookState.cursor
  hookState.key = key
  hookState.cursor = 0
  try {
    return type(props)
  } finally {
    hookState.key = prevKey
    hookState.cursor = prevCursor
  }
}
const React = {
  createElement: (type, props, ...children) => {
    const merged = { ...(props || {}), children }
    if (typeof type === 'function') return callComponent(type, merged)
    return { type, props: merged, children }
  },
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
    return slotAt(i, () => ({ ref: { current: v } })).ref
  },
  Fragment: 'fragment',
}

const toasts = []
const element = (tag) => (props) => ({ type: tag, props: props || {}, children: (props && props.children) || [] })
const Table = (props) => ({
  type: 'div',
  props: {},
  children: (props.dataSource || []).map((row, ri) => ({
    type: 'div',
    props: { key: 'row' + ri },
    children: (props.columns || []).map((c, ci) => ({
      type: 'div',
      props: { key: 'cell' + ci },
      children: [typeof c.render === 'function' ? c.render(row[c.dataIndex], row) : null],
    })),
  })),
})
const Form = (props) => ({ type: 'form', props: props || {}, children: (props && props.children) || [] })
Form.Item = element('div')
let formVals = {}
Form.useForm = () => [
  {
    setFieldsValue: () => {},
    validateFields: () => Promise.resolve({ ...formVals }),
  },
]
Form.useWatch = () => 'interval'
const antd = {
  message: {
    error: (m) => toasts.push(m),
    success: (m) => toasts.push(m),
  },
  Typography: { Text: element('span'), Title: element('h5'), Paragraph: element('p') },
  Button: element('button'),
  Input: Object.assign(element('input'), { TextArea: element('textarea') }),
  InputNumber: element('input'),
  Switch: element('input'),
  Select: element('select'),
  Radio: { Group: element('div'), Button: element('button') },
  Checkbox: { Group: element('div') },
  Form,
  Table,
  Alert: element('div'),
  Spin: element('div'),
  Empty: element('div'),
  Tag: element('span'),
  Tooltip: element('span'),
  Popconfirm: element('span'),
  Space: element('div'),
}

// ── host stub ──

const calls = []
let rejectWith = null
const jobs = []
const ctx = {
  slots: { register: () => () => {} },
  t: (k) => k, // the harness shows the KEY: any untranslated key is visible as a key
  chrome: { get: () => true },
  config: {},
  assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
  fatiao: { on: () => () => {}, off: () => {} },
  settings: { locale: 'zh' },
  net: { fetch: async () => ({ ok: false }) },
  host: {
    call: async (method, args) => {
      calls.push({ method, args })
      if (rejectWith && opMethods.includes(method)) throw rejectWith
      if (method === 'listJobs') return jobs.map((j) => ({ ...j }))
      if (method === 'setJobEnabled') return { id: args.id, enabled: args.enabled }
      return {}
    },
  },
}
const opMethods = ['upsertJob', 'setJobEnabled', 'removeJob', 'runJobNow']

globalThis.window = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) }
const seat = []
const factory = new Function('React', 'antd', source)(React, antd)
const dispose = factory({
  ...ctx,
  slots: { register: (meta, comp) => { seat.push({ meta, comp }); return () => {} } },
})
assert.equal(typeof dispose, 'function', 'the pack must return a disposer')

const page = seat.find((s) => s.meta.name === 'shell.main.automation')
assert.ok(page, 'no shell.main.automation seat')

async function render(comp) {
  let tree = null
  for (let round = 0; round < 7; round++) {
    hookState.key = 'root'
    hookState.counts = new Map()
    hookState.cursor = 0
    hookState.effects = []
    tree = comp({})
    const pending = hookState.effects.splice(0)
    for (const fn of pending) fn()
    await new Promise((r) => setTimeout(r, 5))
  }
  return tree
}
function walk(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) {
    for (const c of node) walk(c, out)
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
const textOf = (n) => walk(n).filter((x) => x.type === '#text').map((x) => String(x.children[0])).join('')
const findByText = (tree, text) => walk(tree).find((n) => textOf(n) === text && n.props && typeof n.props.onClick === 'function')
const hasText = (tree, text) => walk(tree).some((n) => textOf(n) === text)
const tick = () => new Promise((r) => setTimeout(r, 20))

/** Mounts the page with one job row present and the form open. */
async function openJobForm() {
  toasts.length = 0
  calls.length = 0
  hookState.namespaces = new Map()
  formVals = { name: 'n', goal: 'g', permissionMode: 'skip', scheduleType: 'interval', schedIntervalMin: 2, enabled: true }
  let tree = await render(page.comp)
  findByText(tree, 'plugin.automation.btn.add').props.onClick()
  tree = await render(page.comp)
  const save = findByText(tree, 'plugin.automation.btn.save')
  assert.ok(save, 'the job form must render its save button')
  return { tree, save }
}

const SAVE_KEY = 'plugin.automation.errors.save'

await check('a save rejection surfaces the pack\'s own message (never the generic key)', async () => {
  const precise = '这个智能体的定时任务已达上限（20 个），先删除一个再新建。'
  rejectWith = new Error(precise)
  const { save } = await openJobForm()
  save.props.onClick()
  await tick()
  assert.deepEqual(toasts, [precise], `toasts=${JSON.stringify(toasts)}`)
  assert.equal(toasts.includes(SAVE_KEY), false, 'the generic key must not be used when a reason exists')
  assert.equal(calls.some((c) => c.method === 'upsertJob'), true, 'the save really called the pack service')
})

await check('a save rejection carrying a string (not an Error) is surfaced verbatim', async () => {
  rejectWith = 'prompt 不能为空：写清到点时要做什么。'
  const { save } = await openJobForm()
  save.props.onClick()
  await tick()
  assert.deepEqual(toasts, ['prompt 不能为空：写清到点时要做什么。'], `toasts=${JSON.stringify(toasts)}`)
})

await check('a NON-string rejection falls back to the localized generic key (never blank)', async () => {
  rejectWith = 42
  const { save } = await openJobForm()
  save.props.onClick()
  await tick()
  assert.deepEqual(toasts, [SAVE_KEY], `toasts=${JSON.stringify(toasts)}`)
})

await check('an EMPTY message also falls back to the generic key', async () => {
  rejectWith = new Error('   ')
  const { save } = await openJobForm()
  save.props.onClick()
  await tick()
  assert.deepEqual(toasts, [SAVE_KEY], `toasts=${JSON.stringify(toasts)}`)
})

await check('a failed save keeps the form open and clears the saving flag', async () => {
  rejectWith = new Error('找不到工具：plugin.automation.nope')
  const { save } = await openJobForm()
  save.props.onClick()
  await tick()
  const after = await render(page.comp)
  const again = findByText(after, 'plugin.automation.btn.save')
  assert.ok(again, 'the form must stay open after a rejected save')
  assert.equal(again.props.loading, false, 'the save button must stop spinning')
  assert.equal(hasText(after, 'plugin.automation.btn.add'), false, 'the page must not have returned to the list')
})

await check('the OTHER op call sites surface their own reason too (one shape)', async () => {
  // A row is on screen, so the enable switch / delete confirm / run-now button
  // are all reachable through the real handlers.
  for (const [method, label] of [
    ['setJobEnabled', 'enable switch'],
    ['removeJob', 'delete confirm'],
    ['runJobNow', 'run-now button'],
  ]) {
    toasts.length = 0
    calls.length = 0
    hookState.namespaces = new Map()
    jobs.length = 0
    jobs.push({ id: 'j1', goal: 'g', schedule: { kind: 'interval', intervalMs: 60000 }, enabled: true, runs: [] })
    const reason = `${method} refused: 权限不足`
    rejectWith = new Error(reason)
    let tree = await render(page.comp)
    if (method === 'setJobEnabled') {
      const sw = walk(tree).find((n) => n.type === 'input' && typeof n.props.onChange === 'function')
      assert.ok(sw, `${label}: no switch rendered`)
      sw.props.onChange(false)
    } else if (method === 'removeJob') {
      const confirm = walk(tree).find((n) => typeof n.props.onConfirm === 'function')
      assert.ok(confirm, `${label}: no delete confirm rendered`)
      confirm.props.onConfirm()
    } else {
      const run = walk(tree).find((n) => n.type === 'button' && String(n.props['aria-label'] || '') === 'plugin.automation.btn.runNow')
      assert.ok(run, `${label}: no run-now button rendered`)
      run.props.onClick()
    }
    await tick()
    assert.equal(calls.some((c) => c.method === method), true, `${label}: the op was not called`)
    assert.deepEqual(toasts, [reason], `${label}: toasts=${JSON.stringify(toasts)}`)
    jobs.length = 0
  }
  rejectWith = null
})

await check('a validator that THROWS surfaces its reason (a failed field does not toast)', async () => {
  // ErrorFields are already rendered next to the fields, so the validator catch
  // must stay quiet for them; anything else is a real failure with no inline
  // home and must reach the toast with its own reason.
  const { save } = await openJobForm()
  const realValidate = Form.useForm
  Form.useForm = () => [
    {
      setFieldsValue: () => {},
      validateFields: () => Promise.reject(new Error('表单组件崩了：values 未定义')),
    },
  ]
  try {
    toasts.length = 0
    hookState.namespaces = new Map()
    let tree = await render(page.comp)
    findByText(tree, 'plugin.automation.btn.add').props.onClick()
    tree = await render(page.comp)
    findByText(tree, 'plugin.automation.btn.save').props.onClick()
    await tick()
    assert.deepEqual(toasts, ['表单组件崩了：values 未定义'], `toasts=${JSON.stringify(toasts)}`)

    // …and an antd field error stays inline: no toast for it.
    Form.useForm = () => [
      {
        setFieldsValue: () => {},
        validateFields: () => Promise.reject({ errorFields: [{ name: ['goal'], errors: ['必填'] }] }),
      },
    ]
    toasts.length = 0
    hookState.namespaces = new Map()
    tree = await render(page.comp)
    findByText(tree, 'plugin.automation.btn.add').props.onClick()
    tree = await render(page.comp)
    findByText(tree, 'plugin.automation.btn.save').props.onClick()
    await tick()
    assert.deepEqual(toasts, [], `an inline field error must not toast: ${JSON.stringify(toasts)}`)
  } finally {
    Form.useForm = realValidate
    assert.ok(save)
  }
})

await check('the source has no catch left that discards the rejection', () => {
  // Every `.catch` on an op call must take the error and go through rejectionText.
  const discarding = [...source.matchAll(/\.catch\(\(\) =>[^\n]*errors\.(save|load|run)[^\n]*\)/g)].map((m) => m[0])
  assert.deepEqual(discarding, [], `catch discards the reason: ${discarding.join(' | ')}`)
  const uses = (source.match(/rejectionText\(e,/g) || []).length
  assert.equal(uses, 6, `expected all six user-facing catches to share the one shape, found ${uses}`)
  assert.ok(/const rejectionText = \(e, fallbackKey\) => \{/.test(source), 'the one shared helper is gone')
  // The only argless catches left must be the ones with NOTHING to tell the user
  // (display-order cache write, cache read fallback, optional skill list). Any
  // other argless catch is a swallowed reason and reds this gate.
  const argless = [...source.matchAll(/\.catch\(\(\) =>[^\n]*\)/g)].map((m) => m[0].trim())
  assert.deepEqual(argless, [
    ".catch(() => {})", // persistOrder — writeCache('rows.json'), best-effort
    '.catch(() => setJobs(jobs0))', // cache order unreadable → server order
    '.catch(() => setSkills([]))', // optional skill list
  ], `an argless catch came back: ${argless.join(' | ')}`)
  // …and each of those three sits under a comment saying why it is silent.
  for (const line of argless) {
    const at = source.indexOf(line)
    const before = source.slice(Math.max(0, at - 400), at)
    assert.match(before, /best-effort|cosmetic|optional/i, `no rationale above ${line}`)
  }
  // The validator's own catch used to swallow EVERYTHING (`.catch(() => {})`).
  // A failed field still renders inline (no toast), but anything else takes the
  // same shape instead of disappearing.
  assert.ok(/\.catch\(\(e\) => \{\n\s+if \(e && Array\.isArray\(e\.errorFields\)\) return\n/.test(source),
    'the validator catch must special-case ONLY errorFields')
})

console.log(`\nuiSaveError.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
