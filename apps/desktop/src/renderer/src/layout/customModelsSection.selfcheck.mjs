#!/usr/bin/env node
/**
 * customModelsSection selfcheck — the host's card-grid model page (spec §3).
 *
 * Run: node --import tsx apps/desktop/src/renderer/src/layout/customModelsSection.selfcheck.mjs
 * (plain `node` needs the tsx loader for the .tsx import; the runner retries with
 * plain node on failure, so the header names the working command.)
 *
 * Why it exists: the Settings→模型 page used to be rendered by the `models` pack,
 * and the pack's `modelsUi.selfcheck.mjs` pinned its behaviour. That pack is
 * deleted in this wave (recovered with `git show HEAD:...`, never imported), so
 * its coverage moves here — same stub method (React replaced by a createElement +
 * slot-array fake, antd by tag-only components, every `window.api` call
 * recorded), no DOM, no Electron.
 *
 * What it pins (spec §5.3 items 1–9, then three additions of this lane):
 *   1  empty list ⇒ ONLY the dashed add card, no antd Button anywhere
 *   2  two rows ⇒ two cards + the dashed card, stripped name / modelId / baseUrl
 *      / `128k ctx · 8192 max` / key state
 *   3  the dashed card becomes the form IN PLACE (dashed card gone, 6 fields;
 *      the default labels carry the numbers the HOST returned)
 *   4  baseUrl blur probes; detected limits fill ONLY empty fields, a manual
 *      value is never overwritten
 *   5  a failed probe is surfaced with its reason and does not block saving
 *   6  saving with unset limits probes first, then upserts CONCRETE numbers
 *      (probe silent ⇒ the host defaults, never `undefined`)
 *   7  editing prefills the stripped name
 *   8  delete calls modelAuthRemoveCustomModel with the row id
 *   9  a `custom_models_changed` push reloads; any other event does not
 *  10  the copy follows the UI locale (zh dict really renders)
 *  11  source face: no antd Modal, no antd Button, grid uses auto-fill, the add
 *      card's border is dashed
 *  12  a blank name is a FIELD error: the Name input is highlighted, the form
 *      says `settings.model.nameRequired`, no toast carries `name: Required`
 *      (QA-1027 L4). The host's `E_NAME_REQUIRED` code takes the same path.
 *  13  the FatiaoAI account entry is WITHHELD from this page (§1b rendered face,
 *      §11 source face): no import, no `<FatiaoAccountButton />` mount, no
 *      `data-ft-account-*` node — while `FatiaoAccountButton.tsx` stays on disk
 *      (hidden ≠ deleted) and its own behaviour is still pinned in §12/§12b.
 *      Restoring the import or the JSX mount turns 13 red.
 *
 * Reverse controls (run by the lane, recorded in the report): turning the dashed
 * card into an antd `Button` reds 1 and 11 by name; dropping the `== null` guard
 * in the probe fill reds 4; returning the name unstripped reds 2 and 7; putting
 * `import { FatiaoAccountButton } ...` or `<FatiaoAccountButton />` back in the
 * page reds 13 (§1b + §11, by name).
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))

// ── fake React: createElement + a slot array that survives an explicit re-render ──
const REACT_SRC = `
const state = { slots: [], effects: [], cleanups: [], effectsRan: false, recording: false }
let cursor = 0
function flatten(list) {
  const out = []
  const push = (v) => {
    if (v === null || v === undefined || v === false || v === true) return
    if (Array.isArray(v)) { for (const x of v) push(x); return }
    out.push(v)
  }
  for (const v of list) push(v)
  return out
}
function node(type, props, children) {
  const tag = type && typeof type === 'object' && type.__tag ? type.__tag : type
  return { type: tag, props: props || {}, children: flatten(children) }
}
export const Fragment = Symbol.for('react.fragment')
export function createElement(type, props, ...children) { return node(type, props, children) }
export function jsx(type, props) { return node(type, props, props && props.children != null ? [props.children] : []) }
export const jsxs = jsx
export const jsxDEV = jsx
export function useState(init) {
  const i = cursor++
  if (!(i in state.slots)) state.slots[i] = typeof init === 'function' ? init() : init
  const set = (v) => { state.slots[i] = typeof v === 'function' ? v(state.slots[i]) : v }
  return [state.slots[i], set]
}
export function useRef(init) {
  const i = cursor++
  if (!(i in state.slots)) state.slots[i] = { current: init }
  return state.slots[i]
}
export function useEffect(fn, deps) {
  // every effect in the page carries a dep array, so — like React — it runs once
  // per mount; re-renders must not re-run the load/subscribe effects.
  if (state.effectsRan) return
  state.effects.push(fn)
}
export function useCallback(fn) { return fn }
export function useMemo(fn) { return fn() }
export const __rt = {
  begin() { cursor = 0 },
  async flush() {
    const fns = state.effects.splice(0, state.effects.length)
    for (const fn of fns) {
      const cleanup = fn()
      if (typeof cleanup === 'function') state.cleanups.push(cleanup)
    }
    state.effectsRan = true
    await new Promise((r) => setTimeout(r, 5))
  },
  reset() {
    for (const c of state.cleanups.splice(0, state.cleanups.length)) c()
    state.slots.length = 0
    state.effects.length = 0
    state.effectsRan = false
    cursor = 0
  },
}
// tsx transpiles this file's sibling .tsx with the CLASSIC runtime (the closest
// tsconfig.json sets no \`jsx\`), so the JSX factory is the free identifier \`React\`.
// In ESM an unbound name falls back to the global scope — seed it here.
globalThis.React = { createElement, Fragment, useState, useEffect, useRef, useCallback, useMemo }
globalThis.__ftReactRuntime = __rt
`

const ANTD_SRC = `
const tag = (name) => ({ __tag: name })
const messages = []
const Input = tag('input')
Input.Password = tag('input-password')
export const App = { useApp: () => ({ message: { success: (m) => messages.push(['success', m]), error: (m) => messages.push(['error', m]) } }) }
export { Input }
export const InputNumber = tag('input-number')
export const Segmented = tag('segmented')
export const Popconfirm = tag('popconfirm')
export const Button = tag('button')
export const Switch = tag('switch')
globalThis.__ftAntdMessages = messages
`

const ICONS_SRC = `
const tag = (name) => ({ __tag: name })
export const EditOutlined = tag('icon-edit')
export const DeleteOutlined = tag('icon-delete')
export const PlusOutlined = tag('icon-plus')
`

const SETTINGS_SRC = `
let locale = 'en'
export const useSettings = () => ({ settings: { locale } })
globalThis.__ftSetLocale = (next) => { locale = next }
`

// The stubs live in a temp dir rather than in `data:` URLs: this file runs under
// `--import tsx`, whose loader treats a non-file URL as a path and dies ENOENT.
const STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-customModelsSection-'))
process.on('exit', () => rmSync(STUB_DIR, { recursive: true, force: true }))
const stubFile = (name, code) => {
  const path = join(STUB_DIR, name)
  writeFileSync(path, code)
  return pathToFileURL(path).href
}
const URL_REACT = stubFile('react.mjs', REACT_SRC)
const URL_ANTD = stubFile('antd.mjs', ANTD_SRC)
const URL_ICONS = stubFile('icons.mjs', ICONS_SRC)
const URL_SETTINGS = stubFile('settings.mjs', SETTINGS_SRC)

const STUBS = {
  react: URL_REACT,
  'react/jsx-runtime': URL_REACT,
  'react/jsx-dev-runtime': URL_REACT,
  antd: URL_ANTD,
  '@ant-design/icons': URL_ICONS,
  '../state/SettingsContext': URL_SETTINGS,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = STUBS[specifier]
    if (stub) return { url: stub, shortCircuit: true }
    const parent = context.parentURL || ''
    const fromSource = /\.(ts|tsx)$/.test(parent) && !/node_modules/.test(parent)
    if (fromSource && (specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|tsx|mjs|cjs|js|json)$/.test(specifier)) {
      for (const ext of ['.ts', '.tsx']) {
        try {
          return nextResolve(specifier + ext, context)
        } catch {
          /* try the next extension */
        }
      }
    }
    return nextResolve(specifier, context)
  },
})

