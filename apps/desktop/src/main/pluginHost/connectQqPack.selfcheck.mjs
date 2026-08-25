#!/usr/bin/env node
/**
 * pluginHost/connectQqPack selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/connectQqPack.selfcheck.mjs [packDir]
 *
 * Plain-node selfcheck (no deps, no TS imports). Verifies the `connect-qq`
 * user-level plugin pack manifest + i18n against the strict host schema.
 * Reads the pack dir from argv[2], defaulting to
 * $APPDATA/Fatiao/agent/plugins/connect-qq. Exits 1 on first failure.
 *
 * Part 1 (this file) covers plugin.json + locales.json. Part 2+ (client.js
 * checks) will be appended by a later worker.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const packDir =
  process.argv[2] ||
  join(process.env.APPDATA, 'Fatiao', 'agent', 'plugins', 'connect-qq')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const TOP_KEYS = new Set([
  'id', 'name', 'nameEn', 'version', 'api', 'bricks', 'permissions',
])
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
const VERSION_RE = /^\d+\.\d+\.\d+$/
const LOCALE_RE = /^[a-z]{2}$/

function readJson(relPath) {
  return JSON.parse(readFileSync(join(packDir, relPath), 'utf8'))
}

try {
  // ── plugin.json ──
  const manifest = readJson('plugin.json')
  check('plugin.json parses', !!manifest)

  check("plugin.json id === 'connect-qq'", manifest.id === 'connect-qq')
  check('plugin.json id matches slug regex', ID_RE.test(manifest.id))
  check('plugin.json api === 2', manifest.api === 2)
  check('plugin.json version matches semver regex', VERSION_RE.test(manifest.version))
  check('plugin.json name length ≤ 80', typeof manifest.name === 'string' && manifest.name.length <= 80)
  check('plugin.json nameEn is non-empty string',
    typeof manifest.nameEn === 'string' && manifest.nameEn.length > 0)

  check("plugin.json bricks exactly ['ui','i18n']",
    JSON.stringify(manifest.bricks) === JSON.stringify(['ui', 'i18n']))

  check("plugin.json permissions = ['net.https']",
    JSON.stringify(manifest.permissions) === JSON.stringify(['net.https']))

  // strict-schema mirror: top-level keys ⊆ allowed set (no description/pins/capabilities)
  check('plugin.json top-level keys ⊆ allowed schema',
    Object.keys(manifest).every((k) => TOP_KEYS.has(k)))
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (plugin.json) — ${e?.message ?? e}`)
}

try {
  // ── locales.json ──
  const locales = readJson('locales.json')
  check('locales.json parses', !!locales)

  const zhKeys = Object.keys(locales.zh ?? {}).sort()
  const enKeys = Object.keys(locales.en ?? {}).sort()
  check('locales.json zh and en key sets identical (sorted compare)',
    JSON.stringify(zhKeys) === JSON.stringify(enKeys))

  check('locales.json locale count ≥ 30', zhKeys.length >= 30)

  check('locales.json every value is non-empty string',
    ['zh', 'en'].every((loc) =>
      Object.values(locales[loc] ?? {}).every((v) => typeof v === 'string' && v.length > 0)))

  check('locales.json locale keys match /^[a-z]{2}$/',
    Object.keys(locales).every((k) => LOCALE_RE.test(k)))
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (locales.json) — ${e?.message ?? e}`)
}

// --- part 2: client.js checks ---
try {
  const clientPath = join(packDir, 'ui', 'client.js')
  let code = ''
  try {
    code = readFileSync(clientPath, 'utf8')
    check('client.js exists at ui/client.js', true)
  } catch (e) {
    check('client.js exists at ui/client.js', false)
    throw e
  }

  // (a) static bans
  check('client.js no top-level import statement', !/^\s*import\s+/m.test(code))
  check('client.js no export statement', !/^\s*export\b/m.test(code))
  check('client.js no require()', !/\brequire\s*\(/.test(code))
  check('client.js no JSX token', !/\bJSX\b/.test(code))
  check('client.js no line starting with <', !code.split('\n').some((l) => /^\s*</.test(l)))
  check('client.js body returns (ctx) => { ... }', /\breturn\s*\(\s*ctx\s*\)\s*=>/.test(code))

  // (b) constructability — mirror voiceInputPack part 2 (React/antd/console stubs)
  const ReactStub = { useState: (s) => [s, () => {}], createElement: () => ({}), Fragment: null }
  const AntdStub = { Button: () => null, message: { error: () => {} } }
  const StylesStub = { insert: () => {} }
  const noop = () => {}
  const hostStub = { call: noop }
  const harnessStub = {}
  const requireStub = noop
  const processStub = {}
  const BufferStub = {}
  const fetchStub = () => Promise.resolve()
  const fatiaoParamStub = {}

  let factory = null
  let constructErr = null
  try {
    factory = new Function(
      'React', 'antd', 'console', 'styles', 'host', 'harness', 'require',
      'process', 'Buffer', 'fatiao', 'fetch', 'setTimeout', 'setInterval',
      'clearTimeout', 'clearInterval',
      'return (()=>{\n' + code + '\n})()',
    )
  } catch (e) {
    constructErr = e
  }
  check('client.js constructs without SyntaxError', constructErr === null)
  if (constructErr) throw constructErr

  const ctx = {
    slots: { register: () => () => {} },
    t: (k) => k,
    assets: {
      readCache: async () => ({ ok: false, fatiaoCode: 'E_PLUGIN_ASSET_NOT_FOUND' }),
      writeCache: async () => ({ ok: true, value: 1 }),
    },
    net: { fetch: async () => ({ ok: false }) },
    settings: { locale: 'zh' },
  }

  let inner = null
  let applyErr = null
  try {
    inner = factory(
      ReactStub, AntdStub, console, StylesStub, hostStub, harnessStub, requireStub,
      processStub, BufferStub, fatiaoParamStub, fetchStub, noop, noop, noop, noop,
    )
  } catch (e) {
    applyErr = e
  }
  check('client.js factory returns a function', typeof inner === 'function')
  check('client.js apply() did not throw', applyErr === null)

  let disposer = null
  if (typeof inner === 'function') {
    try { disposer = inner(ctx) }
    catch (e) { applyErr = e }
  }
  check('client.js returned disposer is a function', typeof disposer === 'function')

  // (c) gateway / protocol static contract
  check("client.js GW url 'ws://127.0.0.1:18789'", code.includes('ws://127.0.0.1:18789'))
  check("client.js send method literal 'method:\'send\''",
    code.includes("method:'send'") || code.includes('method:"send"'))
  check("client.js qqbot:c2c: prefix", code.includes('qqbot:c2c:'))
  check("client.js 'sessions.messages.subscribe' present", code.includes('sessions.messages.subscribe'))
  check("client.js 'channels.status' present", code.includes('channels.status'))
  check("client.js 'session.' cache prefix", code.includes('session.'))
  check('client.js references gatewayWsConnectInfo', code.includes('gatewayWsConnectInfo'))
  check('client.js disposer sets disposed = true', /disposed\s*=\s*true/.test(code))
  check('client.js reconnect backoff cap 30000', code.includes('30000'))

  const mChunk = code.match(/MAX_CHUNK\s*=\s*(\d+)/)
  check('client.js MAX_CHUNK constant ≤ 4000', mChunk && Number(mChunk[1]) <= 4000)
  check('client.js FLUSH_MS === 800', /FLUSH_MS\s*=\s*800\b/.test(code))
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (part 2) — ${e?.message ?? e}`)
}

// --- part 3: embedded QR encoder (qr-encoder block) ---
try {
  const clientPath = join(packDir, 'ui', 'client.js')
  const code = readFileSync(clientPath, 'utf8')

  const open = code.indexOf('// <qr-encoder>')
  const close = code.indexOf('// </qr-encoder>')
  check('client.js has <qr-encoder> marker', open !== -1)
  check('client.js has </qr-encoder> marker', close !== -1)
  check('client.js qr-encoder markers ordered', open !== -1 && close > open)

  const extracted = code.slice(open + '// <qr-encoder>'.length, close).trim()
  check('client.js qr-encoder block non-empty', extracted.length > 100)

  let qrEncode = null
  let buildErr = null
  try {
    qrEncode = new Function('return (function(){' + extracted + '\nreturn qrEncode;})()')()
  } catch (e) {
    buildErr = e
  }
  check('client.js qr-encoder builds qrEncode without error', buildErr === null)
  if (buildErr) throw buildErr
  check('client.js qrEncode is a function', typeof qrEncode === 'function')

  const res = qrEncode('https://q.qq.com/test')
  const size = res.size
  check('client.js qrEncode size >= 21', size >= 21)
  check('client.js qrEncode matrix is 2D size x size',
    Array.isArray(res.matrix) && res.matrix.length === size &&
    res.matrix.every((row) => Array.isArray(row) && row.length === size))
  check('client.js qrEncode matrix cells are booleans',
    res.matrix.every((row) => row.every((c) => typeof c === 'boolean')))
  const corner = (r, c) => res.matrix[r][c] === true
  check('client.js qrEncode finder top-left corner dark', corner(0, 0))
  check('client.js qrEncode finder top-right corner dark', corner(0, size - 7))
  check('client.js qrEncode finder bottom-left corner dark', corner(size - 7, 0))
  const total = size * size
  const dark = res.matrix.reduce((a, row) => a + row.filter(Boolean).length, 0)
  const ratio = (100 * dark) / total
  check('client.js qrEncode dark ratio 30-70%', ratio >= 30 && ratio <= 70)
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (part 3) — ${e?.message ?? e}`)
}

// --- part 4: S4b pairing + config UI static asserts ---
try {
  const clientPath = join(packDir, 'ui', 'client.js')
  const code = readFileSync(clientPath, 'utf8')

  check("client.js references 'create_bind_task'", code.includes('create_bind_task'))
  check("client.js references 'poll_bind_result'", code.includes('poll_bind_result'))
  check("client.js references 'AES-GCM'", code.includes('AES-GCM'))
  check("client.js references crypto.subtle (WebCrypto)", code.includes('crypto.subtle'))
  check("client.js references gatewayConfigSet", code.includes('gatewayConfigSet'))
  check("client.js references gatewayClearConfig", code.includes('gatewayClearConfig'))
  check("client.js writes PAIR cache key ('pair' via writeCache)", code.includes('writeCache(') && code.includes('PAIR_CACHE_KEY'))
  check("client.js reads PAIR cache key ('pair' via readCache)", code.includes('readCache(') && code.includes('PAIR_CACHE_KEY'))
  check("client.js poll interval is 2000ms", /setInterval\(\s*[\s\S]*?,\s*2000\s*\)/.test(code))
  check("client.js caps poll at 90 iterations", code.includes('i >= 90') || code.includes('i < 90'))
  check("client.js registers slot name:'plugin.config'", code.includes("name: 'plugin.config'"))
  check("client.js registers slot id:'connect-qq'", code.includes("id: 'connect-qq'"))
  check("client.js netJson helper present", /const\s+netJson\s*=/.test(code))
  check("client.js drawQr uses qrEncode closure", code.includes('drawQr') && code.includes('qrEncode('))
  check("client.js references pair.countdown i18n key", code.includes("t('plugin.connect-qq.pair.countdown')"))
  check("client.js references pair.expired i18n key", code.includes("t('plugin.connect-qq.pair.expired')"))
  check("client.js references pair.confirmed i18n key", code.includes("t('plugin.connect-qq.pair.confirmed')"))
  check("client.js references error.connectFailed i18n key", code.includes("t('plugin.connect-qq.error.connectFailed')"))
  check('client.js disposer clears poll timer (clearInterval on pairPollTimer)', /pairPollTimer/.test(code) && /clearInterval\(\s*pairPollTimer/.test(code))
  check('client.js registerConfig call is UNGATED (no chromeGate)', code.includes('registerConfig()') && !code.includes('chromeGate'))
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (part 4) — ${e?.message ?? e}`)
}

// --- part 5: S5 bidirectional file/media handling static asserts ---
try {
  const clientPath = join(packDir, 'ui', 'client.js')
  const code = readFileSync(clientPath, 'utf8')

  // RECEIVE: attachments ingested via sessionIngestFiles
  check('client.js sessionIngestFiles call present', code.includes('sessionIngestFiles({ sessionId, files:'))
  check('client.js sessionIngestFiles files use bytes field', code.includes('bytes'))

  // RECEIVE: attachment download routed through pluginsNetFetch (no raw fetch)
  check('client.js pluginsNetFetch used for attachment download',
    code.includes('pluginsNetFetch({ url, init: {} })') || code.includes('pluginsNetFetch({url, init: {}}') || /pluginsNetFetch\(\{\s*url/.test(code))

  // size-cap constants present: 20 / 30 / 100 MB
  check('client.js image size cap 20MB (20 * 1024 * 1024)', code.includes('20 * 1024 * 1024'))
  check('client.js video size cap 30MB (30 * 1024 * 1024)', code.includes('30 * 1024 * 1024'))
  check('client.js file size cap 100MB (100 * 1024 * 1024)', code.includes('100 * 1024 * 1024'))

  // SEND: mediaUrls param present in a send call
  check("client.js 'mediaUrls' param present in a send call", code.includes('mediaUrls:'))

  // SEND: artifact:created subscription + handling
  check("client.js 'artifact:created' string present", code.includes('artifact:created'))
  check('client.js subscribes artifact:created via pluginSubscribe',
    code.includes("events: ['artifact:created', 'agent:done']") || code.includes('\'artifact:created\''))

  // error i18n keys referenced
  check("client.js references error.fileTooLarge", code.includes("t('error.fileTooLarge')"))
  check("client.js references error.mediaFetchFailed", code.includes("t('error.mediaFetchFailed')"))

  // no direct fetch() to non-https URLs — the plugin must route through pluginsNetFetch.
  // The only fetch() usage should be absent (netJson routes through pluginsNetFetch).
  const fetchMatches = [...code.matchAll(/\bfetch\s*\(/g)]
  check('client.js has no direct fetch() calls', fetchMatches.length === 0)

  // https guard on attachment url
  check('client.js guards attachment url with https://', code.includes("url.startsWith('https://')"))
} catch (e) {
  failed++
  console.log(`FAIL  unexpected error (part 5) — ${e?.message ?? e}`)
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
