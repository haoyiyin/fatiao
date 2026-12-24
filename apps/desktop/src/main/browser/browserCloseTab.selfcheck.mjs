/**
 * Run: node apps/desktop/src/main/browser/browserCloseTab.selfcheck.mjs
 *
 * Covers issue #152 (`browser.close`): one agent tool that closes a page tab the
 * agent opened, is idempotent, and can never touch the app's own window.
 *
 * Why the legs are split:
 *   - `browserTabPool.ts#destroyTab` already IS the idempotence (unknown tab →
 *     `{ok:true}` no-op) and already picks the next active tab. Those are
 *     BEHAVIOURAL legs here — electron is stubbed (registerHooks, the
 *     browserTabPool.selfcheck.mjs trick) and a fake WebContentsView/webContents
 *     is driven directly, so a pool regression turns them red.
 *   - `browserTools.ts`'s `closeTab` executor is driven for real too (the module
 *     imports fine under the same stub): no-tab → `{closed:false, reason:'no-tab'}`
 *     with zero tabs created, known tab → `{closed:true, tabId, remaining}`,
 *     already-closed / unknown id → `{closed:false, reason:'unknown-tab'}`.
 *   - Source shape is asserted as well, but only for what behaviour cannot see
 *     from outside: the executor must not contain `ensureBrowser(` (closing must
 *     never create a tab) and must contain `lastDomRefs.delete(` (a closed tab's
 *     ref snapshot must not leak for the process lifetime), and it must not reach
 *     a webContents/window close path of its own.
 *
 * Mutation proof (see the lane report). Two overrides exist ONLY so a mutation
 * can be applied to a scratch copy — the default always uses the real files:
 *   FATIAO_CLOSE_POOL_MODULE=/tmp/…/browserTabPool.ts   → pool module under test
 *     (a scratch pool whose `destroyTab` throws on an unknown tab turns the named
 *      assertion `destroyTab(unknown) is a no-op success {ok:true}` RED);
 *   FATIAO_CLOSE_TOOLS_SOURCE=/tmp/…/browserTools.ts    → TEXT read by leg (3)
 *     (behaviour legs (2) still import the real executor; a scratch copy whose
 *      closeTab calls `ensureBrowser()` turns the named assertion
 *      `closeTab source does not contain ensureBrowser(` RED).
 */
import { registerHooks } from 'node:module'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

let passed = 0
function assert(cond, label) {
  if (!cond) {
    console.error(`FAIL: ${label}`)
    process.exit(1)
  }
  passed++
  console.log(`PASS: ${label}`)
}

function assertEqual(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  assert(a === e, `${label} (got ${a}, want ${e})`)
}

// Run a call and turn a THROW into a comparable value, so the mutation proof
// (a pool that throws on an unknown tab) fails the NAMED assertion instead of
// aborting the process with an uncaught error.
function call(fn) {
  try {
    return fn()
  } catch (e) {
    return { threw: e instanceof Error ? e.message : String(e) }
  }
}

