// tavern/pack.selfcheck.mjs — structural guards for the controller-shaped pack.
//
// These are the invariants a future edit could break silently:
//   - the manifest stays controller-only (bricks ui+i18n, no tools brick)
//   - the removed in-app integration never comes back (no pi-extension.js / no
//     agent tools / no conversation seats)
//   - the server only ever binds 127.0.0.1
//   - every locale key the config page asks for exists in zh and en, and both
//     languages carry the same key set
//
// Run: node apps/desktop/resources/plugins/tavern/pack.selfcheck.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const read = (rel) => readFileSync(join(PACK_DIR, rel), 'utf8')

let passed = 0
function ok(cond, label) {
  assert.ok(cond, label)
  passed += 1
}

const manifest = JSON.parse(read('plugin.json'))
const options = JSON.parse(read('options.json'))
const locales = JSON.parse(read('locales.json'))

// ── manifest ────────────────────────────────────────────────────────────────

ok(manifest.id === 'tavern', 'manifest id')
ok(manifest.api === 2, 'api 2')
ok(/^\d+\.\d+\.\d+/.test(manifest.version), 'semver version')
ok(Array.isArray(manifest.bricks) && manifest.bricks.includes('ui') && manifest.bricks.includes('i18n'), 'bricks ui+i18n')
ok(!manifest.bricks.includes('tools'), 'no tools brick (no agent tools)')
ok(manifest.pins && manifest.pins['shell.nav.item'] === true, 'nav item pinned')
ok(String(manifest.description).length <= 400, 'zh description <= 400 chars')
ok(String(manifest.descriptionEn).length <= 400, 'en description <= 400 chars')
for (const banned of ['随包', '工坊', 'Steam', 'seed', '打包', 'bundled', 'workshop']) {
  ok(!String(manifest.description).includes(banned), `zh description has no dev copy: ${banned}`)
  ok(!String(manifest.descriptionEn).toLowerCase().includes(banned.toLowerCase()), `en description has no dev copy: ${banned}`)
}

// ── removed integration stays removed ───────────────────────────────────────

// Both the current extension entry name and the legacy `pi-extension.js` one:
// the removed integration must not come back under either.
for (const gone of ['extension.js', 'pi-extension.js', 'agents.js', 'tools.json']) {
  ok(!existsSync(join(PACK_DIR, gone)), `removed file stays removed: ${gone}`)
}
const backendSrc = read('backend.js')
const clientSrc = read('ui/client.js')
ok(!backendSrc.includes('registerTool'), 'backend registers no agent tools')
for (const seat of ['conversation.input.dock', 'conversation.chat.assistant-actions', 'conversation.session.header']) {
  ok(!clientSrc.includes(seat), `no in-session seat: ${seat}`)
}
ok(clientSrc.includes("'shell.main.plugin'") && clientSrc.includes("'plugin.config'"), 'controller seats registered')

// ── server binding ──────────────────────────────────────────────────────────

const serverSrc = read('server.js')
ok(serverSrc.includes("const HOST = '127.0.0.1'"), 'server binds 127.0.0.1')
ok(!serverSrc.includes('0.0.0.0'), 'server never binds 0.0.0.0')
ok(serverSrc.includes('requestAllowed'), 'cross-origin guard present')
ok(serverSrc.includes("'127.0.0.1', 'localhost', '::1'"), 'Host header pinned to loopback (anti DNS-rebinding)')

// ── web assets ──────────────────────────────────────────────────────────────

const html = read('web/index.html')
ok(html.includes('/app.js') && html.includes('/styles.css'), 'index.html references both assets')
for (const file of ['web/index.html', 'web/app.js', 'web/styles.css']) {
  ok(existsSync(join(PACK_DIR, file)), `web asset exists: ${file}`)
}
const appSrc = read('web/app.js')
for (const endpoint of ['/api/state', '/api/cards/import', '/api/chats/', '/api/settings', '/api/worlds', '/api/presets']) {
  ok(appSrc.includes(endpoint), `app.js uses endpoint: ${endpoint}`)
}
// The page must not reach for host-only APIs — it runs in a plain browser.
ok(!appSrc.includes('window.api'), 'web page does not use the host bridge')

// ── service + config contract ───────────────────────────────────────────────

for (const service of ["registerService('status'", "registerService('sync'", "registerService('restart'", "registerService('openExternal'", "registerService('setDataRoot'"]) {
  ok(backendSrc.includes(service), `service registered: ${service}`)
}
ok(backendSrc.includes("'app-ready'") && backendSrc.includes("'before-quit'") && backendSrc.includes("'plugin-disabled'"), 'lifecycle events handled')
ok(backendSrc.includes('return () => stop()'), 'register returns a disposer that stops the server')

const optKeys = options.options.map((o) => o.key)
ok(optKeys.includes('enabled') && optKeys.includes('port'), 'options declare enabled + port')
ok(options.options.every((o) => ['boolean', 'number', 'string', 'password', 'select'].includes(o.type)), 'option types valid')
ok(backendSrc.includes("readJson(join(PACK_DIR, 'config.json')"), 'backend reads its own config.json')

// ── locale parity + config-page keys ────────────────────────────────────────

const zhKeys = Object.keys(locales.zh || {}).sort()
const enKeys = Object.keys(locales.en || {}).sort()
ok(zhKeys.length > 0, 'zh locale present')
ok(JSON.stringify(zhKeys) === JSON.stringify(enKeys), 'zh and en locale key sets match')