// ── window.api stub: records every call, answers per scenario ──
const calls = []
let rows = []
let limitsDefault = { ok: true, value: { contextWindow: 65536, maxTokens: 16384 } }
let detectDefault = { ok: true, value: { contextWindow: 128000, maxTokens: 8192 } }
let detectQueue = []
let upsertResult = { ok: true, value: { model: { id: 'custom_new' } } }
let removeResult = { ok: true, value: { id: 'custom_a' } }
let accountStatusResult = { ok: true, value: { state: 'signed-out', signedIn: false } }
const accountListeners = []
const events = []
globalThis.window = {
  api: {
    modelAuthListCustomModels: async () => {
      calls.push({ method: 'list' })
      return { ok: true, value: { models: rows } }
    },
    modelAuthDefaultLimits: async () => {
      calls.push({ method: 'defaultLimits' })
      return limitsDefault
    },
    modelAuthDetectModelLimits: async (args) => {
      calls.push({ method: 'detect', args })
      return detectQueue.length ? detectQueue.shift() : detectDefault
    },
    modelAuthUpsertCustomModel: async (input) => {
      calls.push({ method: 'upsert', args: input })
      return upsertResult
    },
    modelAuthRemoveCustomModel: async (id) => {
      calls.push({ method: 'remove', args: id })
      return removeResult
    },
    modelAuthSetCustomModelEnabled: async (id, enabled) => {
      calls.push({ method: 'setEnabled', args: { id, enabled } })
      return { ok: true, value: { id, enabled } }
    },
    onModelAuthEvent: (cb) => {
      events.push(cb)
      return () => {
        const i = events.indexOf(cb)
        if (i >= 0) events.splice(i, 1)
      }
    },
    // FatiaoAI account (website OAuth): the header control's whole surface.
    fatiaoaiAccount: {
      accountStatus: async () => {
        calls.push({ method: 'accountStatus' })
        return accountStatusResult
      },
      accountSignIn: async (...args) => {
        calls.push({ method: 'accountSignIn', args })
        return { ok: true, value: { started: true } }
      },
      accountLogout: async (...args) => {
        calls.push({ method: 'accountLogout', args })
        return { ok: true, value: { state: 'signed-out', signedIn: false } }
      },
      accountRefresh: async () => ({ ok: true, value: { state: 'signed-out', signedIn: false } }),
      onAccountChanged: (cb) => {
        accountListeners.push(cb)
        return () => {
          const i = accountListeners.indexOf(cb)
          if (i >= 0) accountListeners.splice(i, 1)
        }
      },
    },
  },
}

const { t } = await import('../i18n/i18n.ts')
const { CustomModelsSection } = await import('./CustomModelsSection.tsx')
const { FatiaoAccountButton } = await import('./FatiaoAccountButton.tsx')