// ── electron stub: fake window + fake WebContentsView/webContents ───────────
// Written to a REAL temp file (not `virtual:`/`data:`) so it loads under plain
// `node` without a loader-quirk fallback — same shape as browserTabPool.selfcheck.
const stubDir = mkdtempSync(join(tmpdir(), 'fatiao-closetab-'))
const STUB = join(stubDir, 'electronStub.mjs')
writeFileSync(
  STUB,
  `
export class FakeWindow {
  constructor() {
    this.children = new Set()
    this.destroyed = false
    this.closeCalls = 0
    this.destroyCalls = 0
    this.listeners = new Map()
  }
  get contentView() {
    const self = this
    return {
      addChildView(v) { self.children.add(v) },
      removeChildView(v) { self.children.delete(v) },
    }
  }
  getContentBounds() { return { x: 0, y: 0, width: 800, height: 600 } }
  isDestroyed() { return this.destroyed }
  close() { this.closeCalls++ }
  destroy() { this.destroyCalls++; this.destroyed = true }
  on(ev, cb) {
    if (!this.listeners.has(ev)) this.listeners.set(ev, [])
    this.listeners.get(ev).push(cb)
    return this
  }
}
export class WebContentsView {
  constructor() {
    this.webContents = new globalThis.__FakeWc()
    this.webContents.__view = this
    this._bounds = { x: 0, y: 0, width: 0, height: 0 }
    globalThis.__lastFakeView = this
    globalThis.__lastFakeWc = this.webContents
  }
  getBounds() { return { ...this._bounds } }
  setBounds(r) { this._bounds = { ...r } }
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
    this.closeCalls = 0
  }
  on(ev, cb) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, [])
    this.handlers.get(ev).push(cb)
    return this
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
    this.closeCalls++
  }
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

// Default: the real pool. Override only for the mutation proof (scratch copy).
const poolSpecifier = process.env.FATIAO_CLOSE_POOL_MODULE || './browserTabPool.ts'
const poolUrl = poolSpecifier.startsWith('.')
  ? new URL(poolSpecifier, import.meta.url).href
  : pathToFileURL(poolSpecifier).href
const pool = await import(poolUrl)
const { FakeWindow } = await import(pathToFileURL(STUB).href)

// ════════════════════════════════════════════════════════════════════════════
// (1) pool legs — destroyTab semantics the tool relies on
// ════════════════════════════════════════════════════════════════════════════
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
const wcB = globalThis.__lastFakeWc
const viewB = globalThis.__lastFakeView

// B is active (createTab focuses). Attach it to the window so the child-view
// removal below is observable.
assert(pool.getActiveTabId() === tabB, 'setup: second created tab is the active one')
pool.setBoundsTab(tabB, { x: 0, y: 0, width: 400, height: 300 })
assert(w.children.has(viewB) === true, 'setup: active tab B is attached to the window')

const idsBefore = pool.getTabIds()
assert(idsBefore.length === 2, 'two tabs alive before close')

// ── destroy the ACTIVE tab → the other one becomes active, list shrinks ─────
const destroyRes = call(() => pool.destroyTab(tabB))
assertEqual(destroyRes, { ok: true }, 'destroyTab(active) returns {ok:true}')
assert(pool.getTabIds().length === 1, 'getTabIds() shrinks after destroy (2 → 1)')
assert(pool.getTabIds()[0] === tabA, 'the surviving tab is the other one (A)')
assert(pool.getActiveTabId() === tabA, 'the other tab becomes the active tab')

// ── the closed tab's webContents is closed and its child view removed ──────
assert(wcB.closed === true, "destroyTab calls webContents.close() on the closed tab's wc")
assert(wcB.closeCalls === 1, "closed tab's wc.close() called exactly once")
assert(w.children.has(viewB) === false, 'destroyTab removes the closed tab child view from the window')
assert(wcA.closed === false, 'the surviving tab wc is untouched')
assert(w.destroyed === false && w.closeCalls === 0 && w.destroyCalls === 0,
  'destroyTab never closes/destroys the app window')

// ── idempotence: unknown tab is a no-op success, not an error ──────────────
assertEqual(call(() => pool.destroyTab('nope')), { ok: true }, 'destroyTab(unknown) is a no-op success {ok:true}')
assertEqual(call(() => pool.destroyTab(tabB)), { ok: true }, 'destroyTab(already-closed id) is a no-op success {ok:true}')
assert(pool.getTabIds().length === 1, 'no-op destroys do not touch the surviving tab')
assert(pool.getActiveTabId() === tabA, 'no-op destroys leave the active tab alone')

pool.destroyAll()
assert(pool.getTabIds().length === 0 && pool.getActiveTabId() === null, 'destroyAll empties the pool')

// ════════════════════════════════════════════════════════════════════════════
// (2) executor legs — the real `browser.close` ToolDef + closeTab()
// ════════════════════════════════════════════════════════════════════════════
const toolsUrl = new URL('../tools/browserTools.ts', import.meta.url)
// Shape legs read this path; only the mutation proof points it at a scratch copy.
const toolsSrc = readFileSync(
  process.env.FATIAO_CLOSE_TOOLS_SOURCE || fileURLToPath(toolsUrl),
  'utf8',
)
const tools = await import(toolsUrl.href)

assert(Array.isArray(tools.BROWSER_TOOLS), 'browserTools exports BROWSER_TOOLS')
assert(tools.BROWSER_TOOLS.length === 14, 'BROWSER_TOOLS has 14 defs (12 + browser.close + browser.fillCredential)')
assert(tools.BROWSER_TOOL_NAMES.includes('browser.close'), 'BROWSER_TOOL_NAMES contains browser.close')
const closeDef = tools.BROWSER_TOOLS.find((t) => t.name === 'browser.close')
assert(!!closeDef, 'browser.close ToolDef exists')

// schema shape: only an optional non-empty tabId
assert(closeDef.schema.safeParse({}).success === true, 'browser.close schema accepts {} (tabId optional)')
assert(closeDef.schema.safeParse({ tabId: 'abc' }).success === true, 'browser.close schema accepts {tabId}')
assert(closeDef.schema.safeParse({ tabId: '' }).success === false, 'browser.close schema rejects empty tabId')
// Same zod style as every sibling def (plain z.object): undeclared keys are
// stripped rather than forwarded to the executor.
assertEqual(closeDef.schema.parse({ tabId: 'abc', extra: 1 }), { tabId: 'abc' },
  'browser.close schema strips undeclared properties (plain z.object, sibling style)')

// description must state the two user-facing guarantees (bilingual single string)
assert(/no-op/i.test(closeDef.description) && closeDef.description.includes('already-closed'),
  'browser.close description says an unknown/already-closed tab is a no-op')
assert(closeDef.description.includes('应用窗口') && /app window/i.test(closeDef.description),
  'browser.close description says it never closes the app window (zh + en)')
assert(closeDef.description.includes('当需要关闭 agent 打开的浏览器标签页时使用'),
  'browser.close description carries the zh half (family convention: bilingual one string)')

const host = await import(new URL('./browserViewHost.ts', import.meta.url).href)
const w2 = new FakeWindow()
host.browserViewHost.setGetWindow(() => w2)
host.browserViewHost.destroy()

// ── no target at all ⇒ idempotent success AND no tab is created ────────────
const noTab = await closeDef.fn({})
assertEqual(noTab, { ok: true, value: { closed: false, reason: 'no-tab' } },
  'close with no tabs returns {closed:false, reason:"no-tab"}')
assert(host.browserViewHost.getTabIds().length === 0,
  'close with no tabs does NOT create one (ensureBrowser is never used)')

// ── known tab ⇒ closed:true + tabId + remaining; active follows ────────────
const t1 = host.browserViewHost.createTab('https://example.com/1')
const t2 = host.browserViewHost.createTab('https://example.com/2')
assert(t1.ok === true && t2.ok === true, 'setup: two executor tabs created')
assert(host.browserViewHost.getActiveTabId() === t2.tabId, 'setup: second executor tab is active')

const closedActive = await closeDef.fn({})
assertEqual(closedActive, { ok: true, value: { closed: true, tabId: t2.tabId, remaining: 1 } },
  'close(active) returns {closed:true, tabId, remaining}')
assert(!host.browserViewHost.getTabIds().includes(t2.tabId), 'closed tab id is gone from getTabIds()')
assert(host.browserViewHost.getActiveTabId() === t1.tabId, 'the other tab becomes active after close')

// ── already closed / unknown id ⇒ idempotent success, no error ─────────────
const again = await closeDef.fn({ tabId: t2.tabId })
assertEqual(again, { ok: true, value: { closed: false, reason: 'unknown-tab', tabId: t2.tabId } },
  'close(already-closed id) is an idempotent success {closed:false, reason:"unknown-tab"}')
const unknown = await closeDef.fn({ tabId: 'definitely-not-a-tab' })
assertEqual(unknown, { ok: true, value: { closed: false, reason: 'unknown-tab', tabId: 'definitely-not-a-tab' } },
  'close(unknown id) is an idempotent success {closed:false, reason:"unknown-tab"}')
assert(host.browserViewHost.getTabIds().length === 1, 'no-op closes leave the remaining tab alive')

// ── explicit tabId closes THAT tab, and closing the last tab empties ───────
const closedExplicit = await closeDef.fn({ tabId: t1.tabId })
assertEqual(closedExplicit, { ok: true, value: { closed: true, tabId: t1.tabId, remaining: 0 } },
  'close({tabId}) closes the named tab and reports remaining:0')
assertEqual(await closeDef.fn({}), { ok: true, value: { closed: false, reason: 'no-tab' } },
  'close after the pool emptied is still an idempotent no-op success')

// ── the app window was never a target ─────────────────────────────────────
assert(w2.destroyed === false && w2.closeCalls === 0 && w2.destroyCalls === 0,
  'no close path ever closes/destroys the app window')

// ════════════════════════════════════════════════════════════════════════════
// (3) source-shape legs — what behaviour cannot see from outside
// ════════════════════════════════════════════════════════════════════════════
// Balanced-brace extraction of `async function closeTab(...) { ... }`.
function extractAsyncFn(src, name) {
  const marker = `async function ${name}`
  const start = src.indexOf(marker)
  assert(start >= 0, `source contains async function ${name}`)
  const brace = src.indexOf('{', src.indexOf(')', start))
  let depth = 0
  for (let i = brace; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      if (--depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced function ${name}`)
}

