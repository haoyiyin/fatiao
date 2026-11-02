// automation/uiScheduleRequired.selfcheck.mjs — QA1101/B4: the Schedule field is
// not pre-satisfied invisibly, and Save cannot create a job with a schedule the
// user never chose.
//
// Run: node --import tsx apps/desktop/resources/plugins/automation/uiScheduleRequired.selfcheck.mjs
//
// WHY: QA1101 measured on device that a create with Name + Goal filled and the
// Schedule select never touched closed the form and created a row
// (rowsBefore 6 → rowsAfter 7, errs: [], and the re-read row carried the seed
// default). The Select carried `rules: [{ required: true }]`, but the form
// seeded `scheduleType` from a hard-coded default, so the "required" field was
// pre-satisfied behind the user's back. The job — the thing that decides when an
// unattended agent run happens — was created from a value nobody picked.
//
// This gate mounts the REAL ui/client.js through the host's own wrapper
// (`new Function('React','antd', src)`, same house style as
// uiSaveError.selfcheck.mjs) and drives the REAL handlers. Form.Item / Select
// are a faithful miniature of antd: Form.Item injects value+onChange into its
// control and validateFields() runs the rendered rules through
// @rc-component/async-validator (the same validator antd/rc-field-form use), so
// what is asserted is the shipped rule set against the value the shipped UI
// seeded — not a re-implementation of the fix.
//
//   (i)   CREATE, schedule untouched  → Save does NOT call upsertJob, the form
//         stays open, and an inline error appears ON the schedule field naming
//         that field;
//   (ii)  CREATE, schedule picked     → Save calls upsertJob with exactly the
//         chosen schedule (a valid create still succeeds);
//   (iii) EDIT, schedule untouched    → Save is NOT blocked and re-saves the job
//         with the schedule it already had (never silently changed);
//   (iv)  EDIT, schedule changed      → Save sends the newly picked schedule;
//   (v)   an unknown scheduleType is never silently turned into a weekly job.
//
// Mutation contract (all three observed, see the lane report §5):
//   * restoring the old invisible seed (`const s = … : {kind:'interval',…}` +
//     `scheduleType: s.kind,`) reds (i) and the source check;
//   * blanking `scheduleType` on BOTH paths reds (iii) — the edit path must
//     seed what the job already has;
//   * restoring the catch-all `else schedule = { kind: 'weekly', … }` reds (v).
//
// Run with `--import tsx` per the repo's selfcheck convention.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import RawAsyncValidator from '@rc-component/async-validator'

const HERE = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(HERE, 'ui', 'client.js'), 'utf8')
const locales = JSON.parse(readFileSync(join(HERE, 'locales.json'), 'utf8'))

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

// ── tiny React stub (same shape as uiSaveError.selfcheck.mjs) ───────────────

const hookState = { cursor: 0, effects: [], key: 'root', counts: new Map(), namespaces: new Map(), effectDeps: new Map() }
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
  useEffect: (fn, deps) => {
    // deps-aware, like React: the form's seed effect must NOT re-run on every
    // render (that would re-seed scheduleType after the user picked one).
    const i = hookState.cursor++
    const key = `${hookState.key}#effect${i}`
    const prev = hookState.effectDeps.get(key)
    const changed = !prev || !Array.isArray(deps) || deps.length !== prev.length || deps.some((d, di) => d !== prev[di])
    hookState.effectDeps.set(key, Array.isArray(deps) ? deps : null)
    if (changed) hookState.effects.push(fn)
  },
  useCallback: (fn) => fn,
  useRef: (v) => {
    const i = hookState.cursor++
    return slotAt(i, () => ({ ref: { current: v } })).ref
  },
  Fragment: 'fragment',
}

// ── the form model: values antd's Form would keep, plus the rendered rules ──

const formStore = {}
const fieldItems = new Map() // field name -> the Form.Item props rendered last pass
const fieldErrors = new Map() // field name -> inline error strings
const nameOf = (props) => (Array.isArray(props.name) ? props.name.join('.') : props.name)
function resetForm(seed) {
  for (const k of Object.keys(formStore)) delete formStore[k]
  Object.assign(formStore, seed || {})
  fieldItems.clear()
  fieldErrors.clear()
}

const templateOf = () => ({ required: 'Please enter ${label}' })
const substitute = (msg, label) => String(msg).replace(/\$\{label\}/g, label)

