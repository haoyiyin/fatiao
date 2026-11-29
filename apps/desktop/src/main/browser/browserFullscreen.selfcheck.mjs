/**
 * Run: node apps/desktop/src/main/browser/browserFullscreen.selfcheck.mjs
 *
 * HTML fullscreen for WebContentsView (no default handling: an unhandled
 * requestFullscreen() hangs PENDING). `electron` is stubbed (registerHooks,
 * same trick as browserTabPool.selfcheck.mjs) and events are driven through
 * the REAL `wc.on('enter-html-full-screen')` wiring — fire the captured
 * handler, then assert the pool reacted.
 *
 * (a) enter-html-full-screen → view takes full content bounds (NO native window
 *     fullscreen: macOS native transition races the HTML fullscreen state and hangs
 *     exit — real-machine A/B) + preFullscreenBounds recorded; (b) `enter-full-screen`/`resize`
 *     after contentBounds grows → view bounds follow (regression gate);
 *     (c) leave → bounds restored + window left alone; (d) renderer browser:setBounds for the fullscreen
 *     tab is ignored; (e) sibling reporting bounds stays detached; (f)
 *     destroyTab/destroyAll mid-fullscreen exit first, clear state, no throw.
 *
 * Negative control: comment out the `wc.on('enter-html-full-screen', …)` line
 * in browserTabPool.ts → (a) turns red (view bounds untouched, no fullscreen).
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let n = 0
function assert(cond, label) {
  n += 1
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  console.log(`PASS: ${label}`)
}

// ── electron stub: controllable fake window + fake webContents ─────────────
// Written to a real temp file (not a `virtual:`/`data:` URL) so it loads under
// plain `node` without a loader-quirk fallback (same as browserTabPool.selfcheck).
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-fsstub-'))
const STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(
  STUB,
  `
export class FakeWindow {
  constructor() {
    this.children = new Set()
    this.contentBounds = { width: 800, height: 600 }
    this.fullscreen = false
    this.destroyed = false
    this.setFullScreenCalls = []
    this.listeners = new Map()
  }
  get contentView() {
    const self = this
    return {
      addChildView(v) { self.children.add(v) },
      removeChildView(v) { self.children.delete(v) },
    }
  }
  getContentBounds() { return { ...this.contentBounds } }
  isFullScreen() { return this.fullscreen }
  setFullScreen(v) { this.fullscreen = v; this.setFullScreenCalls.push(v) }
  isDestroyed() { return this.destroyed }
  on(ev, cb) {
    if (!this.listeners.has(ev)) this.listeners.set(ev, [])
    this.listeners.get(ev).push(cb)
    return this
  }
  emit(ev) { for (const cb of this.listeners.get(ev) ?? []) cb() }
  listenerCount(ev) { return (this.listeners.get(ev) ?? []).length }
}
export class WebContentsView {
  constructor() {
    this.webContents = new globalThis.__FakeWc()
    this._bounds = { x: 0, y: 0, width: 0, height: 0 }
    this.setBoundsCalls = []
    globalThis.__lastFakeView = this
    globalThis.__lastFakeWc = this.webContents
    this.webContents.__view = this
  }
  getBounds() { return { ...this._bounds } }
  setBounds(r) { this._bounds = { ...r }; this.setBoundsCalls.push({ ...r }) }
}
export const session = {
  fromPartition() {
    return { setPermissionRequestHandler() {}, on() {} }
  },
}
`,
  'utf8',
)

class FakeWc {
  constructor() {
    this.handlers = new Map()
    this._url = ''
    this.closed = false
    // Minimal CDP debugger: #269 pins that the probe path emulates the viewport
    // (`Emulation.setDeviceMetricsOverride`) instead of covering the window.
    const self = this
    this.sends = []
    this.debugger = {
      isAttached() {
        return self._attached === true
      },
      attach() {
        self._attached = true
      },
      detach() {
        self._attached = false
      },
      sendCommand(method, params) {
        self.sends.push({ method, params })
        return Promise.resolve({ data: 'AAAA' })
      },
    }
  }
  on(ev, cb) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, [])
    this.handlers.get(ev).push(cb)
    return this
  }
  emit(ev, ...args) {
    for (const cb of this.handlers.get(ev) ?? []) cb(...args)
  }
  loadURL(u) {
    this._url = u
    return Promise.resolve()
  }
  getURL() {
    return this._url
  }
  close() {
    this.closed = true
  }
  setWindowOpenHandler() {}
  get navigationHistory() {
    return { canGoBack: () => false, canGoForward: () => false }
  }
}
globalThis.__FakeWc = FakeWc

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'electron') return nextResolve(pathToFileURL(STUB).href, context)
    const fromNodeModules = (context.parentURL ?? '').includes('/node_modules/')
    if (
      !fromNodeModules &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const pool = await import('./browserTabPool.ts')
const { FakeWindow } = await import(pathToFileURL(STUB).href)

// ── setup: one window, two tabs ─────────────────────────────────────────────
const w = new FakeWindow()
pool.setGetWindow(() => w)
pool.destroyAll()

const a = pool.createTab('https://example.com/a')
assert(a.ok === true, 'createTab a ok')
const tabA = a.tabId
const wcA = globalThis.__lastFakeWc
const viewA = globalThis.__lastFakeView

const b = pool.createTab('https://example.com/b')
assert(b.ok === true, 'createTab b ok')
const tabB = b.tabId
const viewB = globalThis.__lastFakeView

// Give A a known pre-fullscreen bounds via the normal (non-fullscreen) path.
pool.focusTab(tabA)
pool.setBoundsTab(tabA, { x: 10, y: 20, width: 400, height: 300 })
assert(viewA.getBounds().width === 400, 'pre: view A has panel bounds 400')

// ── (a) enter → full content bounds + window fullscreen + pre saved ─────────
wcA.emit('enter-html-full-screen')
const after = viewA.getBounds()
assert(after.x === 0 && after.y === 0, 'enter: view bounds origin 0,0')
assert(after.width === 800 && after.height === 600, 'enter: view bounds = content area 800x600')
assert(w.setFullScreenCalls.length === 0, 'enter: NO native window fullscreen (macOS A/B: it hangs exit)')
assert(pool.isFullscreenTab(tabA) === true, 'enter: isFullscreenTab(tabA)')

// ── (b) content area grows later → view follows ────────────────────────────
// The follow-up wiring re-fills bounds on any window size change.
w.contentBounds = { width: 1920, height: 1080 }
w.emit('enter-full-screen')
const grown = viewA.getBounds()
assert(grown.width === 1920 && grown.height === 1080, 'async: view bounds follow grown content area 1920x1080')
// resize path (covers fullscreen transition + any size change on all platforms)
w.contentBounds = { width: 1600, height: 900 }
w.emit('resize')
const resized = viewA.getBounds()
assert(resized.width === 1600 && resized.height === 900, 'async: view bounds follow resize 1600x900')
// listeners wired once per window, not stacked per enter
assert(w.listenerCount('resize') === 1, 'wiring: exactly one resize listener (no leak)')
assert(w.listenerCount('enter-full-screen') === 1, 'wiring: exactly one enter-full-screen listener (no leak)')
// re-enter on a second growth: still one listener each
w.contentBounds = { width: 800, height: 600 }
pool.focusTab(tabB) // exits A fullscreen first
pool.focusTab(tabA)
pool.setBoundsTab(tabA, { x: 10, y: 20, width: 400, height: 300 })
wcA.emit('enter-html-full-screen')
assert(w.listenerCount('resize') === 1, 'wiring: re-enter does not stack resize listeners')
assert(w.listenerCount('enter-full-screen') === 1, 'wiring: re-enter does not stack enter-full-screen listeners')

// ── (d) renderer setBounds for the fullscreen tab is ignored ────────────────
const held = viewA.getBounds()
pool.setBoundsTab(tabA, { x: 5, y: 5, width: 200, height: 100 })
const still = viewA.getBounds()
assert(
  still.x === held.x && still.y === held.y && still.width === held.width && still.height === held.height,
  'fullscreen: renderer setBounds for fullscreen tab ignored',
)

// ── (e) sibling reporting bounds stays detached ─────────────────────────────
pool.setBoundsTab(tabB, { x: 0, y: 0, width: 800, height: 600 })
assert(viewB.setBoundsCalls.length === 0, 'fullscreen: sibling view never gets bounds while A fullscreen')
assert(w.children.has(viewA) === true, 'fullscreen: fullscreen view stays attached')
assert(w.children.has(viewB) === false, 'fullscreen: sibling view stays detached')

// ── (c) leave → pre-fullscreen bounds restored + window exits ────────────────
wcA.emit('leave-html-full-screen')
const restored = viewA.getBounds()
assert(restored.x === 10 && restored.y === 20, 'leave: bounds origin restored to 10,20')
assert(restored.width === 400 && restored.height === 300, 'leave: bounds size restored to 400x300')
assert(w.setFullScreenCalls.length === 0, 'leave: window fullscreen never touched')
assert(pool.isFullscreenTab(tabA) === false, 'leave: isFullscreenTab(tabA) cleared')

// post-exit callbacks are stale: a late resize must not re-fullscreen the view
w.contentBounds = { width: 1920, height: 1080 }
w.emit('resize')
const postExit = viewA.getBounds()
assert(postExit.width === 400 && postExit.height === 300, 'leave: late resize is a no-op (stale callback guard)')

// ── (f) destroy mid-fullscreen exits first, clears state, no throw ──────────
wcA.emit('enter-html-full-screen')
assert(pool.isFullscreenTab(tabA) === true, 'destroy: re-entered fullscreen')
let threw = false
try {
  pool.destroyTab(tabA)
} catch {
  threw = true
}
assert(threw === false, 'destroyTab mid-fullscreen does not throw')
assert(pool.isFullscreenTab(tabA) === false, 'destroyTab mid-fullscreen clears fullscreen state')
assert(w.setFullScreenCalls.length === 0, 'destroyTab mid-fullscreen: window fullscreen never touched')

// destroyAll mid-fullscreen: same contract on the remaining tab
const c = pool.createTab('https://example.com/c')
assert(c.ok === true, 'createTab c ok')
const wcC = globalThis.__lastFakeWc
wcC.emit('enter-html-full-screen')
assert(pool.isFullscreenTab(c.tabId) === true, 'destroyAll: tab C fullscreen')
threw = false
try {
  pool.destroyAll()
} catch {
  threw = true
}
assert(threw === false, 'destroyAll mid-fullscreen does not throw')
assert(pool.isFullscreenTab(c.tabId) === false, 'destroyAll mid-fullscreen clears fullscreen state')
assert(pool.getTabIds().length === 0, 'destroyAll empties the pool')

// Permission allow-list: the partition must grant ONLY `fullscreen` (a denied request leaves
// requestFullscreen() PENDING forever). Any other permission staying denied is the invariant.
assert(typeof pool.browserPermissionAllows === 'function', 'browserPermissionAllows exported')
assert(pool.browserPermissionAllows('fullscreen') === true, 'permission: fullscreen allowed')
assert(pool.browserPermissionAllows('media') === false, 'permission: media denied')
assert(pool.browserPermissionAllows('geolocation') === false, 'permission: geolocation denied')
assert(pool.browserPermissionAllows('notifications') === false, 'permission: notifications denied')

// ── #269: CDP needs a paint surface, NOT the whole window ────────────────────
// Regression gate for the full-window takeover: any CDP call on a tab the renderer
// never sized used to attach its `WebContentsView` at `getContentBounds()` (0,0,w,h)
// and cover the entire app. Now it attaches a 1x1 probe and emulates the viewport.
{
  const host = (await import('./browserViewHost.ts')).browserViewHost
  host.setGetWindow(() => w)
  const d = pool.createTab('https://example.com/d')
  const tabD = d.tabId
  const viewD = globalThis.__lastFakeView
  const wcD = globalThis.__lastFakeWc
  const fullContent = { x: 0, y: 0, width: w.contentBounds.width, height: w.contentBounds.height }

  await host.withDebuggerLock(async () => undefined)

  const probe = viewD.getBounds()
  assert(w.children.has(viewD) === true, '#269 CDP on an unsized tab attaches a paint surface')
  assert(probe.x === 0 && probe.y === 0 && probe.width === 1 && probe.height === 1, '#269 that surface is a 1x1 probe, not the window')
  assert(
    !viewD.setBoundsCalls.some(
      (r) => r.x === fullContent.x && r.y === fullContent.y && r.width === fullContent.width && r.height === fullContent.height,
    ),
    '#269 no native view is ever placed at full-window (0,0,w,h) bounds',
  )
  const emulated = wcD.sends.filter((s) => s.method === 'Emulation.setDeviceMetricsOverride').pop()
  assert(
    emulated?.params?.width === fullContent.width && emulated?.params?.height === fullContent.height,
    '#269 the page gets the content-area viewport by EMULATION, not by native bounds',
  )

  // A probe must not steal visibility from the tab that legitimately owns the window.
  const e = pool.createTab('https://example.com/e')
  const tabE = e.tabId
  const viewE = globalThis.__lastFakeView
  pool.setBoundsTab(tabE, { x: 0, y: 0, width: 700, height: 500 })
  pool.focusTab(tabD)
  await host.withDebuggerLock(async () => undefined)
  assert(viewD.getBounds().width === 1, '#269 a probe re-attach stays 1x1')
  assert(pool.getState(tabE).attached === true, '#269 the probe does not detach the tab that owns the window')
  assert(viewE.getBounds().width === 700 && viewE.getBounds().height === 500, '#269 the visible tab keeps its real bounds')

  // The mirrored panel's own size wins while it streams (panel px, not window px).
  await host.emulateTabViewport(tabD, 900, 600)
  const panelView = wcD.sends.filter((s) => s.method === 'Emulation.setDeviceMetricsOverride').pop()
  assert(
    panelView?.params?.width === 900 && panelView?.params?.height === 600,
    '#269 the desktop-view panel emulates its OWN viewport size',
  )

  // Renderer bounds are authoritative again: a real attach clears the emulation.
  host.setBoundsTab(tabD, { x: 12, y: 34, width: 400, height: 300 })
  await new Promise((r) => setImmediate(r))
  assert(viewD.getBounds().x === 12 && viewD.getBounds().width === 400, '#269 real bounds replace the probe')
  assert(
    wcD.sends.some((s) => s.method === 'Emulation.clearDeviceMetricsOverride'),
    '#269 a real attach clears the emulated viewport',
  )

  // Closing the mirror releases the surface: no parked native view over the window.
  host.releaseTabSurface(tabE)
  assert(pool.getState(tabE).attached === false, '#269 release detaches the probe')
  pool.destroyAll()
}

pool.setGetWindow(null)
console.log(`\nbrowserFullscreen.selfcheck: all passed (${n} assertions)`)
