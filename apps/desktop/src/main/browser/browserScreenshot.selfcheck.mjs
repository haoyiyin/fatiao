/**
 * Run: node --import tsx apps/desktop/src/main/browser/browserScreenshot.selfcheck.mjs
 *
 * Why this gate exists (#139):
 * - Off-panel probe tabs used a 1x1 native view (2x2 on macOS DPR 2), so CDP
 *   `Page.captureScreenshot` captured a 1x1/2x2 PNG and Windows dropped off-panel
 *   `Input.dispatchMouseEvent` clicks outside (0,0)-(1,1) while `browser_click`
 *   still returned ok.
 * - On Windows an open-panel `WebContentsView` can stall CDP `Page.captureScreenshot`
 *   for the full timeout after reparenting; Electron's native `capturePage()` reads
 *   the composited surface immediately.
 * So the probe now gets real >=800x600 bounds inside the off-screen probe host (still
 * never mutating the visible app window), screenshot capture rejects any <=2x2 PNG,
 * tries `capturePage()` first on the win32 visible panel, and falls back cleanly.
 *
 * Negative controls: restore a 1x1 probe viewport or write the first CDP payload
 * without validating PNG dimensions → the probe-bounds / fallback assertions go red.
 * Skip `capturePage` on win32 visible → the stalled-CDP timeout assertion goes red.
 */
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

let n = 0
function check(cond, label) {
  n += 1
  assert.ok(cond, label)
  console.log(`PASS: ${label}`)
}