// The stub modules hand their control surfaces back through globals: importing a
// `data:` URL a second time from here goes through the tsx loader, which treats
// it as a path and blows up with ENOENT.
const Runtime = globalThis.__ftReactRuntime
const antdMessages = globalThis.__ftAntdMessages
const setLocale = globalThis.__ftSetLocale

const T = (key, vars) => t('en', key, vars)

let passed = 0
let failed = 0
function check(name, ok, detail) {
  if (ok) {
    passed++
    console.log(`  ok   ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

// ── tree helpers ────────────────────────────────────────────────────────────
function walk(node, out = []) {
  if (node === null || node === undefined || node === true || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}
const render = () => {
  Runtime.begin()
  return walk(CustomModelsSection({}))
}
// mount = fresh hooks + render + run the mount effects + render again
async function mount() {
  Runtime.reset()
  render()
  await Runtime.flush()
  return render()
}
const elements = (tree) => tree.filter((n) => n && typeof n === 'object')
const texts = (tree) => tree.filter((n) => typeof n === 'string')
const byAria = (tree, label) => elements(tree).find((n) => n.props && n.props['aria-label'] === label)
const allAria = (tree, label) => elements(tree).filter((n) => n.props && n.props['aria-label'] === label)
const byType = (tree, type) => elements(tree).filter((n) => n.type === type)
const fieldValue = (tree, label) => {
  const el = byAria(tree, label)
  return el ? el.props.value : undefined
}
function typeInto(tree, label, value) {
  const el = byAria(tree, label)
  if (!el) throw new Error(`field not found: ${label}`)
  el.props.onChange({ target: { value } })
  return render()
}
const flushAsync = async () => {
  await new Promise((r) => setTimeout(r, 5))
  return render()
}
const callsOf = (method) => calls.filter((c) => c.method === method)

const ROW = (id, label, extra = {}) => ({
  id,
  name: `Custom Models / ${label}`,
  baseUrl: `https://${label.toLowerCase()}.test/v1`,
  modelId: `model-${label.toLowerCase()}`,
  hasKey: false,
  contextWindow: 131072, // 128 * 1024 ⇒ `128k` in the card summary
  maxTokens: 8192,
  ...extra,
})

// ── 1. empty list ⇒ only the dashed add card, no antd Button ────────────────
console.log('\n[1] empty list')
rows = []
calls.length = 0
let tree = await mount()
check('one add button and no model rows', elements(tree).filter((n) => n.props['data-ft-model-add'] !== undefined).length === 1 &&
  elements(tree).filter((n) => n.props['data-ft-model-card']).length === 0)
check('the add control is the header button', byType(tree, 'button').filter((n) => n.props['data-ft-model-add'] !== undefined).length === 1,
  JSON.stringify(byType(tree, 'button').map((n) => Object.keys(n.props))))
check('the add button carries the addModel copy as its accessible name', byAria(tree, T('settings.model.addModel')) !== undefined)
check('the page header shows the title and the subtitle', texts(tree).includes(T('settings.model.title')) && texts(tree).includes(T('settings.model.subtitle')))
check('the subtitle carries no docs link (user decision 2026-10-27)',
  byType(tree, 'a').length === 0, JSON.stringify(byType(tree, 'a').map((n) => n.props.href)))
check('empty state says there are no models', texts(tree).includes(T('settings.model.empty')))
check('list was requested from the host', callsOf('list').length === 1)
// ── 1b. the FatiaoAI account entry is WITHHELD from this page ────────────────
// The account feature (main-side account/PKCE/gateway, preload's
// `window.api.fatiaoaiAccount`, and `FatiaoAccountButton.tsx` itself) is merged
// in main, but the sign-in control must not reach the Models page before the
// release gate opens. This block is that gate: restoring the import, restoring
// the `<FatiaoAccountButton />` mount, or mounting ANY `data-ft-account-*`
// control turns it red (reverse controls are run by the lane and recorded in the
// report). `FatiaoAccountButton.tsx` must stay on disk — hidden, never deleted.
console.log('\n[1b] the FatiaoAI account entry is hidden')
check('the page tree renders no FatiaoAccountButton',
  !elements(tree).some((n) => n.type === FatiaoAccountButton),
  JSON.stringify(elements(tree).filter((n) => n.type === FatiaoAccountButton).length))
check('no FatiaoAI account control is mounted on the page',
  !elements(tree).some((n) => Object.keys(n.props || {}).some((k) => /^data-ft-account-/.test(k))),
  JSON.stringify(elements(tree).map((n) => Object.keys(n.props || {})).filter((ks) => ks.some((k) => k.startsWith('data-ft-account')))))
check('the header still carries exactly one control: the add button',
  elements(tree).filter((n) => n.props && n.props['data-ft-model-add'] !== undefined).length === 1 &&
    byType(tree, 'button').length === 1,
  JSON.stringify(byType(tree, 'button').map((n) => Object.keys(n.props))))
check('the hidden account control still exists on disk (hidden ≠ deleted)',
  existsSync(`${HERE}FatiaoAccountButton.tsx`))
check('no password field was reintroduced', byType(tree, 'input-password').length === 0)

// ── 2. two rows ⇒ two cards + dashed card, full card正文 ────────────────────
console.log('\n[2] two configured models')
rows = [ROW('custom_a', 'Alpha', { hasKey: true }), ROW('custom_b', 'Beta', { contextWindow: 65536, maxTokens: 4096 })]
calls.length = 0
tree = await mount()
const cards = elements(tree).filter((n) => n.props['data-ft-model-card'] !== undefined)
check('two model rows + the header add button', cards.length === 2 &&
  elements(tree).filter((n) => n.props['data-ft-model-add'] !== undefined).length === 1, `cards=${cards.length}`)
const cardTexts = cards.map((c) => texts(walk(c)))
check('card shows the STRIPPED name', cardTexts[0].includes('Alpha') && !texts(walk(cards[0])).join(' ').includes('Custom Models /'), JSON.stringify(cardTexts[0]))
check('card shows modelId + baseUrl', cardTexts[0].includes('model-alpha') && cardTexts[0].includes('https://alpha.test/v1'), JSON.stringify(cardTexts[0]))
check('card shows `128k ctx · 8192 max`', cardTexts[0].includes(T('settings.model.limitsSummary', { ctx: '128k', max: '8192' })), JSON.stringify(cardTexts[0]))
check('second card shows 64k ctx · 4096 max', cardTexts[1].includes(T('settings.model.limitsSummary', { ctx: '64k', max: '4096' })), JSON.stringify(cardTexts[1]))
check('key state is rendered per row', cardTexts[0].includes(T('settings.model.hasKey')) && cardTexts[1].includes(T('settings.model.noKey')))
check('no raw i18n key leaked into the page', !texts(tree).some((s) => s.startsWith('settings.')), JSON.stringify(texts(tree).filter((s) => s.startsWith('settings.'))))
check('edit + delete controls exist per row', allAria(tree, T('settings.model.edit')).length === 2 && allAria(tree, T('settings.model.remove')).length === 2)
check('every row carries an enabled switch', byType(tree, 'switch').length === 2 &&
  byType(tree, 'switch').every((n) => n.props.checked === true),
  JSON.stringify(byType(tree, 'switch').map((n) => n.props.checked)))
check('the switch opts into the filled-green styling', byType(tree, 'switch').every((n) => n.props.className === 'ft-model-switch'),
  JSON.stringify(byType(tree, 'switch').map((n) => n.props.className)))

// ── 3. dashed card → form card in place ─────────────────────────────────────
console.log('\n[3] dashed card opens the form in place')
elements(tree).find((n) => n.props['data-ft-model-add'] !== undefined).props.onClick()
tree = render()
check('the header add button stays while the form is open', elements(tree).filter((n) => n.props['data-ft-model-add'] !== undefined).length === 1)
check('the form card is open', elements(tree).filter((n) => n.props['data-ft-model-form'] !== undefined).length === 1)
const formLabels = [
  T('settings.model.name'),
  T('settings.model.baseUrl'),
  T('settings.model.modelId'),
  T('settings.model.apiKey'),
  T('settings.model.contextWindow'),
  T('settings.model.maxTokens'),
]
check('all six field labels are present', formLabels.every((label) => texts(tree).includes(label)), JSON.stringify(texts(tree)))
check('four text inputs + two segmented controls in default mode', byType(tree, 'input').length === 3 &&
  byType(tree, 'input-password').length === 1 &&
  byType(tree, 'segmented').length === 2 &&
  byType(tree, 'input-number').length === 0,
  JSON.stringify({ input: byType(tree, 'input').length, pw: byType(tree, 'input-password').length, num: byType(tree, 'input-number').length }))
const segLabels = (t2) =>
  byType(t2, 'segmented').flatMap((n) => (n.props.options || []).map((o) => String(
    o.label && typeof o.label === 'object' ? o.label.props && o.label.props.children : o.label,
  )))
check(
  'default-mode labels carry the host defaults (65536 / 16384)',
  segLabels(tree).includes(T('settings.model.limitsDefault', { value: '65536' })) &&
    segLabels(tree).includes(T('settings.model.limitsDefault', { value: '16384' })),
  JSON.stringify(segLabels(tree)),
)
// the numbers must come from the host IPC, not from a second literal in the page
limitsDefault = { ok: true, value: { contextWindow: 200000, maxTokens: 32768 } }
tree = await mount()
elements(tree).find((n) => n.props['data-ft-model-add'] !== undefined).props.onClick()
tree = render()
check(
  'the default labels follow modelAuth:defaultLimits',
  segLabels(tree).includes(T('settings.model.limitsDefault', { value: '200000' })) &&
    segLabels(tree).includes(T('settings.model.limitsDefault', { value: '32768' })),
  JSON.stringify(segLabels(tree)),
)
limitsDefault = { ok: true, value: { contextWindow: 65536, maxTokens: 16384 } }
byType(tree, 'segmented').forEach((n) => n.props.onChange('custom'))
tree = render()
check('choosing custom reveals both number inputs (6 inputs total)', byType(tree, 'input-number').length === 2 &&
  byType(tree, 'input').length + byType(tree, 'input-password').length + byType(tree, 'input-number').length === 6)
check('no antd Modal anywhere', byType(tree, 'modal').length === 0)

// ── 4. blur probe fills only EMPTY fields ───────────────────────────────────
console.log('\n[4] blur probe')
calls.length = 0
detectQueue = []
detectDefault = { ok: true, value: { contextWindow: 128000, maxTokens: 8192 } }
rows = []
tree = await mount()
elements(tree).find((n) => n.props['data-ft-model-add'] !== undefined).props.onClick()
tree = typeInto(render(), T('settings.model.baseUrl'), 'https://probe.test/v1')
tree = typeInto(tree, T('settings.model.modelId'), 'probe-model')
byAria(tree, T('settings.model.baseUrl')).props.onBlur()
tree = await flushAsync()
const probe = callsOf('detect').pop()
check('baseUrl blur probes through the host IPC', !!probe && probe.args.baseUrl === 'https://probe.test/v1' && probe.args.modelId === 'probe-model', JSON.stringify(probe))
check('the probe asks for the 6000ms budget', probe && probe.args.timeoutMs === 6000, JSON.stringify(probe && probe.args))
check('detected limits land in the empty fields', byType(tree, 'input-number').map((n) => n.props.value).join(',') === '128000,8192',
  JSON.stringify(byType(tree, 'input-number').map((n) => n.props.value)))
check(
  'the detection result is surfaced',
  texts(tree).includes(T('settings.model.detected', { value: '125k ctx · 8192 max' })),
  JSON.stringify(texts(tree).filter((x) => x.includes('Detected'))),
)
// a manual value must survive the next probe
byType(tree, 'input-number')[0].props.onChange(999000)
tree = render()
byAria(tree, T('settings.model.baseUrl')).props.onBlur()
tree = await flushAsync()
check('a manual limit is never overwritten by a probe', byType(tree, 'input-number')[0].props.value === 999000,
  JSON.stringify(byType(tree, 'input-number').map((n) => n.props.value)))

// ── 5. failed probe is spoken, and does not block the save ──────────────────
console.log('\n[5] failed probe')
calls.length = 0
detectDefault = { ok: false, message: 'model list request failed (HTTP 401)' }
rows = []
tree = await mount()
elements(tree).find((n) => n.props['data-ft-model-add'] !== undefined).props.onClick()
tree = typeInto(render(), T('settings.model.name'), 'Broken')
tree = typeInto(tree, T('settings.model.baseUrl'), 'https://dead.test/v1')
tree = typeInto(tree, T('settings.model.modelId'), 'dead-model')
byAria(tree, T('settings.model.baseUrl')).props.onBlur()
tree = await flushAsync()
check(
  'a failed probe says the row is still saved, raw reason only as a tooltip',
  texts(tree).includes(
    T('settings.model.probeFailedSaved', { ctx: '65536', max: '16384' }),
  ) &&
    !texts(tree).some((s) => s.includes('model list request failed')) &&
    elements(tree).some(
      (n) =>
        n.props['data-ft-detect'] === 'error' &&
        n.props.title === 'model list request failed (HTTP 401)',
    ),
  JSON.stringify(texts(tree).filter((s) => s.includes('Probe') || s.includes('探测'))),
)
byAria(tree, T('common.save')).props.onClick()
tree = await flushAsync()
check('saving still goes through after a failed probe', callsOf('upsert').length === 1, JSON.stringify(calls.map((c) => c.method)))

// ── 5b. the row being edited leaves the list (user-reported bug) ───────────
console.log('\n[5b] the edited row is not shown under its own form')
calls.length = 0
rows = [ROW('custom_a', 'Alpha', { hasKey: true }), ROW('custom_b', 'Beta')]
tree = await mount()
check('both rows are listed before editing', elements(tree).filter((n) => n.props['data-ft-model-card'] !== undefined).length === 2)
byAria(tree, T('settings.model.edit')).props.onClick()
tree = await flushAsync()
const visibleRows = elements(tree).filter((n) => n.props['data-ft-model-card'] !== undefined)
check('editing hides only the row under the form', visibleRows.length === 1 &&
  visibleRows[0].props['data-ft-model-card'] === 'custom_b',
  JSON.stringify(visibleRows.map((n) => n.props['data-ft-model-card'])))
check('the form is open for the edited row', elements(tree).some((n) => n.props['data-ft-model-form'] === 'open'))
check('the form carries the edited row values', byType(tree, 'input').some((n) => n.props.value === 'Alpha'))

// ── 6. save with unset limits ⇒ probe first, store CONCRETE numbers ─────────
console.log('\n[6] save resolves unset limits')
calls.length = 0
detectDefault = { ok: true, value: { contextWindow: 200000, maxTokens: 16384 } }
rows = []
tree = await mount()
elements(tree).find((n) => n.props['data-ft-model-add'] !== undefined).props.onClick()
tree = typeInto(render(), T('settings.model.name'), 'Fresh')
tree = typeInto(tree, T('settings.model.baseUrl'), 'https://fresh.test/v1')
tree = typeInto(tree, T('settings.model.modelId'), 'fresh-model')
byAria(tree, T('common.save')).props.onClick()
tree = await flushAsync()
const methods = calls.map((c) => c.method)
check('probe happens before the upsert', methods.indexOf('detect') >= 0 && methods.indexOf('detect') < methods.indexOf('upsert'), JSON.stringify(methods))
const upsert = callsOf('upsert').pop()
check(
  'the upsert carries concrete numbers from the probe',
  !!upsert && upsert.args.contextWindow === 200000 && upsert.args.maxTokens === 16384,
  JSON.stringify(upsert && upsert.args),
)
check('the stored name has no prefix (host prefixes it)', upsert && upsert.args.name === 'Fresh', JSON.stringify(upsert && upsert.args.name))
check('a save success message is shown', antdMessages.some(([kind, m]) => kind === 'success' && m === T('settings.model.saveOk')), JSON.stringify(antdMessages))

// a probe that answers nothing falls back to the host defaults, never undefined
calls.length = 0
detectDefault = { ok: false, message: 'nope' }
rows = []
tree = await mount()
elements(tree).find((n) => n.props['data-ft-model-add'] !== undefined).props.onClick()
tree = typeInto(render(), T('settings.model.name'), 'Fallback')
tree = typeInto(tree, T('settings.model.baseUrl'), 'https://fb.test/v1')
tree = typeInto(tree, T('settings.model.modelId'), 'fb-model')
byAria(tree, T('common.save')).props.onClick()
tree = await flushAsync()
const upsert2 = callsOf('upsert').pop()
check(
  'with no detected limits the row still gets the host defaults',
  !!upsert2 && upsert2.args.contextWindow === 65536 && upsert2.args.maxTokens === 16384,
  JSON.stringify(upsert2 && upsert2.args),
)

// ── 7. edit prefills the stripped name ──────────────────────────────────────
console.log('\n[7] edit prefill')
rows = [ROW('custom_a', 'Alpha', { hasKey: true })]
tree = await mount()
allAria(tree, T('settings.model.edit'))[0].props.onClick()
tree = render()
check('edit opens the form', elements(tree).filter((n) => n.props['data-ft-model-form'] !== undefined).length === 1)
check('name is prefilled WITHOUT the storage prefix', fieldValue(tree, T('settings.model.name')) === 'Alpha',
  JSON.stringify(fieldValue(tree, T('settings.model.name'))))
check('baseUrl/modelId are prefilled', fieldValue(tree, T('settings.model.baseUrl')) === 'https://alpha.test/v1' &&
  fieldValue(tree, T('settings.model.modelId')) === 'model-alpha')
check('existing limits show as explicit custom values', byType(tree, 'input-number').map((n) => n.props.value).join(',') === '131072,8192',
  JSON.stringify(byType(tree, 'input-number').map((n) => n.props.value)))

// ── 8. delete calls the host ────────────────────────────────────────────────
console.log('\n[8] delete')
calls.length = 0
rows = [ROW('custom_a', 'Alpha')]
tree = await mount()
elements(tree).find((n) => n.type === 'popconfirm').props.onConfirm()
tree = await flushAsync()
check('delete calls modelAuthRemoveCustomModel with the row id', callsOf('remove').length === 1 && callsOf('remove')[0].args === 'custom_a',
  JSON.stringify(callsOf('remove')))
check('delete success message is shown', antdMessages.some(([kind, m]) => kind === 'success' && m === T('settings.model.removeOk')))

// ── 8b. the enabled switch writes through to the host ───────────────────────
console.log('\n[8b] enable switch')
calls.length = 0
rows = [ROW('custom_a', 'Alpha', { hasKey: true }), ROW('custom_off', 'Beta', { enabled: false })]
tree = await mount()
const switches = byType(tree, 'switch')
check('one switch per row', switches.length === 2, `switches=${switches.length}`)
check('the switch mirrors each row\'s flag', switches[0].props.checked === true && switches[1].props.checked === false,
  JSON.stringify(switches.map((n) => n.props.checked)))
check('a disabled row is dimmed but still listed', elements(tree).filter((n) => n.props['data-ft-model-enabled'] === '0').length === 1)
check('a disabled row keeps its text (nothing is deleted)', texts(tree).includes('Beta') && texts(tree).includes('model-beta'))
switches[0].props.onChange(false)
await flushAsync()
const flip = callsOf('setEnabled').pop()
check('turning a model off calls modelAuthSetCustomModelEnabled', !!flip && flip.args.id === 'custom_a' && flip.args.enabled === false,
  JSON.stringify(flip))
check('the page reloads the list after the flip', callsOf('list').length >= 1, JSON.stringify(calls.map((c) => c.method)))

// ── 9. host push channel reloads the list ───────────────────────────────────
console.log('\n[9] custom_models_changed push')
calls.length = 0
rows = [ROW('custom_a', 'Alpha')]
tree = await mount()
const before = callsOf('list').length
check('the page subscribes to onModelAuthEvent', events.length === 1, `events=${events.length}`)
events[0]({ type: 'custom_models_changed' })
await flushAsync()
check('a custom_models_changed push reloads the list', callsOf('list').length === before + 1, `${before} → ${callsOf('list').length}`)
calls.length = 0
events[0]({ type: 'prompt' })
await flushAsync()
check('an unrelated event does not reload', callsOf('list').length === 0)

// ── 10. copy follows the UI locale ──────────────────────────────────────────
console.log('\n[10] locale')
setLocale('zh')
rows = []
tree = await mount()
check('zh locale renders the zh copy', texts(tree).includes('添加模型') && texts(tree).includes('还没有自定义模型。'), JSON.stringify(texts(tree)))
setLocale('en')
tree = await mount()
check('back to en', texts(tree).includes(T('settings.model.addModel')))

// ── 12. blank name ⇒ field error, never the raw host message (QA-1027 L4) ───
console.log('\n[12] blank model name')
calls.length = 0
antdMessages.length = 0
upsertResult = { ok: true, value: { model: { id: 'custom_new' } } }
rows = []
tree = await mount()
elements(tree).find((n) => n.props['data-ft-model-add'] !== undefined).props.onClick()
tree = typeInto(render(), T('settings.model.baseUrl'), 'https://blank.test/v1')
byAria(tree, T('common.save')).props.onClick()
tree = await flushAsync()
const nameField = (t2) => byAria(t2, T('settings.model.name')) || { props: {} }
check('blank name never reaches the host', callsOf('upsert').length === 0, JSON.stringify(calls.map((c) => c.method)))
check(
  'the Name input is highlighted',
  nameField(tree).props.status === 'error' && nameField(tree).props['aria-invalid'] === true,
  JSON.stringify(nameField(tree).props.status),
)
check('the form explains the missing name itself', texts(tree).includes(T('settings.model.nameRequired')), JSON.stringify(texts(tree)))
check(
  'no toast carried `name: Required`',
  !antdMessages.some(([kind, m]) => kind === 'error' && /name:\s*required/i.test(m)),
  JSON.stringify(antdMessages),
)
tree = typeInto(tree, T('settings.model.name'), 'Named')
check('typing clears the field error', !texts(tree).includes(T('settings.model.nameRequired')) &&
  nameField(tree).props.status === undefined)

// the host can still reject what the page let through ⇒ same inline path, code-driven
calls.length = 0
antdMessages.length = 0
upsertResult = { ok: false, message: 'name: Required', code: 'E_NAME_REQUIRED' }
byAria(tree, T('common.save')).props.onClick()
tree = await flushAsync()
check('a rejected save did call the host', callsOf('upsert').length === 1, JSON.stringify(calls.map((c) => c.method)))
check(
  'the host code E_NAME_REQUIRED lands in the form, not a toast',
  texts(tree).includes(T('settings.model.nameRequired')) &&
    nameField(tree).props.status === 'error' &&
    !antdMessages.some(([kind, m]) => kind === 'error'),
  JSON.stringify({ msgs: antdMessages, texts: texts(tree).filter((s) => /required/i.test(s)) }),
)
check(
  'the raw `name: Required` string is nowhere on the page',
  !texts(tree).some((s) => /name:\s*required/i.test(s)),
  JSON.stringify(texts(tree).filter((s) => /required/i.test(s))),
)
upsertResult = { ok: true, value: { model: { id: 'custom_new' } } }

// ── 11. source face ──────────────────────────────────────────────────────────
console.log('\n[11] source face')
const src = readFileSync(`${HERE}CustomModelsSection.tsx`, 'utf8')
const antdImport = (src.match(/import\s*\{([^}]+)\}\s*from\s*'antd'/) || [, ''])[1]
check('antd import list has no Modal', !/\bModal\b/.test(antdImport), antdImport)
check('no <Modal> JSX in the page', !/<Modal[\s/>]/.test(src))
check('the only Button is the header add control', (src.match(/<Button[\s>]/g) || []).length === 1)
check('no docs link anywhere in the page source', !/viewDocs|DOCS_URL|data-ft-model-docs/.test(src))
check('the list is a single column, not a card grid', !/gridTemplateColumns/.test(src) && /flexDirection:\s*'column'/.test(src))
check('every row ends with the enabled switch', /<Switch[\s\S]{0,400}handleToggle/.test(src))
check('the row summary is the limitsSummary key', src.includes("t(locale, 'settings.model.limitsSummary'"))
check('no second defaults source: the host owns them', src.includes('modelAuthDefaultLimits'))
// The hidden-entry gate, source face: the import and the JSX mount are what a
// re-release would add back, so both are pinned here as well as in §1b. The page's
// own restore note names the component in a comment, and prose is not a mount —
// the checks run against the source with comments stripped.
const srcCode = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
check('the page source does not import FatiaoAccountButton',
  !/^\s*import[^\n]*FatiaoAccountButton/m.test(srcCode),
  (srcCode.match(/^\s*import[^\n]*FatiaoAccountButton.*$/m) || [''])[0])
