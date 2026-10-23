#!/usr/bin/env node
/**
 * rootSlotEscalation.selfcheck.mjs — #159: a render crash in the ROOT slot must
 * escalate to GlobalErrorBoundary instead of silently rendering `null`.
 *
 * Run from the repo root:
 *   node apps/desktop/src/renderer/src/slots/rootSlotEscalation.selfcheck.mjs
 *
 * Why this exists (measured on macOS arm64, A9_SHELL_RENDER_THROW): `App` renders
 * through SlotHost → renderRoot → `<SlotOutlet name="root">` → `EntryBoundary`.
 * The boundary caught the error, reported it, and `render()` returned `null`;
 * `abdicate` is `spec.kind !== 'chain'` and `root` is declared `kind: 'single'`,
 * so the root frame (whose job is to render `children`) vanished together with
 * the whole AppShell subtree. `GlobalErrorBoundary` (main.tsx:148) therefore
 * never saw the error: `body.innerText` length 0, no nav, no `.ant-result`.
 * Reload was the only way out.
 *
 * The fix: `SlotOutlet` marks the root entry's boundary with `escalate`, and the
 * boundary — AFTER reporting, so notePluginCrash/core.reportEntryError still
 * fire — re-throws the plugin's OWN error from a second render pass, letting the
 * boundary above catch it. Non-root slots keep "report + null".
 *
 * WHY A CLIENT RENDER AND NOT `react-dom/server`: react-dom/server does not run
 * class error boundaries at all (no getDerivedStateFromError, no
 * componentDidCatch) — it just lets the throw through. Rendering the outlet with
 * renderToStaticMarkup therefore throws on the UNFIXED code too, so prong (a)
 * would be green before and after the fix: decoration, not a gate. The failure
 * mode under test is precisely the boundary's recovery pass, which only exists
 * on the client. So this file renders through the REAL `SlotOutlet` +
 * REAL `SlotCore` + REAL `react-dom/client` into a linkedom document (same
 * recipe as `layout/settingsLocaleSingleLabel.selfcheck.mjs`; `linkedom` is a
 * shipped `apps/desktop` dependency, no new deps).
 *
 * Proves, against the shipped `createSlotRenderer.tsx` (no re-implementation):
 *   (a) a throwing component registered on `root` ⇒ rendering the outlet THROWS,
 *       and the thrown value IS the plugin's own error object;
 *   (a2) the crash is still REPORTED before the escalation (notePluginCrash +
 *       core.onEntryError), i.e. escalation is not "instead of" the report;
 *   (b) the same component on a non-root seat (`shell.main.plugin`) ⇒ renders
 *       empty, does NOT throw, and `core.onEntryError` recorded the crash with
 *       `abdicated: true` (the shipped non-root containment, unchanged);
 *   (c) a wrapping boundary (10-line local class mirroring GlobalErrorBoundary's
 *       contract — main.tsx is deliberately not imported) renders its fallback
 *       for (a): the escalation is catchable, i.e. the user gets the error surface
 *       instead of a white window;
 *   (d) the shape the bug was measured in — the root FRAME renders fine but a
 *       child it renders throws — escalates the same way;
 *   (e) control: for a non-root seat the same wrapping boundary is NOT engaged
 *       (plugin isolation still holds; the outlet returned empty markup).
 *
 * Mutation (must make this file exit 1, one line in createSlotRenderer.tsx):
 *   -    if (this.state.escalating) throw this.state.error
 *   +    if (this.state.escalating) return null
 *   ⇒ (a) and (c) — and (d) — go RED; (b), (a2), (e) stay GREEN.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { transformSync } from 'esbuild'

const ROOT = process.cwd()

// `node --import tsx <file>` is the runner's FIRST invocation (see
// apps/desktop/scripts/run-selfchecks.mjs) and tsx already supplies the TSX
// loader AND the extensionless-relative resolver. Registering the hooks anyway
// makes two loaders overlap and Node throws
// ERR_INVALID_RETURN_PROPERTY_VALUE ("...but got null") — the documented reason
// that runner retries with plain `node`. So: install the local transform ONLY
// when tsx is not already active, and the file is green under both invocations.
const TSX_ALREADY_ACTIVE = process.execArgv.some((a) => a.includes('tsx'))

if (!TSX_ALREADY_ACTIVE) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        !/\.(ts|mjs|cjs|js|json|tsx)$/.test(specifier)
      ) {
        try {
          return nextResolve(specifier + '.ts', context)
        } catch {
          return nextResolve(specifier + '.tsx', context)
        }
      }
      return nextResolve(specifier, context)
    },
    load(url, context, nextLoad) {
      // createSlotRenderer.tsx is JSX — transform it so this plain-node check can
      // render through the real SlotOutlet (Node's type stripping does not do JSX).
      if (url.endsWith('.tsx') && url.startsWith('file:')) {
        const source = transformSync(readFileSync(new URL(url).pathname, 'utf8'), {
          loader: 'tsx',
          format: 'esm',
          target: 'es2022',
          jsx: 'automatic',
        }).code
        return { format: 'module', source, shortCircuit: true }
      }
      return nextLoad(url, context)
    },
  })
}

// ── a DOM: a class error boundary only recovers on the client ────────────────
const { parseHTML } = await import('linkedom')
const { window, document } = parseHTML('<!DOCTYPE html><html><body><div id="root"></div></body></html>')
globalThis.window = window
globalThis.document = document
for (const key of [
  'HTMLElement',
  'Element',
  'Node',
  'Event',
  'MutationObserver',
  'document',
  'DocumentFragment',
  'SVGElement',
]) {
  if (window[key] !== undefined) globalThis[key] = window[key]
}
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0)
globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
// React 18.3 still gates the sync-flush contract on this flag; without it `act`
// warns and the recovery pass can land after the assertion.
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// `createSlotRenderer.tsx` ships without a React import (the app's Vite config
// uses the automatic JSX runtime). Under `node --import tsx` there is no
// tsconfig at the repo root, so tsx falls back to the CLASSIC transform, which
// reads the `React` binding off the global scope. Expose it so the same file
// renders under both documented invocations.
const reactModule = await import('react')
globalThis.React = reactModule.default ?? reactModule

const { SlotCore } = await import(
  pathToFileURL(join(ROOT, 'apps/desktop/src/renderer/src/slots/vendor/index.ts')).href
)
const { SlotOutlet, renderRoot } = await import(
  pathToFileURL(join(ROOT, 'apps/desktop/src/renderer/src/slots/createSlotRenderer.tsx')).href
)
const { getPluginCrashSnapshot, clearPluginCrash } = await import(
  pathToFileURL(join(ROOT, 'apps/desktop/src/renderer/src/slots/pluginCrashRegistry.ts')).href
)
const { createElement, Component, act } = reactModule
const { createRoot } = await import('react-dom/client')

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

/** The one error the "plugin" throws; identity checks pin "the plugin's OWN error". */
const PLUGIN_ERROR = new Error('A9_SHELL_RENDER_THROW')