function makePng(width, height) {
  const buf = Buffer.alloc(33)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

function nativeImageFromPng(png) {
  return {
    isEmpty: () => png.length === 0,
    toPNG: () => png,
  }
}

// ── electron stub: fake window/view/webContents with controllable CDP/capture ──
const tmp = mkdtempSync(join(tmpdir(), 'fatiao-shot-'))
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-shotstub-'))
const STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(
  STUB,
  `
export class FakeWindow {
  constructor() {
    this.children = new Set()
    this.adds = []
    this.removes = []
    this.contentBounds = { width: 800, height: 600 }
    this.destroyed = false
  }
  get contentView() {
    const self = this
    return {
      addChildView(v) { self.children.add(v); self.adds.push(v) },
      removeChildView(v) { self.children.delete(v); self.removes.push(v) },
    }
  }
  getContentBounds() { return { ...this.contentBounds } }
  isDestroyed() { return this.destroyed }
}
export class WebContentsView {
  constructor() {
    this.webContents = new globalThis.__FakeWc()
    this._bounds = { x: 0, y: 0, width: 0, height: 0 }
    this.setBoundsCalls = []
    globalThis.__lastFakeView = this
    globalThis.__lastFakeWc = this.webContents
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
    this._attached = false
    this.sends = []
    this.capturePageCalls = []
    this.sendCommandImpl = null
    this.capturePageImpl = null
    const self = this
    this.debugger = {
      isAttached() { return self._attached === true },
      attach() { self._attached = true },
      detach() { self._attached = false },
      sendCommand(method, params) {
        self.sends.push({ method, params })
        if (self.sendCommandImpl) return Promise.resolve(self.sendCommandImpl(method, params))
        return Promise.resolve({})
      },
    }
  }
  on(ev, cb) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, [])
    this.handlers.get(ev).push(cb)
    return this
  }
  loadURL(url) {
    this._url = url
    return Promise.resolve()
  }
  getURL() { return this._url }
  close() {}
  isDestroyed() { return false }
  setWindowOpenHandler() {}
  get navigationHistory() {
    return { canGoBack: () => false, canGoForward: () => false }
  }
  capturePage() {
    this.capturePageCalls.push(Date.now())
    if (this.capturePageImpl) return Promise.resolve().then(() => this.capturePageImpl())
    return Promise.resolve(nativeImageFromPng(Buffer.alloc(0)))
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
const { browserViewHost: host, readPngDimensions, withTimeout } = await import('./browserViewHost.ts')
const { FakeWindow } = await import(pathToFileURL(STUB).href)

const w = new FakeWindow()
host.setGetWindow(() => w)
pool.setGetWindow(() => w)

let lastProbeHost = null
const makeProbeHost = () => {
  const probeHost = {
    children: new Set(),
    adds: [],
    removes: [],
    boundCalls: [],
    bounds: { x: -32000, y: -32000, width: 1280, height: 800 },
    destroyed: false,
    isDestroyed() { return probeHost.destroyed },
    destroy() { probeHost.destroyed = true; probeHost.children.clear() },
    setBounds(r) { probeHost.bounds = { ...r }; probeHost.boundCalls.push({ ...r }) },
  }
  probeHost.contentView = {
    addChildView: (v) => { probeHost.children.add(v); probeHost.adds.push(v) },
    removeChildView: (v) => { probeHost.children.delete(v); probeHost.removes.push(v) },
  }
  return probeHost
}
pool.setProbeHostFactory(() => {
  lastProbeHost = makeProbeHost()
  return lastProbeHost
})

function freshTab(url = 'https://example.com/s') {
  pool.destroyAll()
  const created = pool.createTab(url)
  assert.equal(created.ok, true, 'createTab ok')
  return {
    tabId: created.tabId,
    view: globalThis.__lastFakeView,
    wc: globalThis.__lastFakeWc,
  }
}

function visibleMutations() {
  return { adds: w.adds.length, removes: w.removes.length }
}

try {
  // ── 1) pure PNG header reader ───────────────────────────────────────────────
  {
    const dims = readPngDimensions(makePng(800, 600))
    check(dims?.width === 800 && dims?.height === 600, 'readPngDimensions parses a valid 800x600 PNG')
    const tiny1 = readPngDimensions(makePng(1, 1))
    check(tiny1?.width === 1 && tiny1?.height === 1, 'readPngDimensions parses a 1x1 PNG (rejected later by capture)')
    const tiny2 = readPngDimensions(makePng(2, 2))
    check(tiny2?.width === 2 && tiny2?.height === 2, 'readPngDimensions parses a 2x2 PNG (rejected later by capture)')
    check(readPngDimensions(Buffer.from('not-a-png-buffer-at-all')) === null, 'readPngDimensions rejects non-PNG data')
    check(readPngDimensions(makePng(800, 600).subarray(0, 20)) === null, 'readPngDimensions rejects truncated headers')
    const badChunk = makePng(800, 600)
    badChunk.write('JUNK', 12, 'ascii')
    check(readPngDimensions(badChunk) === null, 'readPngDimensions requires the IHDR chunk')
  }

  // ── 2) off-panel ensureVisibleTab: real viewport in the off-screen host ──────
  {
    const { tabId, view, wc } = freshTab('https://example.com/probe')
    const before = visibleMutations()
    await host.withDebuggerLock(async () => undefined)
    const b = view.getBounds()
    check(
      lastProbeHost?.children.has(view) === true && w.children.has(view) === false,
      'off-panel probe lives in the hidden probeHost, never the visible window',
    )
    check(b.x === 0 && b.y === 0 && b.width >= 800 && b.height >= 600, 'probe view has real >=800x600 bounds')
    check(b.width !== 1 && b.height !== 1 && !(b.width <= 2 || b.height <= 2), 'probe view is never 1x1/2x2')
    check(
      w.adds.length === before.adds && w.removes.length === before.removes,
      'attaching an off-panel probe makes ZERO visible-window child mutations',
    )
    const emulated = wc.sends.filter((s) => s.method === 'Emulation.setDeviceMetricsOverride').pop()
    check(
      emulated?.params?.width === b.width && emulated?.params?.height === b.height,
      'probe native bounds and emulated CSS viewport start in lockstep',
    )

    await host.emulateTabViewport(tabId, 900, 600)
    const resized = view.getBounds()
    check(resized.width === 900 && resized.height === 600, 'emulateTabViewport resizes the probe native view in lockstep')
    check(
      w.adds.length === before.adds && w.removes.length === before.removes,
      'emulateTabViewport on a probe never touches the visible window',
    )

    await host.emulateTabViewport(tabId, 1500, 900)
    check(
      view.getBounds().width === 1500 && view.getBounds().height === 900,
      'a larger panel resize grows the probe view',
    )
    check(
      lastProbeHost.bounds.x === -32000 &&
        lastProbeHost.bounds.y === -32000 &&
        lastProbeHost.bounds.width === 1500 &&
        lastProbeHost.bounds.height === 900,
      'probeHost grows off-screen at x/y -32000 when the probe needs more room',
    )

    // resizeProbeTab is probe-only: a visible tab's real bounds must stay untouched.
    const vis = freshTab('https://example.com/visible')
    pool.setBoundsTab(vis.tabId, { x: 12, y: 34, width: 700, height: 500 })
    const callsBefore = vis.view.setBoundsCalls.length
    pool.resizeProbeTab(vis.tabId, 900, 600)
    const visBounds = vis.view.getBounds()
    check(
      visBounds.x === 12 && visBounds.y === 34 && visBounds.width === 700 && visBounds.height === 500,
      'resizeProbeTab never mutates a non-probe (visible) tab bounds',
    )
    check(vis.view.setBoundsCalls.length === callsBefore, 'resizeProbeTab does not call setBounds on a non-probe view')
    host.emulateTabViewport(vis.tabId, 640, 480)
    const afterEmulate = vis.view.getBounds()
    check(
      afterEmulate.x === 12 && afterEmulate.width === 700 && afterEmulate.height === 500,
      'emulateTabViewport on a visible tab keeps its real native bounds',
    )
    pool.destroyAll()
  }

  // ── 3) tiny CDP PNG (1x1/2x2) falls back to wc.capturePage() ────────────────
  for (const tinySize of [1, 2]) {
    const { wc } = freshTab(`https://example.com/tiny-${tinySize}`)
    const out = join(tmp, `tiny-fallback-${tinySize}.png`)
    const valid = makePng(640, 480)
    wc.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') return { data: makePng(tinySize, tinySize).toString('base64') }
      return {}
    }
    wc.capturePageImpl = () => nativeImageFromPng(valid)
    await host.withDebuggerLock(async () => {
      await host.cdpScreenshot(out, { platform: 'linux', cdpTimeoutMs: 1000, capturePageTimeoutMs: 1000 })
    })
    const written = readFileSync(out)
    const dims = readPngDimensions(written)
    check(
      dims?.width === 640 && dims?.height === 480 && written.equals(valid),
      `CDP ${tinySize}x${tinySize} PNG is rejected and capturePage() writes a valid 640x480 PNG`,
    )
    check(
      wc.sends.some((s) => s.method === 'Page.captureScreenshot') && wc.capturePageCalls.length === 1,
      `CDP ${tinySize}x${tinySize}: tried CDP, then fell back to wc.capturePage()`,
    )
    pool.destroyAll()
  }

  // ── 4) CDP throws/times out → clean capturePage() fallback ──────────────────
  {
    const { wc } = freshTab('https://example.com/cdp-throw')
    const out = join(tmp, 'cdp-throw.png')
    const valid = makePng(1024, 768)
    wc.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') throw new Error('CDP exploded')
      return {}
    }
    wc.capturePageImpl = () => nativeImageFromPng(valid)
    await host.withDebuggerLock(async () => {
      await host.cdpScreenshot(out, { platform: 'linux', cdpTimeoutMs: 1000, capturePageTimeoutMs: 1000 })
    })
    check(readFileSync(out).equals(valid), 'CDP throw falls back cleanly to wc.capturePage()')
    pool.destroyAll()
  }
  {
    const { wc } = freshTab('https://example.com/cdp-timeout')
    const out = join(tmp, 'cdp-timeout.png')
    const valid = makePng(1024, 768)
    wc.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') return new Promise(() => {})
      return {}
    }
    wc.capturePageImpl = () => nativeImageFromPng(valid)
    const started = Date.now()
    await host.withDebuggerLock(async () => {
      await host.cdpScreenshot(out, { platform: 'linux', cdpTimeoutMs: 25, capturePageTimeoutMs: 1000 })
    })
    check(
      Date.now() - started < 1000 && readFileSync(out).equals(valid),
      'CDP timeout falls back cleanly to wc.capturePage()',
    )
    pool.destroyAll()
  }

  // ── 5) win32 visible panel: capturePage() first, stalled CDP never awaited ──
  {
    const { tabId, wc } = freshTab('https://example.com/win32-visible')
    pool.setBoundsTab(tabId, { x: 0, y: 0, width: 800, height: 600 })
    check(pool.isProbeTab(tabId) === false, 'win32 visible test: tab is a real visible-surface tab')
    const out = join(tmp, 'win32-visible.png')
    const valid = makePng(800, 600)
    wc.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') return new Promise(() => {}) // would hang forever
      return {}
    }
    wc.capturePageImpl = () => nativeImageFromPng(valid)
    const started = Date.now()
    await withTimeout(
      host.withDebuggerLock(() => host.cdpScreenshot(out, { platform: 'win32' })),
      1500,
      'win32 visible capturePage-first',
    )
    check(
      Date.now() - started < 1000 && readFileSync(out).equals(valid),
      'win32 visible panel captures via wc.capturePage() first in milliseconds',
    )
    check(
      wc.capturePageCalls.length === 1 && !wc.sends.some((s) => s.method === 'Page.captureScreenshot'),
      'win32 visible panel avoids stalled CDP Page.captureScreenshot entirely',
    )
    pool.destroyAll()
  }

  // ── 6) in-flight clearViewport is awaited before next CDP capture ───────────
  {
    const { tabId, wc } = freshTab('https://example.com/clear-await')
    let releaseClear
    const clearGate = new Promise((resolve) => {
      releaseClear = resolve
    })
    const order = []
    wc.sendCommandImpl = async (method) => {
      if (method === 'Emulation.clearDeviceMetricsOverride') {
        order.push('clear-start')
        await clearGate
        order.push('clear-done')
        return {}
      }
      if (method === 'Page.captureScreenshot') {
        order.push('screenshot')
        return { data: makePng(800, 600).toString('base64') }
      }
      return {}
    }
    await host.withDebuggerLock(async () => undefined) // establishes an emulated probe viewport
    const out = join(tmp, 'clear-await.png')
    host.setBoundsTab(tabId, { x: 0, y: 0, width: 800, height: 600 }) // fires clearViewport unawaited
    setTimeout(() => releaseClear(), 25)
    await host.withDebuggerLock(() =>
      host.cdpScreenshot(out, { platform: 'linux', cdpTimeoutMs: 1000, capturePageTimeoutMs: 1000 }),
    )
    check(
      order.join(',') === 'clear-start,clear-done,screenshot',
      'runLocked/cdpScreenshot awaits the in-flight Emulation.clearDeviceMetricsOverride',
    )
    pool.destroyAll()
  }

  // ── 7) both paths tiny/empty/failing → throw loudly, never write bad PNG ────
  {
    const { wc } = freshTab('https://example.com/all-bad')
    const out = join(tmp, 'all-bad.png')
    wc.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') return { data: makePng(1, 1).toString('base64') }
      return {}
    }
    wc.capturePageImpl = () => nativeImageFromPng(makePng(2, 2))
    await assert.rejects(
      host.withDebuggerLock(() =>
        host.cdpScreenshot(out, { platform: 'linux', cdpTimeoutMs: 1000, capturePageTimeoutMs: 1000 }),
      ),
      /Screenshot capture failed.*2x2/,
      'tiny CDP + tiny capturePage rejects loudly',
    )
    check(!existsSync(out), 'no broken 1x1/2x2 PNG is written when both paths are invalid')
    pool.destroyAll()
  }
  {
    const { wc } = freshTab('https://example.com/all-error')
    const out = join(tmp, 'all-error.png')
    wc.sendCommandImpl = (method) => {
      if (method === 'Page.captureScreenshot') throw new Error('boom-cdp')
      return {}
    }
    wc.capturePageImpl = () => {
      throw new Error('boom-capturePage')
    }
    await assert.rejects(
      host.withDebuggerLock(() =>
        host.cdpScreenshot(out, { platform: 'linux', cdpTimeoutMs: 1000, capturePageTimeoutMs: 1000 }),
      ),
      /Screenshot capture failed.*boom-cdp/,
      'CDP failure + capturePage failure rejects loudly',
    )
    check(!existsSync(out), 'no file is written when both capture paths fail')
    pool.destroyAll()
  }
} finally {
  try {
    pool.destroyAll()
  } catch {
    // ignore teardown issues on failure
  }
  rmSync(tmp, { recursive: true, force: true })
  rmSync(stubDir, { recursive: true, force: true })
}

console.log(`\nbrowserScreenshot.selfcheck: all passed (${n} assertions)`)
