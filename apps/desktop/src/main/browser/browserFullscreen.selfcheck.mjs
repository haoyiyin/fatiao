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
 *
 * #273 adds the probe-hosting contract: `attachProbe` must NEVER touch the visible
 * window's `contentView` (every add/remove on a shown window makes macOS repaint the
 * whole window — the Desktop View flicker). The gate counts `addChildView` /
 * `removeChildView` calls on the real app window through (i) the CDP probe path, (ii)
 * the desktop-view panel's own capture/dispose path, and (iii) a source-level read of
 * `attachProbe`'s body. Negative control: put `w.contentView.addChildView(entry.view)`
 * back into `attachProbe` → the probe assertions go red (verified: "the probe view is
 * never a child of the visible window"), and the source gate reds on its own too.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
    // #273: every mutation of a visible window's layer tree is recorded — the probe
    // path must produce ZERO of them.
    this.adds = []
    this.removes = []
    this.contentBounds = { width: 800, height: 600 }
    this.fullscreen = false
    this.destroyed = false
    this.setFullScreenCalls = []
    this.listeners = new Map()
  }
  get contentView() {
    const self = this
    return {
      addChildView(v) { self.children.add(v); self.adds.push(v) },
      removeChildView(v) { self.children.delete(v); self.removes.push(v) },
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
// #279: the DEFAULT probe host is a real BrowserWindow(...). This fake records the
// constructor options plus the two win32-only calls, so createDefaultProbeHost can be
// driven directly (it is never constructed by the rest of this file — a fake factory is
// installed instead).
export class BrowserWindow {
  constructor(opts) {
    this.opts = { ...opts }
    this.calls = []
    this.contentView = { addChildView() {}, removeChildView() {} }
    globalThis.__lastProbeWindow = this
  }
  isDestroyed() { return false }
  destroy() {}
  setIgnoreMouseEvents(v) { this.calls.push(['setIgnoreMouseEvents', v]) }
  showInactive() { this.calls.push(['showInactive']) }
}
// #273: the desktop-view host transport is driven too (the real Desktop View path).
export const desktopCapturer = { getSources: async () => [] }
export const screen = { getPrimaryDisplay: () => ({ size: { width: 0, height: 0 }, scaleFactor: 1 }) }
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
// #273: probes are hosted by a HIDDEN off-screen window. A fake stands in for the real
// `BrowserWindow({show:false, paintWhenInitiallyHidden:true})`, so every attach/detach is
// observable and the visible window's mutations stay countable.
let lastProbeHost = null
const makeProbeHost = () => {
  const probeHost = {
    children: new Set(),
    adds: [],
    removes: [],
    destroyed: false,
    isDestroyed() {
      return probeHost.destroyed
    },
    destroy() {
      probeHost.destroyed = true
      probeHost.children.clear()
    },
  }
  probeHost.contentView = {
    addChildView: (v) => {
      probeHost.children.add(v)
      probeHost.adds.push(v)
    },
    removeChildView: (v) => {
      probeHost.children.delete(v)
      probeHost.removes.push(v)
    },
  }
  return probeHost
}
pool.setProbeHostFactory(() => {
  lastProbeHost = makeProbeHost()
  return lastProbeHost
})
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

// ── #269/#273: CDP needs a paint surface — but NEVER on the visible window ────
// #269 stopped the full-window takeover by attaching a 1x1 probe to the app window;
// #273 found that every such add/remove on a SHOWN window makes macOS repaint the whole
// window (the Desktop View flicker). So the probe now lives in a hidden off-screen
// host window and `w.contentView` is never mutated by the probe path.
{
  const host = (await import('./browserViewHost.ts')).browserViewHost
  host.setGetWindow(() => w)
  const d = pool.createTab('https://example.com/d')
  const tabD = d.tabId
  const viewD = globalThis.__lastFakeView
  const wcD = globalThis.__lastFakeWc
  const fullContent = { x: 0, y: 0, width: w.contentBounds.width, height: w.contentBounds.height }

  const visibleAdds = w.adds.length
  const visibleRemoves = w.removes.length
  await host.withDebuggerLock(async () => undefined)

  const probe = viewD.getBounds()
  assert(lastProbeHost.children.has(viewD) === true, '#273 the probe is attached to the OFF-SCREEN probe host')
  assert(w.children.has(viewD) === false, '#273 the probe view is never a child of the visible window')
  assert(
    w.adds.length === visibleAdds && w.removes.length === visibleRemoves,
    '#273 the probe path makes ZERO addChildView/removeChildView calls on the visible window',
  )
  assert(
    probe.x === 0 &&
      probe.y === 0 &&
      probe.width >= 800 &&
      probe.height >= 600 &&
      probe.width <= pool.DEFAULT_PROBE_RECT.width &&
      probe.height <= pool.DEFAULT_PROBE_RECT.height,
    '#139 off-panel probe has a real >=800x600 viewport inside the off-screen host (clamped to 1280x800)',
  )
  assert(
    !(probe.width <= 2 || probe.height <= 2) && w.children.has(viewD) === false,
    '#139 the probe viewport is never a 1x1/2x2 surface and never a child of the visible window',
  )
  const emulated = wcD.sends.filter((s) => s.method === 'Emulation.setDeviceMetricsOverride').pop()
  const expectedProbeWidth = Math.max(800, Math.min(pool.DEFAULT_PROBE_RECT.width, fullContent.width))
  const expectedProbeHeight = Math.max(600, Math.min(pool.DEFAULT_PROBE_RECT.height, fullContent.height))
  assert(
    probe.width === expectedProbeWidth &&
      probe.height === expectedProbeHeight &&
      emulated?.params?.width === probe.width &&
      emulated?.params?.height === probe.height,
    '#139 the probe viewport and emulated CSS viewport stay in lockstep (clamped to 1280x800)',
  )

  // A probe must not steal visibility from the tab that legitimately owns the window.
  const e = pool.createTab('https://example.com/e')
  const tabE = e.tabId
  const viewE = globalThis.__lastFakeView
  pool.setBoundsTab(tabE, { x: 0, y: 0, width: 700, height: 500 })
  assert(w.children.has(viewE) === true, '#269 a renderer-sized tab IS attached to the visible window (real surface)')
  const beforeReprobe = w.adds.length
  pool.focusTab(tabD)
  await host.withDebuggerLock(async () => undefined)
  const reprobed = viewD.getBounds()
  assert(
    reprobed.width >= 800 &&
      reprobed.height >= 600 &&
      !(reprobed.width <= 2 || reprobed.height <= 2) &&
      lastProbeHost.children.has(viewD) === true &&
      w.children.has(viewD) === false,
    '#139 a probe re-attach keeps real >=800x600 bounds in the off-screen host (never 1x1)',
  )
  assert(w.adds.length === beforeReprobe, '#273 re-probing never adds another child view to the visible window')
  assert(pool.getState(tabE).attached === true, '#269 the probe does not detach the tab that owns the window')
  assert(viewE.getBounds().width === 700 && viewE.getBounds().height === 500, '#269 the visible tab keeps its real bounds')

  // The mirrored panel's own size wins while it streams (panel px, not window px).
  const panelAddsBefore = w.adds.length
  const panelRemovesBefore = w.removes.length
  await host.emulateTabViewport(tabD, 900, 600)
  const panelView = wcD.sends.filter((s) => s.method === 'Emulation.setDeviceMetricsOverride').pop()
  assert(
    panelView?.params?.width === 900 && panelView?.params?.height === 600,
    '#269 the desktop-view panel emulates its OWN viewport size',
  )
  assert(
    viewD.getBounds().width === 900 && viewD.getBounds().height === 600,
    '#139 emulated panel resizing keeps the probe native surface in lockstep (900x600)',
  )
  assert(
    lastProbeHost.children.has(viewD) === true &&
      w.children.has(viewD) === false &&
      w.adds.length === panelAddsBefore &&
      w.removes.length === panelRemovesBefore,
    '#139 resizing an off-panel probe never touches the visible window',
  )

  // Renderer bounds are authoritative again: the probe is HANDED BACK to the app window.
  const addsBeforeReal = w.adds.length
  host.setBoundsTab(tabD, { x: 12, y: 34, width: 400, height: 300 })
  await new Promise((r) => setImmediate(r))
  assert(viewD.getBounds().x === 12 && viewD.getBounds().width === 400, '#269 real bounds replace the probe')
  assert(lastProbeHost.children.has(viewD) === false, '#273 the off-screen host gives the view back')
  assert(w.children.has(viewD) === true, '#273 ... and the visible window gets it (a REAL surface, exactly once)')
  assert(w.adds.length === addsBeforeReal + 1, '#273 reparenting a probe is one visible-window add, not a stream of them')
  assert(
    wcD.sends.some((s) => s.method === 'Emulation.clearDeviceMetricsOverride'),
    '#269 a real attach clears the emulated viewport',
  )

  // Closing the mirror releases the OFF-SCREEN surface — the app window is untouched.
  const f = pool.createTab('https://example.com/f')
  const tabF = f.tabId
  const viewF = globalThis.__lastFakeView
  const addsBeforeRelease = w.adds.length
  const removesBeforeRelease = w.removes.length
  await host.withDebuggerLock(async () => undefined)
  assert(lastProbeHost.children.has(viewF) === true, '#273 a fresh tab probes off-screen')
  host.releaseTabSurface(tabF)
  assert(pool.getState(tabF).attached === false, '#273 release detaches the probe')
  assert(lastProbeHost.children.has(viewF) === false, '#273 ... from the off-screen host')
  assert(
    w.adds.length === addsBeforeRelease && w.removes.length === removesBeforeRelease,
    '#273 closing the panel never adds/removes a child view on the visible window',
  )
  pool.destroyAll()
}

// ── #273 P0: Desktop View connect/disconnect is invisible to the visible window ──
// This is the exact user path from the issue (right-sidebar computer icon): the panel's
// browser adapter grabs a frame through CDP. It must produce a frame and ZERO mutations
// of the visible window's native child views.
{
  const host = (await import('./browserViewHost.ts')).browserViewHost
  host.setGetWindow(() => w)
  const { createBrowserTransport } = await import('../desktopView/hostTransport.ts')
  const g = pool.createTab('https://example.com/g')
  const tabG = g.tabId
  const viewG = globalThis.__lastFakeView
  const wcG = globalThis.__lastFakeWc
  const transport = createBrowserTransport(
    {
      windowsBackend: () => null,
      browser: {
        activeTabId: () => host.getActiveTabId(),
        withDebuggerLock: (fn) => host.withDebuggerLock(fn),
        cdpSend: (method, params) => host.cdpSend(method, params),
        navigate: (url) => host.navigate(url),
        goBack: () => host.goBack(),
        goForward: () => host.goForward(),
        reload: () => host.reload(),
        setViewport: (tabId, width, height) => host.emulateTabViewport(tabId, width, height),
        releaseSurface: (tabId) => host.releaseTabSurface(tabId),
      },
      clipboard: { read: () => '', write: () => undefined },
    },
    tabG,
  )

  const addsBefore = w.adds.length
  const removesBefore = w.removes.length
  const frame = await transport.captureFrame({ width: 900, height: 600 })
  assert(frame?.dataUrl === 'data:image/jpeg;base64,AAAA', '#273 desktop view connect still gets a live frame')
  const screenshotG = wcG.sends.filter((s) => s.method === 'Page.captureScreenshot').pop()
  assert(screenshotG?.params?.format === 'jpeg', '#273 the live frame is captured as JPEG')
  assert(w.adds.length === addsBefore, '#273 Desktop View connect NEVER calls contentView.addChildView on the visible window')
  assert(w.removes.length === removesBefore, '#273 Desktop View connect never removes a child view either')
  assert(lastProbeHost.children.has(viewG) === true, '#273 its paint surface lives in the off-screen probe host')
  const emulatedG = wcG.sends.filter((s) => s.method === 'Emulation.setDeviceMetricsOverride').pop()
  assert(
    emulatedG?.params?.width === 900 && emulatedG?.params?.height === 600,
    '#273 the panel size reaches the page by emulation only',
  )

  await transport.dispose()
  assert(
    w.adds.length === addsBefore && w.removes.length === removesBefore,
    '#273 Desktop View disconnect never touches the visible window either',
  )
  assert(lastProbeHost.children.has(viewG) === false, '#273 disconnect drops the off-screen surface')
  pool.destroyAll()
}

// ── #273: the source-level half of the same invariant (mutation gate) ─────────
// Behaviour can be faked by a stub; this reads the REAL function body. Restoring
// `w.contentView.addChildView(entry.view)` inside `attachProbe` turns this red.
{
  const poolSrc = readFileSync(fileURLToPath(new URL('./browserTabPool.ts', import.meta.url)), 'utf8')
  const start = poolSrc.indexOf('export function attachProbe')
  const attachBody = poolSrc.slice(start, poolSrc.indexOf('\n}\n', start) + 3)
  assert(start > 0 && attachBody.length > 100, '#273 attachProbe is found in the real source')
  assert(!/w\.contentView/.test(attachBody), '#273 attachProbe never touches the visible window\'s contentView')
  assert(
    /host\.contentView\.addChildView\(entry\.view\)/.test(attachBody),
    '#273 attachProbe attaches to the returned probe host instead',
  )
  const hostSrc = readFileSync(fileURLToPath(new URL('./browserViewHost.ts', import.meta.url)), 'utf8')
  assert(
    /isProbeTab\(tabId\) \? 'unknown' : 'hidden'/.test(hostSrc),
    '#273 an off-screen probe\'s hidden visibilityState is a pass-through, never a deny',
  )
  assert(
    /if \(entry\.probe\) return/.test(poolSrc),
    '#273 the post-reload heal never re-attaches a probe to the visible window',
  )
}

// ── #279: the win32 probe window must keep painting after frame #1 ────────────
// Real-machine win-x64 A/B: an off-screen window that is NEVER shown services the first
// `Page.captureScreenshot` and then hangs on every later frame of a static page (15s
// CDP timeout → debugger lock held → Desktop View disconnect). Animated pages kept
// working, i.e. it is the "nothing to repaint" state, not CDP itself.
// Mutation control: drop `opacity: 0` / the `setIgnoreMouseEvents` + `showInactive`
// pair, or call them on every platform, and the assertions below go red.
{
  const withPlatform = (value, fn) => {
    const desc = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value, configurable: true })
    try {
      return fn()
    } finally {
      Object.defineProperty(process, 'platform', desc)
    }
  }

  const winHost = withPlatform('win32', () => pool.createDefaultProbeHost())
  assert(winHost !== null, '#279 a win32 probe host is still a real BrowserWindow')
  assert(winHost.opts.opacity === 0, '#279 win32 probe window is fully transparent (shown, but invisible)')
  assert(
    winHost.opts.show === false && winHost.opts.paintWhenInitiallyHidden === true,
    '#279 ... and is still constructed hidden + painting',
  )
  assert(
    winHost.opts.x === -32000 && winHost.opts.y === -32000 && winHost.opts.width === 1280 && winHost.opts.height === 800,
    '#279 ... off-screen at the unchanged probe rect',
  )
  assert(
    winHost.opts.frame === false &&
      winHost.opts.skipTaskbar === true &&
      winHost.opts.focusable === false &&
      winHost.opts.hasShadow === false,
    '#279 ... never focusable, never in the taskbar, no frame, no shadow',
  )
  assert(
    winHost.opts.webPreferences?.backgroundThrottling === false,
    '#279 ... and still never throttled (capture needs it un-throttled)',
  )
  assert(
    JSON.stringify(winHost.calls) === JSON.stringify([['setIgnoreMouseEvents', true], ['showInactive']]),
    '#279 win32 shows the probe INACTIVE and mouse-transparent, in that order',
  )

  for (const platform of ['darwin', 'linux']) {
    const other = withPlatform(platform, () => pool.createDefaultProbeHost())
    assert(other !== null, `#279 ${platform} still gets a probe host`)
    assert(other.opts.opacity === undefined, `#279 ${platform} probe host is 100% unchanged (no opacity)`)
    assert(other.opts.show === false, `#279 ${platform} probe host is never shown`)
    assert(other.calls.length === 0, `#279 ${platform} makes no show/ignore-mouse call at all`)
  }

  // #273 still holds: the win32 change is about HOW the other window is presented.
  const poolSrc = readFileSync(fileURLToPath(new URL('./browserTabPool.ts', import.meta.url)), 'utf8')
  const start = poolSrc.indexOf('export function createDefaultProbeHost')
  const body = poolSrc.slice(start, poolSrc.indexOf('\n}\n', start) + 3)
  assert(start > 0 && body.length > 200, '#279 createDefaultProbeHost is found in the real source')
  assert(!/\.contentView/.test(body), '#279 the probe window constructor never touches any contentView')
  assert(/process\.platform === 'win32'/.test(body), '#279 the extra presentation is guarded by win32 only')
}

pool.setGetWindow(null)
console.log(`\nbrowserFullscreen.selfcheck: all passed (${n} assertions)`)