async function runValidateFields() {
  const errorFields = []
  const Schema = RawAsyncValidator.default || RawAsyncValidator
  for (const [name, itemProps] of fieldItems) {
    const rules = Array.isArray(itemProps.rules) ? itemProps.rules : []
    if (rules.length === 0) continue
    const label = typeof itemProps.label === 'string' ? itemProps.label : name
    const validator = new Schema({ [name]: rules.map((r) => ({ ...r })) })
    validator.messages(templateOf())
    try {
      await validator.validate({ [name]: formStore[name] }, { label })
    } catch (e) {
      const messages = (e && e.errors ? e.errors : []).map((x) => substitute(x.message, label))
      errorFields.push({ name: [name], errors: messages })
    }
  }
  if (errorFields.length) {
    for (const f of errorFields) fieldErrors.set(f.name[0], f.errors)
    throw { errorFields }
  }
  return { ...formStore }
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
Form.Item = (props) => {
  const name = nameOf(props)
  if (name) fieldItems.set(name, props)
  let child = Array.isArray(props.children) ? props.children[0] : props.children
  if (name && child && typeof child === 'object') {
    const checked = props.valuePropName === 'checked'
    child = {
      ...child,
      props: {
        ...child.props,
        ...(checked ? { checked: formStore[name] === true } : { value: formStore[name] }),
        onChange: (v) => {
          const next = v && typeof v === 'object' && 'target' in v ? v.target.value : v
          formStore[name] = next
          fieldErrors.delete(name)
        },
      },
    }
  }
  const errs = fieldErrors.get(name) || []
  return {
    type: 'div',
    props: { 'data-field': name, label: props.label, rules: props.rules },
    children: [child, ...errs.map((m) => ({ type: 'div', props: { className: 'ant-form-item-explain-error' }, children: [m] }))],
  }
}
// antd hands back ONE stable form instance for the component's lifetime; that
// identity is what the form's `useEffect(..., [initial, form])` seed effect
// depends on, so a fresh object per render would re-seed on every render.
Form.useForm = () => {
  const i = hookState.cursor++
  const slot = slotAt(i, () => ({
    form: {
      setFieldsValue: (vals) => {
        Object.assign(formStore, vals || {})
      },
      validateFields: () => runValidateFields(),
    },
  }))
  return [slot.form]
}
Form.useWatch = (name) => formStore[name]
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

// ── host stub (t() resolves the REAL zh copy so the error names the field) ──

const calls = []
let jobs = []
const ctx = {
  slots: { register: () => () => {} },
  t: (k) => (locales.zh && typeof locales.zh[k] === 'string' ? locales.zh[k] : k),
  chrome: { get: () => true },
  config: {},
  assets: { readCache: async () => ({ ok: false }), writeCache: () => {}, read: async () => ({}) },
  fatiao: { on: () => () => {}, off: () => {} },
  settings: { locale: 'zh' },
  net: { fetch: async () => ({ ok: false }) },
  host: {
    call: async (method, args) => {
      calls.push({ method, args })
      if (method === 'listJobs') return jobs.map((j) => ({ ...j }))
      if (method === 'upsertJob') return { ...(args || {}), id: (args && args.id) || 'pj_new' }
      return {}
    },
  },
}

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
const tick = () => new Promise((r) => setTimeout(r, 20))

/** The control antd would have injected value/onChange into, for one field. */
function control(tree, name) {
  const item = walk(tree).find((n) => n.props && n.props['data-field'] === name)
  assert.ok(item, `no Form.Item rendered for "${name}"`)
  const c = item.children.find((x) => x && x.props && typeof x.props.onChange === 'function')
  assert.ok(c, `Form.Item "${name}" rendered no control with onChange`)
  return c
}
/** Type into a field the way a user would (through antd's injected onChange). */
function typeInto(tree, name, value) {
  control(tree, name).props.onChange(value)
}
/** Inline error text rendered under one field, after the last failed validate. */
function errorsOn(tree, name) {
  const item = walk(tree).find((n) => n.props && n.props['data-field'] === name)
  if (!item) return []
  return walk(item).filter((x) => x.props && x.props.className === 'ant-form-item-explain-error').map(textOf)
}

const T = {
  add: 'plugin.automation.btn.add',
  save: 'plugin.automation.btn.save',
  schedule: 'plugin.automation.row.schedule',
}
const label = (key) => (locales.zh[key] != null ? locales.zh[key] : key)

/** Mount the page with a fresh form open (create). */
async function openCreate() {
  toasts.length = 0
  calls.length = 0
  jobs = []
  formStoreClear()
  hookState.namespaces = new Map()
  let tree = await render(page.comp)
  findByText(tree, label(T.add)).props.onClick()
  tree = await render(page.comp)
  return tree
}
function formStoreClear() {
  resetForm({})
}
/** Mount the page with an existing job and open that row's edit form. */
async function openEdit(job) {
  toasts.length = 0
  calls.length = 0
  jobs = [{ ...job }]
  formStoreClear()
  hookState.namespaces = new Map()
  let tree = await render(page.comp)
  const link = findByText(tree, job.name)
  assert.ok(link, 'the row name link must open the edit form')
  link.props.onClick()
  tree = await render(page.comp)
  return tree
}
async function clickSave(tree) {
  const save = findByText(tree, label(T.save))
  assert.ok(save, 'the job form must render its save button')
  save.props.onClick()
  await tick()
  return render(page.comp)
}
const upserts = () => calls.filter((c) => c.method === 'upsertJob')

// ── (i) the spec's headline: untouched schedule must block Save ────────────

await check('CREATE: an untouched Schedule blocks Save with an inline error on that field', async () => {
  let tree = await openCreate()
  // The user fills Name + Goal only — the Schedule select is never touched.
  typeInto(tree, 'name', 'Nightly digest')
  typeInto(tree, 'goal', 'summarise the day')
  const openedWith = formStore.scheduleType
  const schedItem = walk(tree).find((n) => n.props && n.props['data-field'] === 'scheduleType')
  assert.ok(schedItem, 'the schedule Form.Item must render')
  assert.equal(schedItem.props.rules?.[0]?.required, true, 'the schedule field must still carry the required rule')

  tree = await clickSave(tree)

  // The spec's measured symptom was rowsBefore 6 → rowsAfter 7 with errs: [].
  assert.deepEqual(upserts(), [], 'Save must NOT create a job when no schedule was chosen')
  assert.equal(openedWith, '', `create must open with an EMPTY scheduleType, got ${JSON.stringify(openedWith)}`)
  const errs = errorsOn(tree, 'scheduleType')
  assert.equal(errs.length, 1, `expected one inline error on the schedule field, got ${JSON.stringify(errs)}`)
  assert.match(errs[0], new RegExp(label(T.schedule)), `the inline error must name the Schedule field: ${errs[0]}`)
  assert.ok(findByText(tree, label(T.save)), 'the form must stay open (Save button still rendered)')
  assert.deepEqual(toasts, [], `a failed field must not toast: ${JSON.stringify(toasts)}`)
})

// ── (ii) a valid create still succeeds, with exactly the chosen schedule ───

await check('CREATE: picking a schedule saves exactly that schedule', async () => {
  let tree = await openCreate()
  typeInto(tree, 'name', 'Nightly digest')
  typeInto(tree, 'goal', 'summarise the day')
  typeInto(tree, 'scheduleType', 'daily')
  tree = await render(page.comp)
  typeInto(tree, 'schedDailyAt', '07:30')
  tree = await clickSave(tree)

  const saved = upserts()
  assert.equal(saved.length, 1, `a complete form must save exactly once, got ${saved.length}`)
  const payload = saved[0].args
  assert.deepEqual(payload.schedule, { kind: 'daily', dailyAt: '07:30' }, JSON.stringify(payload.schedule))
  assert.equal(payload.goal, 'summarise the day')
  assert.equal(payload.enabled, true)
  assert.deepEqual(toasts, [], `a successful save must not toast an error: ${JSON.stringify(toasts)}`)
  assert.equal(findByText(tree, label(T.add)) !== undefined, true, 'a saved form returns to the task list')
})

// ── (iii) edit: an existing schedule is neither blocked nor changed ───────

await check('EDIT: an untouched existing schedule validates and re-saves unchanged', async () => {
  const existing = {
    id: 'j-daily',
    kind: 'agent',
    name: 'Morning brief',
    goal: 'summarise overnight news',
    schedule: { kind: 'daily', dailyAt: '06:15' },
    enabled: true,
    runs: [],
  }
  let tree = await openEdit(existing)
  assert.equal(formStore.scheduleType, 'daily', `the edit form must seed the EXISTING scheduleType, got ${JSON.stringify(formStore.scheduleType)}`)
  assert.equal(formStore.schedDailyAt, '06:15', 'the edit form must seed the existing time')
  assert.equal(control(tree, 'scheduleType').props.value, 'daily', 'the select must show the stored schedule before any touch')

  tree = await clickSave(tree)

  const saved = upserts()
  assert.equal(saved.length, 1, `an untouched edit must still save, got ${saved.length} upserts`)
  assert.deepEqual(saved[0].args.schedule, { kind: 'daily', dailyAt: '06:15' }, `edit must not silently change the schedule: ${JSON.stringify(saved[0].args.schedule)}`)
  assert.equal(saved[0].args.id, 'j-daily')
  assert.deepEqual(errorsOn(tree, 'scheduleType'), [], 'an existing schedule must not be reported as missing')
})

await check('EDIT: an interval job keeps its interval on an untouched save', async () => {
  const existing = {
    id: 'j-int',
    kind: 'agent',
    name: 'Hourly ping',
    goal: 'check the queue',
    schedule: { kind: 'interval', intervalMs: 90 * 60000 },
    enabled: true,
    runs: [],
  }
  await openEdit(existing)
  await clickSave(await render(page.comp))
  const saved = upserts()
  assert.equal(saved.length, 1, 'an untouched interval edit must save')
  assert.deepEqual(saved[0].args.schedule, { kind: 'interval', intervalMs: 90 * 60000 }, JSON.stringify(saved[0].args.schedule))
})

// ── (iv) edit: an explicit switch does move the schedule ──────────────────

await check('EDIT: changing the schedule type sends the new schedule', async () => {
  const existing = {
    id: 'j-daily2',
    kind: 'agent',
    name: 'Evening wrap',
    goal: 'wrap up the day',
    schedule: { kind: 'daily', dailyAt: '21:00' },
    enabled: true,
    runs: [],
  }
  let tree = await openEdit(existing)
  typeInto(tree, 'scheduleType', 'interval')
  tree = await render(page.comp)
  typeInto(tree, 'schedIntervalMin', 45)
  tree = await clickSave(tree)
  const saved = upserts()
  assert.equal(saved.length, 1, 'a changed schedule must save')
  assert.deepEqual(saved[0].args.schedule, { kind: 'interval', intervalMs: 45 * 60000 }, JSON.stringify(saved[0].args.schedule))
})

// ── (v) no silent fall-through to a weekly schedule ───────────────────────

await check('an unknown scheduleType never silently becomes a weekly job', async () => {
  const existing = {
    id: 'j-weird',
    kind: 'agent',
    name: 'Legacy row',
    goal: 'kept for compatibility',
    schedule: { kind: 'bogus' },
    enabled: true,
    runs: [],
  }
  const tree = await openEdit(existing)
  const after = await clickSave(tree)
  assert.deepEqual(upserts(), [], 'an unrecognised scheduleType must not be saved as some other schedule')
  assert.deepEqual(toasts, [label('plugin.automation.errors.save')], `the refusal must reach the user, localized: ${JSON.stringify(toasts)}`)
  assert.ok(findByText(after, label(T.save)), 'the form must stay open')
})

// ── the seed default is gone from the source, not merely bypassed ─────────

await check('the source has no invisible schedule seed and no catch-all else', () => {
  assert.equal(
    /scheduleType:\s*s(?!\s*\?)/.test(source),
    false,
    'scheduleType is still seeded unconditionally from a default schedule',
  )
  assert.match(source, /scheduleType:\s*s\s*\?\s*s\.kind\s*:\s*''/, 'the create path must seed an explicit empty scheduleType')
  const handleOk = source.slice(source.indexOf('const handleOk'), source.indexOf('const item = (props, child)'))
  assert.match(handleOk, /else if \(vals\.scheduleType === 'weekly'\)/, 'handleOk must branch on the picked type')
  assert.equal(/else schedule =\s*\{ kind: 'weekly'/.test(handleOk), false, 'handleOk must not fall through to weekly')
})

console.log(`\nuiScheduleRequired.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
