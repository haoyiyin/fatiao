/**
 * Run: node apps/desktop/src/main/browser/browserTabPool.selfcheck.mjs
 *
 * Covers the pure pool helpers AND the navigation verdict: `navigateTab` must NOT
 * treat `ERR_ABORTED` as a failure when the webContents actually landed on a real
 * URL (that mis-classification is what made `openWorkspace` recreate the tab and
 * spin). `electron` is stubbed (registerHooks, same trick as permissions/tray
 * selfchecks) and `WebContentsView` returns a fake webContents we drive.
 *
 * Negative control: run with `FATIAO_NAV_ABORT_NEGCTL=1` — the ERR_ABORTED
 * assertion is inverted, so the gate turns red.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { canCreateTab, pickNextActiveTabId } from './browserTabPoolHelpers.ts'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

// ── pure helpers ──
assert(canCreateTab(0) === true, 'canCreateTab(0) true')
assert(canCreateTab(31) === true, 'canCreateTab(31) true')
assert(canCreateTab(32) === false, 'canCreateTab(32) false')
assert(canCreateTab(8, 8) === false, 'canCreateTab(8, 8) false')

assert(pickNextActiveTabId(['a', 'b', 'c'], 'b', 'b') === 'c', "pickNextActiveTabId(['a','b','c'],'b','b') → 'c'")
assert(pickNextActiveTabId(['a', 'b', 'c'], 'c', 'c') === 'b', "pickNextActiveTabId(['a','b','c'],'c','c') → 'b'")
assert(pickNextActiveTabId(['a', 'b', 'c'], 'a', 'a') === 'b', "pickNextActiveTabId(['a','b','c'],'a','a') → 'b'")
assert(pickNextActiveTabId(['a'], 'a', 'a') === null, "pickNextActiveTabId(['a'],'a','a') → null")
assert(pickNextActiveTabId(['a', 'b'], 'a', 'b') === 'b', "pickNextActiveTabId(['a','b'],'a','b') → 'b'")
assert(pickNextActiveTabId([], 'x', 'x') === null, "pickNextActiveTabId([],'x','x') → null")

// ── electron stub: a WebContentsView holding a controllable fake wc ──────────
// Written to a real temp file (not a `virtual:`/`data:` URL) so it loads under
// both `node` and `node --import tsx` without a loader-quirk fallback.
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-navstub-'))
const STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(
  STUB,
  `
export class WebContentsView {
  constructor() {
    this.webContents = new globalThis.__FakeWc()
    globalThis.__lastFakeWc = this.webContents
  }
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
    this._url = ''
    this._reject = null
    this._destroyed = false
    this._destroyOnReject = false
  }
  loadURL(u) {
    if (this._reject) {
      if (this._destroyOnReject) this._destroyed = true
      const e = this._reject
      return Promise.reject(e)
    }
    this._url = u
    return Promise.resolve()
  }
  isDestroyed() {
    return this._destroyed
  }
  getURL() {
    if (this._destroyed) throw new TypeError('Object has been destroyed')
    return this._url
  }
  on() {}
  close() {}
  setWindowOpenHandler() {}
  get navigationHistory() {
    return { canGoBack: () => false, canGoForward: () => false }
  }
  get debugger() {
    return { isAttached: () => false, attach() {}, detach() {} }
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
const NEGCTL = process.env.FATIAO_NAV_ABORT_NEGCTL === '1'

pool.destroyAll()
const created = pool.createTab('http://localhost:5173/s/a')
assert(created.ok === true, 'createTab returns ok')
const wc = globalThis.__lastFakeWc
assert(wc.getURL() === 'http://localhost:5173/s/a', 'createTab landed on the requested URL')

// clean load → ok
const normal = await pool.navigateTab(created.tabId, 'http://localhost:5173/s/a')
assert(normal.ok === true, 'navigateTab resolves ok for a clean load')

// ERR_ABORTED but the page actually landed → ok (the regression this locks)
wc._url = 'http://localhost:5173/s/b'
wc._reject = Object.assign(new Error("ERR_ABORTED (-3) loading 'http://localhost:5173/s/b'"), { code: -3 })
const aborted = await pool.navigateTab(created.tabId, 'http://localhost:5173/s/b')
assert((aborted.ok === true) !== NEGCTL, 'navigateTab treats ERR_ABORTED with a landed URL as ok')

// ERR_ABORTED landing nowhere → still a failure (other half of the same gate)
wc._url = 'about:blank'
const abortedBlank = await pool.navigateTab(created.tabId, 'http://localhost:5173/s/c')
assert(abortedBlank.ok === false, 'navigateTab fails when an aborted nav landed nowhere')

// real navigation error → failure
wc._reject = Object.assign(new Error('ERR_NAME_NOT_RESOLVED'), { code: -105 })
wc._url = 'http://localhost:5173/s/a'
const real = await pool.navigateTab(created.tabId, 'http://nope.invalid/')
assert(real.ok === false, 'navigateTab fails on a real navigation error')

// destroyed mid-navigation: loadURL rejects while the webContents becomes destroyed;
// getURL() throws TypeError('Object has been destroyed'). navigateTab must resolve
// cleanly to a failure (no uncaught rejection from reading getURL on a dead wc).
wc._url = 'http://localhost:5173/s/d'
wc._reject = Object.assign(new Error("ERR_ABORTED (-3) loading 'http://localhost:5173/s/d'"), { code: -3 })
wc._destroyOnReject = true
const destroyedMidNav = await pool.navigateTab(created.tabId, 'http://localhost:5173/s/d')
assert(destroyedMidNav.ok === false, 'navigateTab resolves failure when wc is destroyed mid-navigation')
assert(destroyedMidNav.message === 'Browser tab closed', 'destroyed wc returns Browser tab closed')
wc._destroyOnReject = false
wc._destroyed = false
wc._reject = null

pool.destroyAll()
console.log('\nbrowserTabPool.selfcheck: all passed')