check('the page source mounts no <FatiaoAccountButton>',
  !/<FatiaoAccountButton[\s/>]/.test(srcCode),
  (srcCode.match(/<FatiaoAccountButton[^\n]*/) || [''])[0])
// ── 12. the account button component itself ─────────────────────────────────
// The page no longer mounts this control (§1b), but the component and the preload
// API stay in the tree, so its behaviour is still pinned HERE — the page's
// function components are NOT invoked by the fake renderer (only the page root
// is), and the control is mounted directly by calling it: same runtime, same
// stubs, so its hooks and `window.api` calls are the real ones. Keeping these
// assertions means the withheld entry cannot rot before the release gate opens.
console.log('\n[12] FatiaoAI account button')
const SIGN_IN_LABEL = T('settings.account.signInFatiao')
check('the sign-in label is the product copy', SIGN_IN_LABEL === 'Sign in to FatiaoAI', SIGN_IN_LABEL)
const renderAccount = () => {
  Runtime.begin()
  return walk(FatiaoAccountButton({}))
}
async function mountAccount() {
  Runtime.reset()
  renderAccount()
  await Runtime.flush()
  return renderAccount()
}
// NOT `flushAsync`: that re-renders the PAGE, whose hook slots now belong to the
// button (the fake runtime keys state by cursor, not by component).
const settleAccount = async () => {
  await new Promise((r) => setTimeout(r, 5))
  return renderAccount()
}
calls.length = 0
accountStatusResult = { ok: true, value: { state: 'signed-out', signedIn: false } }
let acc = await mountAccount()
check('signed out shows the exact sign-in copy', texts(acc).includes(SIGN_IN_LABEL), JSON.stringify(texts(acc)))
const signInBtn = byAria(acc, SIGN_IN_LABEL)
check('the sign-in control is reachable by its accessible name', signInBtn !== undefined, JSON.stringify(elements(acc).map((n) => n.props['aria-label'])))
check('it carries a stable hook attribute', signInBtn?.props['data-ft-account-signin'] === '1')
check('it also carries a title tooltip', signInBtn?.props.title === SIGN_IN_LABEL)
check('the status is read exactly once on mount', callsOf('accountStatus').length === 1, JSON.stringify(callsOf('accountStatus')))
check('the push channel is subscribed on mount', accountListeners.length === 1)
check('no signed-in chrome while signed out', !texts(acc).includes(T('settings.account.signOut')))
signInBtn?.props.onClick?.()
const pending = await settleAccount()
check(
  'clicking sign-in calls the host with NO arguments',
  callsOf('accountSignIn').length === 1 && callsOf('accountSignIn')[0].args.length === 0,
  JSON.stringify(callsOf('accountSignIn')),
)
check('while waiting it says it is waiting for the browser', texts(pending).includes(T('settings.account.signingIn')), JSON.stringify(texts(pending)))
// A pushed signed-in status replaces the button with the compact status row.
accountStatusResult = { ok: true, value: { state: 'signed-in', signedIn: true, user: { email: 'a@b.c' } } }
acc = await mountAccount()
check('signed in shows the status instead of the sign-in button', byAria(acc, SIGN_IN_LABEL) === undefined && texts(acc).includes(T('settings.account.signedInAs')), JSON.stringify(texts(acc)))
check('signed in shows who is signed in', texts(acc).join(' ').includes('a@b.c'), JSON.stringify(texts(acc)))
const signOutBtn = elements(acc).find((n) => n.props['data-ft-account-signout'] === '1')
check('signed in offers a sign-out control', signOutBtn !== undefined && texts(acc).includes(T('settings.account.signOut')))
calls.length = 0
signOutBtn?.props.onClick?.()
await settleAccount()
check('sign-out calls the host', callsOf('accountLogout').length === 1, JSON.stringify(callsOf('accountLogout')))