const used = new Set()
for (const m of clientSrc.matchAll(/tk\('([a-zA-Z0-9._-]+)'/g)) used.add(m[1])
for (const key of used) {
  ok(zhKeys.includes(key), `locale has zh key: ${key}`)
  ok(enKeys.includes(key), `locale has en key: ${key}`)
}

// ── copy policy: zh → Chinese, everything else → English ────────────────────
// client.js keeps its own zh/en copy (the host t() chain resolves a non-zh/en
// locale through the zh overlay, which would show Chinese to a Japanese user).
// That table must match locales.json exactly, and both surfaces must pick the
// language themselves with an English fallback.

/** Extract the balanced `{...}` literal that follows `marker` (string-aware). */
function extractLiteral(src, marker) {
  const at = src.indexOf(marker)
  if (at < 0) return null
  const start = src.indexOf('{', at + marker.length)
  if (start < 0) return null
  let depth = 0
  let quote = null
  let escaped = false
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i]
    if (quote) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      i = nl < 0 ? src.length : nl
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  return null
}

const stringsLiteral = extractLiteral(clientSrc, 'const STRINGS = ')
ok(stringsLiteral !== null, 'config page declares its zh/en copy table')
const strings = stringsLiteral ? new Function(`return (${stringsLiteral})`)() : null
const normalize = (o) => JSON.stringify(Object.keys(o || {}).sort().map((k) => [k, o[k]]))
ok(strings && normalize(strings.zh) === normalize(locales.zh), 'config page zh copy matches locales.json')
ok(strings && normalize(strings.en) === normalize(locales.en), 'config page en copy matches locales.json')
ok(clientSrc.includes('const uiLang'), 'config page picks the copy language itself')
ok(/\/\^zh\/i\.test/.test(clientSrc), 'config page treats zh locales as Chinese, everything else as English')
ok(/navigator\.languages/.test(appSrc) && /'zh' : 'en'/.test(appSrc), 'web page falls back to English for non-zh browsers')
ok(/get\('lang'\)/.test(appSrc), 'web page honours the ?lang= override')

// The web page's static shell copy: every key the markup asks for must exist in
// the page's own zh/en table, with matching key sets.
const staticLiteral = extractLiteral(appSrc, 'const STATIC = ')
ok(staticLiteral !== null, 'web page declares its static copy table')
const staticDict = staticLiteral ? new Function(`return (${staticLiteral})`)() : null
ok(
  staticDict && Object.keys(staticDict.zh).length > 0 && Object.keys(staticDict.zh).sort().join() === Object.keys(staticDict.en).sort().join(),
  'web page zh/en static copy key sets match',
)
const marker = /data-i18n(?:-ph)?="([a-zA-Z0-9._-]+)"/g
const htmlKeys = new Set()
for (const m of html.matchAll(marker)) htmlKeys.add(m[1])
ok(htmlKeys.size > 0, 'index.html carries data-i18n keys')
for (const key of htmlKeys) {
  ok(staticDict.zh[key] !== undefined, `static copy has zh key: ${key}`)
  ok(staticDict.en[key] !== undefined, `static copy has en key: ${key}`)
}
ok(Object.values(staticDict.zh).every((v) => typeof v === 'string' && v !== ''), 'web page zh copy has no empty strings')
ok(Object.values(staticDict.en).every((v) => typeof v === 'string' && v !== ''), 'web page en copy has no empty strings')
ok(!/<button[^>]*>[\u4e00-\u9fff]/.test(html) && !/<title>[\u4e00-\u9fff]/.test(html), 'index.html carries no hardcoded Chinese copy')

// Behavioural check: render the config page under a few host locales and make
// sure the zh overlay value the host would serve is never shown to a non-zh
// reader, while French/Japanese/German fall back to English.
const stubReact = {
  createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: (v) => ({ current: v }),
}
const stubAntd = { Typography: { Text: 'span' }, Button: 'button', Switch: 'input', InputNumber: 'input' }

function renderConfigPage(locale, hostStrings) {
  const registered = []
  const ctx = {
    slots: { register: (meta, comp) => (registered.push({ meta, comp }), () => {}) },
    t: (key) => (hostStrings && hostStrings[key] !== undefined ? hostStrings[key] : key),
    chrome: { get: () => true },
    config: {},
    settings: { locale },
    host: { call: () => Promise.resolve(null) },
  }
  const factory = new Function('React', 'antd', clientSrc)(stubReact, stubAntd)
  const dispose = factory(ctx)
  const page = registered.find((r) => r.meta.name === 'plugin.config')
  if (!page) throw new Error('client.js registered no plugin.config seat')
  const text = JSON.stringify(page.comp({}))
  if (typeof dispose === 'function') dispose()
  return text
}

const prefixed = (dict) => Object.fromEntries(Object.entries(dict).map(([k, v]) => ['plugin.tavern.' + k, v]))
const zhHost = prefixed(locales.zh)
const enHost = prefixed(locales.en)

const zhPage = renderConfigPage('zh', zhHost)
ok(zhPage.includes('开启酒馆') && !zhPage.includes('Enable Tavern'), 'zh locale renders the Chinese copy')
const enPage = renderConfigPage('en', enHost)
ok(enPage.includes('Enable Tavern') && !enPage.includes('开启酒馆'), 'en locale renders the English copy')
for (const locale of ['ja', 'de', 'fr']) {
  // The host chain would hand back the zh overlay for these locales.
  const page = renderConfigPage(locale, zhHost)
  ok(page.includes('Enable Tavern') && !page.includes('开启酒馆'), `${locale} locale falls back to English, not Chinese`)
}
const barePage = renderConfigPage('ja', null)
ok(barePage.includes('Enable Tavern'), 'missing host strings still render the English copy')

console.log(`tavern pack selfcheck: ${passed} assertions passed (${used.size} config-page keys)`)