const closeBody = extractAsyncFn(toolsSrc, 'closeTab')
assert(!closeBody.includes('ensureBrowser('),
  'closeTab source does not contain ensureBrowser( — closing never creates a tab')
assert(closeBody.includes('lastDomRefs.delete('),
  'closeTab source contains lastDomRefs.delete( — a closed tab cannot leak its ref snapshot')
assert(closeBody.split('lastDomRefs.delete(').length - 1 >= 2,
  'closeTab drops the ref snapshot on BOTH the unknown-tab and the known-tab path')
assert(closeBody.includes('browserViewHost.getActiveTabId()'),
  'closeTab resolves the default target from browserViewHost.getActiveTabId()')
assert(closeBody.includes('browserViewHost.destroyTab('),
  "closeTab closes through browserViewHost.destroyTab (the pool's only close path)")
assert(!/\bwebContents\b/.test(closeBody) && !/\.close\(/.test(closeBody) && !/\.destroy\(/.test(closeBody),
  'closeTab introduces no other close path (no webContents.close / view.destroy)')
assert(!/BrowserWindow|getAllWindows|app\.quit/.test(closeBody),
  'closeTab touches no window/app surface')

// the def block itself: desktop target, risk stays at the pack declaration layer
const defAt = toolsSrc.indexOf("name: 'browser.close'")
assert(defAt > 0, "browserTools.ts declares name: 'browser.close'")
assert(toolsSrc.slice(defAt, defAt + 2000).includes('schema: CloseSchema') === true,
  'browser.close carries CloseSchema')
assert(/const CloseSchema = z\.object\(\{\s*tabId: z\.string\(\)\.min\(1\)\.optional\(\),?\s*\}\)/.test(toolsSrc),
  'CloseSchema is { tabId: string.min(1).optional() }')

console.log(`\nbrowserCloseTab.selfcheck: ${passed} passed, 0 failed`)