// ── 12b. the compact plan / tenant / quota summary ─────────────────────────
// The old Settings card showed plan, tenant and quota as three labelled rows. That
// card is gone, and the account control that replaced it is itself withheld from
// the Models page for now (§1b); the VALUES are still required of the component,
// so they are pinned as one muted line plus a tooltip.
accountStatusResult = {
  ok: true,
  value: {
    state: 'signed-in',
    signedIn: true,
    user: { email: 'a@b.c' },
    tenant: { name: 'Acme', role: 'owner' },
    plan: { slug: 'pro', name: 'Pro' },
    quota: { period: 'month', periodEnd: '2026-12-01T00:00:00.000Z', creditsRemaining: 990, creditsPerPeriod: 1000 },
  },
}
acc = await mountAccount()
const summaryEl = elements(acc).find((n) => n.props['data-ft-account-summary'] === '1')
// `walk` emits nodes in source order, so the first string AFTER the summary element
// is its own text child (its sibling spans carry their own strings later).
const summaryText = acc.slice(acc.indexOf(summaryEl) + 1).find((n) => typeof n === 'string') ?? ''
check('signed in renders a plan/quota summary line', summaryEl !== undefined, JSON.stringify(texts(acc)))
check('the summary names the plan', summaryText.includes('Pro'), summaryText)
check('the summary names the tenant', summaryText.includes('Acme'), summaryText)
check(
  'the summary shows remaining / total credits',
  summaryText.includes(T('settings.account.quotaValue', { remaining: '990', total: '1000' })),
  summaryText,
)
check('the summary line stays ONE line (no card, no rows)', summaryText.split('\n').length === 1, summaryText)
const detail = String(summaryEl?.props.title ?? '')
check('the tooltip names the tenant', detail.includes('Acme'), detail)
check('the tooltip names the tenant role', detail.includes('owner'), detail)
check('the tooltip labels the plan', detail.includes(T('settings.account.plan')), detail)
check('the tooltip carries the period end', /2026/.test(detail) || detail.includes(T('settings.account.periodEnd')), detail)
check('no token-ish text in the summary', !/token|bearer|refresh/i.test(summaryText + detail), summaryText + detail)