function Thrower() {
  throw PLUGIN_ERROR
}

/**
 * The 10-line local boundary: GlobalErrorBoundary's contract
 * (getDerivedStateFromError → fallback render), without importing main.tsx.
 */
class FallbackBoundary extends Component {
  state = { error: null }
  static getDerivedStateFromError(error) {
    return { error }
  }
  componentDidCatch(error) {
    this.caught = error
  }
  render() {
    if (this.state.error) {
      return createElement('div', { className: 'ant-result' }, `FALLBACK:${this.state.error.message}`)
    }
    return this.props.children
  }
}

function makeCore() {
  const core = new SlotCore()
  const entryErrors = []
  core.onEntryError((key, entry, error, info) => {
    entryErrors.push({ key, registrant: entry && entry.registrant, message: error && error.message, abdicated: info.abdicated })
  })
  return { core, entryErrors }
}

/**
 * Mount a tree and report what the client render did.
 * @param {{ slot: string, wrap?: boolean, nested?: boolean, strict?: boolean }} spec
 */
async function mount(spec) {
  const { core, entryErrors } = makeCore()
  // Real host topology: the root frame owns `children`, and the seat under test
  // is either the root frame itself or a registered plugin page.
  if (spec.nested) {
    core.register(
      { name: 'root', registrant: 'fatiao-host', children: { 'shell.main.plugin': { kind: 'list', scope: 'root' } } },
      (props) => createElement('div', { className: 'app-shell' }, props.children),
    )
  } else {
    core.register(
      { name: 'root', registrant: 'fatiao-host', children: { 'shell.main.plugin': { kind: 'list', scope: 'root' } } },
      spec.slot === 'root' ? Thrower : (props) => createElement('div', { className: 'app-shell' }, props.children),
    )
  }
  if (spec.nested) {
    core.register({ name: 'shell.main.plugin', id: 'boom', registrant: 'boom-plugin' }, Thrower)
  } else if (spec.slot !== 'root') {
    core.register({ name: spec.slot, id: 'boom', registrant: 'boom-plugin' }, Thrower)
  }

  const outlet =
    spec.slot === 'root'
      ? renderRoot(core, spec.nested ? { children: createElement(Thrower) } : {})
      : createElement(SlotOutlet, { core, name: spec.slot })

  const tree = spec.wrap ? createElement(FallbackBoundary, null, outlet) : outlet

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const loggedErrors = []
  const realError = console.error
  console.error = (...args) => {
    loggedErrors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '))
    realError(...args)
  }
  let threw = null
  let boundaryCaught = null
  try {
    await act(async () => {
      root.render(tree)
    })
  } catch (e) {
    threw = e
  } finally {
    console.error = realError
  }
  const html = container.innerHTML
  // Did the wrapping boundary actually take over? (its fallback is the marker)
  boundaryCaught = html.includes('FALLBACK:') ? html : null
  try {
    await act(async () => root.unmount())
  } catch {
    /* a root torn down by the escalation cannot unmount cleanly; irrelevant here */
  }
  container.remove()
  return { threw, html, boundaryCaught, entryErrors, loggedErrors, crashes: [...getPluginCrashSnapshot().keys()] }
}

