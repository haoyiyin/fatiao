#!/usr/bin/env node
/**
 * plugins/quietHoursControl.selfcheck.mjs — the proactive pack's quiet-hours
 * setting is a real control, not a bare text box (QA-1028 #3b).
 *
 * Run from the repo root:
 *   node --import tsx apps/desktop/src/renderer/src/plugins/quietHoursControl.selfcheck.mjs
 *
 * WHY THIS FILE EXISTS
 *
 * `options.json` used to hand `quietHours` to the generic page as a plain string
 * input: the user had to type `HH:MM-HH:MM` by hand, and one typo silently meant
 * "no quiet hours at all" (the pack treats garbage as "no window"). The user asked
 * for two time pickers + a preset. The host page therefore gained ONE new `ui`
 * value, `quiet-hours`, and this gate pins the two things that can go wrong:
 *
 *   (1) the WRITTEN string must stay byte-identical to the pack's format
 *       `HH:MM-HH:MM` (separator `-`, zero-padded, 24h) — a wrong separator would
 *       save fine and then be read as garbage by `backend.js#parseQuietHours`;
 *   (2) a value we cannot parse must NEVER be replaced — it degrades to a plain
 *       text field that keeps the user's exact text (hand-typed or from an older
 *       build).
 *
 * It drives the SHIPPED page (real react-dom + real antd in linkedom), reads what
 * the page would SAVE (`plugins:setConfig` payload), and asserts the pure
 * parse/format pair the page exports. Framework-free, plain `node --import tsx`.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const ROOT = process.cwd()
const RENDERER = join(ROOT, 'apps/desktop/src/renderer/src')
const NM = join(ROOT, 'node_modules')

if (!process.execArgv.some((a) => a.includes('tsx'))) {
  console.error('run with: node --import tsx apps/desktop/src/renderer/src/plugins/quietHoursControl.selfcheck.mjs')
  process.exit(1)
}

const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-quietHours-'))
const SETTINGS_STUB = pathToFileURL(join(stubDir, 'settingsStub.mjs')).href
writeFileSync(
  join(stubDir, 'settingsStub.mjs'),
  'export function useSettings(){ return { settings: { locale: "zh" }, theme: "light", ' +
    'sandboxAvailable: true, setTheme(){}, setLocale(){}, setAgentSandbox(){}, ' +
    'setLastChatModel(){}, setLastPermissionMode(){} } }\n' +
    'export function SettingsProvider(props){ return props.children }\n',
)

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '../state/SettingsContext' || specifier === './state/SettingsContext') {
      return { url: SETTINGS_STUB, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

// ── DOM (linkedom), same shape the page's other gate uses ───────────────────
const { parseHTML } = await import(pathToFileURL(join(NM, 'linkedom/cjs/index.js')).href)
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
globalThis.window = window
globalThis.document = document
try {
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true })
} catch {
  // Node 22 exposes navigator as a getter-only global
}
window.location = { protocol: 'file:', href: 'file:///selfcheck', hostname: 'selfcheck' }
globalThis.location = window.location
globalThis.getComputedStyle = window.getComputedStyle?.bind(window) ?? (() => ({ getPropertyValue: () => '' }))
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(0), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
window.requestAnimationFrame = globalThis.requestAnimationFrame
for (const key of [
  'ShadowRoot', 'DocumentFragment', 'Document', 'HTMLElement', 'Element', 'Node',
  'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLSpanElement', 'HTMLDivElement',
  'HTMLButtonElement', 'HTMLSelectElement', 'SVGElement', 'MutationObserver',
  'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'Event', 'FocusEvent', 'CSSStyleSheet',
  'NodeList', 'HTMLCollection', 'HTMLTemplateElement', 'DOMParser', 'XMLSerializer',
  'Image', 'HTMLIFrameElement',
]) {
  if (window[key] !== undefined) globalThis[key] = window[key]
}
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} }
window.localStorage = globalThis.localStorage

// ── fake IPC: the quietHours option, and a recorded setConfig ───────────────
const saved = []
let storedQuietHours = '22:00-08:00'
let pluginsGetRequested = 0
let pluginsGetResolved = 0
const detail = () => ({
  pluginId: 'proactive',
  slug: 'proactive',
  name: '主动消息 Proactive',
  nameEn: 'Proactive',
  description: 'x',
  descriptionEn: 'x',
  options: [
    { key: 'quietHours', label: '勿扰时段', labelEn: 'Quiet hours', type: 'string', default: '', ui: 'quiet-hours' },
  ],
  config: storedQuietHours === '' ? {} : { quietHours: storedQuietHours },
})
window.api = {
  pluginsGet: async () => {
    pluginsGetRequested++
    const value = detail()
    pluginsGetResolved++
    return { ok: true, value }
  },
  pluginsList: async () => ({ ok: true, value: [] }),
  pluginsGetChrome: async () => ({ ok: true, value: { defaults: {}, pins: {} } }),
  pluginsListLocales: async () => ({ ok: true, value: [] }),
  pluginsSetConfig: async ({ config } = {}) => {
    saved.push(config ?? {})
    storedQuietHours = String((config ?? {}).quietHours ?? '')
    return { ok: true, value: detail() }
  },
}

// ── the real page ──────────────────────────────────────────────────────────
const React = await import('react')
globalThis.React = React // the renderer tree is compiled with the classic transform
const { createRoot } = await import('react-dom/client')
// The page reads `App.useApp()` for toasts; without the provider antd returns a
// stub with no methods and clicking Save throws instead of saving.
const { App: AntApp } = await import('antd')
const pageModule = await import(pathToFileURL(join(RENDERER, 'plugins/PluginConfigPage.tsx')).href)
const PluginConfigPage = pageModule.default
const { parseQuietWindow, formatQuietWindow, QUIET_HOURS_PRESET } = pageModule

const container = document.getElementById('root')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const SETTLE_TIMEOUT_MS = 2000
const SETTLE_STEP_MS = 20
async function waitFor(predicate, timeout = SETTLE_TIMEOUT_MS) {
  const deadline = Date.now() + timeout
  for (;;) {
    let settled = false
    try {
      settled = !!predicate()
    } catch {
      settled = false
    }
    if (settled) {
      await sleep(0)
      return true
    }
    if (Date.now() >= deadline) return false
    await sleep(SETTLE_STEP_MS)
  }
}
let passed = 0
let failed = 0
function check(name, ok, extra) {
  if (ok) {
    passed++
    console.log(`PASS  ${name}${extra ? ` — ${extra}` : ''}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`)
  }
}

async function mount(value) {
  storedQuietHours = value
  container.innerHTML = ''
  const root = createRoot(container)
  const requestsBefore = pluginsGetRequested
  root.render(
    React.createElement(
      AntApp,
      null,
      React.createElement(PluginConfigPage, { pluginId: 'proactive', onBack: () => {} }),
    ),
  )
  await waitFor(
    () =>
      pluginsGetResolved > requestsBefore &&
      (!!container.querySelector('input') || !!saveButton()),
  )
  return {
    times: () => [...container.querySelectorAll('input[type="time"]')],
    textInputs: () => [...container.querySelectorAll('input')].filter((i) => i.getAttribute('type') !== 'time'),
    text: () => container.textContent || '',
    stop: () => {
      root.unmount()
      container.innerHTML = ''
    },
  }
}

// linkedom has no MouseEvent constructor; a bubbling `click` Event is what
// react-dom's delegated listener sees on a real click too.
const click = (el) => el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
const textOf = (el) => (el.textContent || '').trim()
const buttonByText = (label) => [...container.querySelectorAll('button')].find((b) => textOf(b) === label)
// antd inserts a space between two CJK characters ("保 存"), hence `\s*`.
const saveButton = () => [...container.querySelectorAll('button')].find((b) => /保\s*存|Save/.test(textOf(b)))

// ── (1) the pure contract: what we write is EXACTLY the pack's format ───────
{
  const parsed = parseQuietWindow('22:00-08:00')
  check(
    '(1) a stored window parses into its two halves',
    !!parsed && parsed.start === '22:00' && parsed.end === '08:00',
    JSON.stringify(parsed),
  )
  check(
    '(1b) writing it back is byte-identical (separator `-`, zero-padded)',
    formatQuietWindow('22:00', '08:00') === '22:00-08:00',
    JSON.stringify(formatQuietWindow('22:00', '08:00')),
  )
  const padded = parseQuietWindow('9:05-17:00')
  check(
    '(1c) an unpadded hand-typed window is normalized to HH:MM',
    !!padded && padded.start === '09:05' && padded.end === '17:00',
    JSON.stringify(padded),
  )
  const garbage = ['', '   ', 'night', '22:00', '08:00-08:00', '25:00-08:00', '22:00-08:60', null, undefined]
  check(
    '(1d) empty / garbage / zero-length windows parse to null (never a half window)',
    garbage.every((v) => parseQuietWindow(v) === null),
    garbage.map((v) => JSON.stringify(v)).join(','),
  )
  check('(1e) the shipped preset is itself a valid window', !!parseQuietWindow(QUIET_HOURS_PRESET), QUIET_HOURS_PRESET)
}

// ── (2) a stored window renders as two time fields, and nothing else ───────
// QA-1028 §3b (user round 2): the preset chip was removed — the switch plus two
// pickers IS the control, and a third button that overwrites the user's own hours
// was noise. So the gate now pins the ABSENCE of it.
{
  const page = await mount('22:00-08:00')
  const times = page.times()
  const values = times.map((i) => i.value)
  const preset = buttonByText(QUIET_HOURS_PRESET)
  const buttons = [...container.querySelectorAll('button')].map(textOf).filter(Boolean)
  const shown = page.text()
  page.stop()
  check('(2) a stored window paints exactly two time fields', times.length === 2, `fields=${times.length}`)
  check('(2b) ... carrying the stored ends', values[0] === '22:00' && values[1] === '08:00', values.join('…'))
  check(
    '(2c) no preset chip — the user\'s own window is not overwritten by a one-click button',
    !preset,
    `buttons=${JSON.stringify(buttons)} text=${shown.slice(0, 40)}`,
  )
}

// ── (3) an unparseable value degrades, it is never replaced ────────────────
{
  const page = await mount('night-shift')
  const times = page.times()
  const texts = page.textInputs().map((i) => i.value)
  page.stop()
  check('(3) an unparseable stored value paints NO time fields', times.length === 0, `fields=${times.length}`)
  check(
    '(3b) ... it degrades to a plain text field holding the exact typed value',
    texts.includes('night-shift'),
    JSON.stringify(texts),
  )
}

// ── (4) the control WRITES the pack format (switch → save IPC payload) ────
{
  const page = await mount('')
  const before = page.times().length
  const sw = container.querySelector('button.ant-switch, [role="switch"]')
  if (sw) click(sw)
  await waitFor(() => {
    const vals = page.times().map((i) => i.value)
    return vals.length === 2 && vals[0] === '22:00' && vals[1] === '08:00'
  })
  const afterSwitch = page.times().map((i) => i.value)
  const save = saveButton()
  const savedBefore = saved.length
  if (save) click(save)
  await waitFor(() => saved.length > savedBefore)
  const payload = saved.length > 0 ? saved[saved.length - 1] : null
  page.stop()
  check('(4) an empty stored value still paints both fields (off state, default window)', before === 2, `fields=${before}`)
  check(
    '(4b) turning the switch on fills the form with the default window',
    afterSwitch[0] === '22:00' && afterSwitch[1] === '08:00',
    afterSwitch.join('…'),
  )
  check(
    '(4c) saving sends exactly `22:00-08:00` for quietHours (the pack format, built by formatQuietWindow)',
    !!payload && payload.quietHours === '22:00-08:00',
    JSON.stringify(payload),
  )
}

rmSync(stubDir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