// Quota unknown must degrade, never print 'undefined / undefined'.
accountStatusResult = { ok: true, value: { state: 'signed-in', signedIn: true, user: { email: 'a@b.c' }, plan: { slug: 'pro' } } }
acc = await mountAccount()
check(
  'a status without quota shows the unknown-quota copy, not undefined',
  texts(acc).some((s) => s.includes(T('settings.account.quotaUnknown'))) && !texts(acc).some((s) => /undefined|NaN/.test(s)),
  JSON.stringify(texts(acc)),
)

// Offline warning still shows a compact marker beside the summary.
accountStatusResult = {
  ok: true,
  value: { state: 'signed-in', signedIn: true, user: { email: 'a@b.c' }, plan: { slug: 'pro' }, quota: { creditsRemaining: 1, creditsPerPeriod: 10 }, warning: 'offline' },
}
acc = await mountAccount()
check(
  'the offline warning is visible beside the summary',
  elements(acc).some((n) => n.props?.['aria-label'] === T('settings.account.offline')) && String(elements(acc).find((n) => n.props['data-ft-account-summary'] === '1')?.props.title ?? '').includes(T('settings.account.offline')),
  JSON.stringify(texts(acc)),
)

// A revoked session must offer the way back in, not just an error.
accountStatusResult = { ok: true, value: { state: 'revoked', signedIn: false, user: { email: 'a@b.c' } } }
acc = await mountAccount()
check(
  'a revoked session shows the revoked copy AND the sign-in control',
  elements(acc).some((n) => n.props['data-ft-account-revoked'] === '1') && byAria(acc, SIGN_IN_LABEL) !== undefined,
  JSON.stringify(texts(acc)),
)

console.log(`\ncustomModelsSection selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