// ── (a) root: the crash escalates out of the outlet ─────────────────────────
let rootRun
await check('(a) root slot: a throwing root entry makes the outlet render THROW', async () => {
  clearPluginCrash('fatiao-host')
  clearPluginCrash('boom-plugin')
  rootRun = await mount({ slot: 'root' })
  if (!rootRun.threw) throw new Error('no throw: the root entry was swallowed and rendered null (white screen)')
})
await check('(a) root slot: the thrown value IS the plugin\'s own error (not a wrapper)', async () => {
  if (rootRun.threw !== PLUGIN_ERROR) {
    throw new Error(`threw ${rootRun.threw && rootRun.threw.message}, expected the plugin's own Error object`)
  }
})

// ── (a2) the report still runs (escalate AFTER the report, not instead) ─────
await check('(a2) root slot: core.onEntryError still recorded the crash', async () => {
  const hit = rootRun.entryErrors.find((e) => e.key === 'root' && e.message === PLUGIN_ERROR.message)
  if (!hit) throw new Error(`onEntryError saw ${JSON.stringify(rootRun.entryErrors)}`)
})
await check('(a2) root slot: notePluginCrash still recorded the registrant', async () => {
  if (!rootRun.crashes.includes('fatiao-host')) {
    throw new Error(`pluginCrashRegistry = ${JSON.stringify(rootRun.crashes)} (report was lost)`)
  }
})
await check('(a2) root slot: the [slots] report line was still logged', async () => {
  if (!rootRun.loggedErrors.some((l) => l.includes('[slots] root entry crashed'))) {
    throw new Error(`console.error = ${JSON.stringify(rootRun.loggedErrors)}`)
  }
})
await check('(a3) root slot: the crash is NOT abdicated (else the escalation pass never runs)', async () => {
  const hit = rootRun.entryErrors.find((e) => e.key === 'root' && e.message === PLUGIN_ERROR.message)
  if (!hit) throw new Error(`onEntryError saw ${JSON.stringify(rootRun.entryErrors)}`)
  if (hit.abdicated !== false) {
    throw new Error(
      `abdicated=${hit.abdicated}: abdication retires the entry, the outlet re-projects onto an empty ` +
        'cell and this boundary unmounts before it can re-throw — the window goes white again',
    )
  }
})

// ── (c) the escalation is CATCHABLE, not a white screen ─────────────────────
await check('(c) root slot: a boundary above the outlet renders its fallback', async () => {
  const run = await mount({ slot: 'root', wrap: true })
  if (run.threw) throw new Error(`escalation escaped the wrapping boundary: ${run.threw.message}`)
  if (!run.html.includes('FALLBACK:' + PLUGIN_ERROR.message)) {
    throw new Error(`fallback not rendered; markup = ${JSON.stringify(run.html)} (white screen)`)
  }
})

// ── (d) the measured shape: the root frame is fine, a child throws ──────────
await check('(d) root slot: a child rendered by the root frame escalates too', async () => {
  const run = await mount({ slot: 'root', nested: true, wrap: true })
  if (run.threw) throw new Error(`escalation escaped the wrapping boundary: ${run.threw.message}`)
  if (!run.html.includes('FALLBACK:' + PLUGIN_ERROR.message)) {
    throw new Error(`fallback not rendered; markup = ${JSON.stringify(run.html)}`)
  }
})

// ── (b) non-root seats keep the shipped containment ────────────────────────
let pluginRun
await check('(b) non-root slot: renders empty and does NOT throw', async () => {
  pluginRun = await mount({ slot: 'shell.main.plugin' })
  if (pluginRun.threw) throw new Error(`non-root crash escaped its seam: ${pluginRun.threw.message}`)
  if (pluginRun.html !== '') throw new Error(`expected empty markup, got ${JSON.stringify(pluginRun.html)}`)
})
await check('(b) non-root slot: core.onEntryError recorded the crash, abdicated', async () => {
  const hit = pluginRun.entryErrors.find((e) => e.key === 'shell.main.plugin' && e.message === PLUGIN_ERROR.message)
  if (!hit) throw new Error(`onEntryError saw ${JSON.stringify(pluginRun.entryErrors)}`)
  if (hit.abdicated !== true) throw new Error(`abdicated=${hit.abdicated}, expected true (non-root containment)`)
})
await check('(b) non-root slot: notePluginCrash recorded the crashing plugin', async () => {
  if (!pluginRun.crashes.includes('boom-plugin')) {
    throw new Error(`pluginCrashRegistry = ${JSON.stringify(pluginRun.crashes)}`)
  }
})

// ── (e) control: the boundary above is NOT engaged for a non-root seat ─────
await check('(e) non-root slot: a boundary above the outlet is not engaged (isolation kept)', async () => {
  const run = await mount({ slot: 'shell.main.plugin', wrap: true })
  if (run.threw) throw new Error(`non-root crash escaped: ${run.threw.message}`)
  if (run.html !== '') throw new Error(`the wrapping boundary rendered a fallback for a non-root seat: ${JSON.stringify(run.html)}`)
})

console.log(`\nrootSlotEscalation.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
