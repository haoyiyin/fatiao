#!/usr/bin/env node
/**
 * plugins/pluginConfigStability.selfcheck.mjs — a plugin config page with no
 * options must SETTLE, not flicker (#186-3).
 *
 * Run from the repo root (needs the tsx loader for the TSX page):
 *   node --import tsx apps/desktop/src/renderer/src/plugins/pluginConfigStability.selfcheck.mjs
 *
 * WHY THIS FILE EXISTS — measured, not read.
 *
 * Reported symptom: a plugin whose config page has nothing to configure shows the
 * one-line hint (`plugins.configEmpty`) and then keeps re-rendering every frame;
 * the line visibly flickers forever.
 *
 * The diagnosis the issue guessed ("unstable empty-state component (remount on
 * every render)") is wrong in the obvious place: `useSlotEntries`' array is built
 * in the render body, while `useSyncExternalStore`'s getSnapshot is
 * `core.getVersion(name)` — a NUMBER, so React's "getSnapshot should be cached"
 * trap cannot fire here (the vendored core says so itself at
 * `slots/vendor/index.ts:936`: "Builds a fresh array per call — a render body
 * read, not a uSES getSnapshot source").
 *
 * The real mechanism, measured with the REAL page mounted in linkedom + real
 * react-dom (probe: parent re-render at ~60fps with an inline `onBack` arrow,
 * 8ms IPC latency):
 *
 *   parent churn, inline `onBack`  → plugins:get 84/s, empty-state flips 166/s
 *   parent churn, stable `onBack`  → plugins:get  1/s, empty-state flips   1
 *   no churn,     inline `onBack`  → plugins:get  1/s, empty-state flips   1
 *
 * i.e. `PluginConfigPage`'s `load` is a `useCallback` whose dependency chain
 * reached the parent's `onBack` (`load` → `leaveIfGone` → `onBack`).
 * `PluginsPanel` passes a fresh `() => setSelectedId(null)` arrow and `AppShell`
 * re-renders on every session-store change, so every commit produced a NEW `load`
 * ⇒ the `useEffect(() => void load(), [load])` re-ran ⇒ `plugins:get` +
 * `plugins:getChrome` IPC per frame. `load()` starts with `setLoading(true)`, and
 * the empty-state branch is gated on `!loading`, so each reload unmounts the hint
 * line and the next commit remounts it — that is the flicker. A pack WITH options
 * renders the same subtree while loading, which is why only the no-config page
 * looked broken.
 *
 * What this file pins (drives the SHIPPED page; nothing is re-implemented):
 *   (1) 60fps parent churn with an inline `onBack` reloads the detail at most a
 *       couple of times in a second (buggy: ~80) — the IPC storm is gone;
 *   (2) under that same churn the hint line stays ON SCREEN and does not flip
 *       after the initial load (buggy: dozens of flips per second);
 *   (3) the churn itself is harmless: a stable `onBack` produces the same counts
 *       (proves the fix is about identity, not about suppressing renders);
 *   (4) the real reload path still works: changing `pluginId` DOES re-fetch, so
 *       the fix cannot be "never reload again".
 *
 * Framework-free: plain `node --import tsx` + `linkedom` (a shipped apps/desktop
 * dependency) + real `react-dom` + real `antd`. `useSettings` is stubbed (the
 * page only reads `locale` from it) — everything under test is the real page.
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
  console.error('run with: node --import tsx apps/desktop/src/renderer/src/plugins/pluginConfigStability.selfcheck.mjs')
  process.exit(1)
}

// The page reads only `locale` from the settings context; importing the real
// provider would drag the whole storage/IPC graph into a node process. A real
// file (not a `data:` URL) because the tsx loader still tries to read stubs from
// disk while our resolve hook short-circuits them.
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-pluginConfigStability-'))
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

// ── DOM (linkedom) ─────────────────────────────────────────────────────────
const { parseHTML } = await import(pathToFileURL(join(NM, 'linkedom/cjs/index.js')).href)
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
globalThis.window = window
globalThis.document = document
try {
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'node' }, configurable: true })
} catch {
  // Node 22 exposes navigator as a getter-only global; the page never reads it.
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
window.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})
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

// ── fake IPC ───────────────────────────────────────────────────────────────
const calls = { get: 0, chrome: 0, list: 0 }
const LATENCY_MS = 8 // a real ipcRenderer round trip is not a microtask
const lag = () => new Promise((r) => setTimeout(r, LATENCY_MS))
const detailFor = (pluginId) => ({
  pluginId,
  slug: pluginId,
  name: pluginId,
  nameEn: pluginId,
  description: 'no options at all',
  descriptionEn: 'no options at all',
  options: [],
  config: {},
})
window.api = {
  pluginsGet: async ({ pluginId } = {}) => {
    calls.get++
    calls.lastPluginId = pluginId ?? null
    await lag()
    return { ok: true, value: detailFor(pluginId ?? 'p-x') }
  },
  pluginsList: async () => {
    calls.list++
    await lag()
    return { ok: true, value: [] }
  },
  pluginsGetChrome: async () => {
    calls.chrome++
    await lag()
    return { ok: true, value: { defaults: {}, pins: {} } }
  },
  pluginsListLocales: async () => ({ ok: true, value: [] }),
}

// ── render the REAL page ───────────────────────────────────────────────────
const React = await import('react')
globalThis.React = React // the renderer tree is compiled with the classic transform
const { createRoot } = await import('react-dom/client')
const { default: PluginConfigPage } = await import(
  pathToFileURL(join(RENDERER, 'plugins/PluginConfigPage.tsx')).href
)

const EMPTY_COPY = /这个插件没有需要填写的配置|This plugin has no settings to fill in/
const container = document.getElementById('root')

/** Mounts the page under a parent that re-renders like AppShell does. */
function mount({ churn, pluginId = 'p-x', inlineOnBack = true }) {
  let flips = 0
  let lastEmpty = EMPTY_COPY.test(container.textContent || '')
  const observer = new MutationObserver(() => {
    const now = EMPTY_COPY.test(container.textContent || '')
    if (now !== lastEmpty) {
      flips++
      lastEmpty = now
    }
  })
  observer.observe(container, { subtree: true, childList: true, characterData: true, attributes: true })

  const stableBack = () => {}
  // The harness owns `pluginId` as parent state, the way AppShell owns the
  // selection — a switch must be a PROP change on the mounted page, not a remount
  // (a remount would refetch no matter what the page does).
  const control = { setPluginId: () => {} }
  function Harness() {
    const [activeId, setActiveId] = React.useState(pluginId)
    control.setPluginId = setActiveId
    const [tick, setTick] = React.useState(0)
    React.useEffect(() => {
      if (!churn) return undefined
      const timer = setInterval(() => setTick((t) => t + 1), 16) // ~60fps
      return () => clearInterval(timer)
    }, [])
    return React.createElement(PluginConfigPage, {
      pluginId: activeId,
      onBack: inlineOnBack ? () => void tick : stableBack,
    })
  }

  const root = createRoot(container)
  root.render(React.createElement(Harness))
  return {
    flips: () => flips,
    emptyVisible: () => EMPTY_COPY.test(container.textContent || ''),
    setPluginId: (next) => control.setPluginId(next),
    stop: () => {
      observer.disconnect()
      root.unmount()
      container.innerHTML = ''
    },
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const check = (name, ok, extra) => {
  if (ok) {
    passed++
    console.log(`PASS  ${name}${extra ? ` — ${extra}` : ''}`)
  } else {
    failed++
    console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`)
  }
}
let passed = 0
let failed = 0

// (1) + (2): the reported device shape — 60fps parent churn, inline `onBack`.
{
  calls.get = 0
  calls.chrome = 0
  const page = mount({ churn: true, inlineOnBack: true })
  await sleep(500) // first load + settle
  const settled = { get: calls.get, chrome: calls.chrome, flips: page.flips() }
  await sleep(1000) // one second of steady-state churn
  const churn = { get: calls.get, chrome: calls.chrome, flips: page.flips() }
  const visible = page.emptyVisible()
  page.stop()

  check(
    '(1) 60fps parent churn reloads the detail at most twice in a second',
    churn.get <= settled.get + 2,
    `plugins:get settled=${settled.get} after 1s=${churn.get}`,
  )
  check(
    '(1b) ... and does not re-read the chrome pins either',
    churn.chrome <= settled.chrome + 2,
    `plugins:getChrome settled=${settled.chrome} after 1s=${churn.chrome}`,
  )
  check(
    '(2) the no-config hint does not flip after the first load',
    churn.flips <= settled.flips,
    `flips settled=${settled.flips} after 1s=${churn.flips}`,
  )
  check('(2b) the hint line is on screen when the churn stops', visible, `visible=${visible}`)
}

// (3) control: the churn alone is harmless once `onBack` is stable.
{
  calls.get = 0
  const page = mount({ churn: true, inlineOnBack: false })
  await sleep(500)
  const settled = { get: calls.get, flips: page.flips() }
  await sleep(1000)
  const churn = { get: calls.get, flips: page.flips() }
  page.stop()
  check(
    '(3) stable onBack + the same churn ⇒ no extra reloads (control)',
    churn.get === settled.get,
    `plugins:get settled=${settled.get} after 1s=${churn.get}`,
  )
  check(
    '(3b) stable onBack + the same churn ⇒ no extra flips (control)',
    churn.flips === settled.flips,
    `flips settled=${settled.flips} after 1s=${churn.flips}`,
  )
}

// (4) the fix must not become "never reload": a new pluginId still refetches.
{
  calls.get = 0
  const page = mount({ churn: false, pluginId: 'p-x' })
  await sleep(400)
  const first = calls.get
  const firstId = calls.lastPluginId
  page.setPluginId('p-y')
  await sleep(400)
  const afterSwitch = calls.get
  const secondId = calls.lastPluginId
  page.stop()
  check(
    '(4) switching pluginId on the mounted page still triggers a fresh plugins:get',
    first >= 1 && afterSwitch > first && firstId === 'p-x' && secondId === 'p-y',
    `p-x→get=${first} (id=${firstId}), switch→total get=${afterSwitch} (id=${secondId})`,
  )
}

rmSync(stubDir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
