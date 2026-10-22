#!/usr/bin/env node
/**
 * web pack fetch-error copy — ARM-B-web-01.
 *
 * Run: node apps/desktop/resources/plugins/web/fetchError.selfcheck.mjs
 *
 * Why this exists: when the connection dropped, web.fetch returned
 * `{ ok:false, message:'fetch failed' }` (measured: undici's wrapper text, with
 * the real reason buried in `cause.code`) and the model then repeated the literal
 * "fetch failed" to the user. That names neither the site that failed nor
 * anything to act on, and it is not translatable. The fix is an exported
 * formatter that puts the request host and the cause code into the pack's own
 * locales.json sentence (`fetchFailed` / `fetchTimeout`, zh + en), used by every
 * network catch in backend.js.
 *
 * This file pins: the formatter's output (both locales, both codes), the cause
 * extraction precedence and its refusal to smuggle raw text, the catalogue
 * parity the host's pluginLocales.ts validator enforces, the locale resolution
 * chain (`<dataRoot>/ui-locale` → FATIAO_UI_LOCALE → zh), the wiring at all four
 * catch sites, and one end-to-end call through the REGISTERED web.fetch handler
 * with `globalThis.fetch` stubbed to fail — the exact defect, with no network.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  causeCodeOf,
  describeFetchFailure,
  normalizePackLocale,
  packCopyText,
  register,
  requestHost,
  resolvePackLocale,
} from './backend.js'

const here = dirname(fileURLToPath(import.meta.url))
const backendSource = readFileSync(join(here, 'backend.js'), 'utf8')
const locales = JSON.parse(readFileSync(join(here, 'locales.json'), 'utf-8'))

let checks = 0
let failed = 0
function check(cond, label) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const CJK = /[\u4e00-\u9fff]/
const RAW_TRANSPORT = /fetch failed|terminated|socket hang up|ECONNREFUSED:|TypeError/i

/** The measured defect shape: undici wraps the real reason in `cause.code`. */
function undiciFailure(code = 'ECONNREFUSED') {
  const err = new TypeError('fetch failed')
  err.cause = { code, name: 'Error', message: 'connect ECONNREFUSED 93.184.216.34:443' }
  return err
}

// ── 1. the envelope carries the host + cause, in the UI's own language ──────
{
  const zh = describeFetchFailure(undiciFailure(), 'https://example.com/a/b?q=1', { locale: 'zh' })
  const en = describeFetchFailure(undiciFailure(), 'https://example.com/a/b?q=1', { locale: 'en' })

  check(zh.fatiaoCode === 'E_FETCH_NETWORK', 'network failure keeps E_FETCH_NETWORK')
  check(en.fatiaoCode === 'E_FETCH_NETWORK', 'network failure keeps E_FETCH_NETWORK (en)')
  check(zh.message.includes('example.com'), 'zh message names the request host')
  check(en.message.includes('example.com'), 'en message names the request host')
  check(zh.message.includes('ECONNREFUSED'), 'zh message carries the cause code from err.cause.code')
  check(en.message.includes('ECONNREFUSED'), 'en message carries the cause code from err.cause.code')
  check(CJK.test(zh.message) && !CJK.test(en.message), 'the two sentences really localize (zh CJK, en none)')
  check(!RAW_TRANSPORT.test(zh.message), 'zh message never contains the raw transport string')
  check(!RAW_TRANSPORT.test(en.message), 'en message never contains the raw transport string')
  check(zh.message !== locales.zh.fetchFailed, 'placeholders were substituted in zh, not left as {host}/{code}')
  check(en.message !== locales.en.fetchFailed, 'placeholders were substituted in en')
  check(!/[{}]/.test(zh.message) && !/[{}]/.test(en.message), 'no unsubstituted placeholder braces survive')
  check(zh.message === packCopyText('fetchFailed', { host: 'example.com', code: 'ECONNREFUSED' }, 'zh'), 'zh text is the shipped locales.json entry')

  const timeoutZh = describeFetchFailure(new DOMException('The operation was aborted', 'TimeoutError'), 'https://slow.example.org:8443/x', { locale: 'zh', kind: 'timeout' })
  const timeoutEn = describeFetchFailure(new DOMException('The operation was aborted', 'TimeoutError'), 'https://slow.example.org:8443/x', { locale: 'en', kind: 'timeout' })
  check(timeoutZh.fatiaoCode === 'E_FETCH_TIMEOUT', 'our own abort on timeout stays E_FETCH_TIMEOUT')
  check(timeoutEn.fatiaoCode === 'E_FETCH_TIMEOUT', 'our own abort on timeout stays E_FETCH_TIMEOUT (en)')
  check(timeoutZh.message.includes('slow.example.org:8443'), 'timeout message names host AND port')
  check(timeoutZh.message !== zh.message && timeoutEn.message !== en.message, 'timeout copy is distinct from the connect-failure copy')
  check(timeoutZh.message.includes('TimeoutError'), 'timeout cause token is carried through')
}

// ── 2. cause extraction: precedence, and no raw text smuggling ──────────────
{
  check(causeCodeOf(undiciFailure('ENOTFOUND')) === 'ENOTFOUND', 'cause.code wins')
  check(causeCodeOf({ cause: { name: 'HeadersTimeoutError' } }) === 'HeadersTimeoutError', 'cause.name is the second choice')
  check(causeCodeOf({ code: 'ECONNRESET' }) === 'ECONNRESET', 'err.code is used when there is no cause')
  check(causeCodeOf(new TypeError('fetch failed')) === 'TypeError', 'err.name is the last real choice')
  check(causeCodeOf(null) === 'UNKNOWN' && causeCodeOf(undefined) === 'UNKNOWN', 'a missing error still yields a token, never a crash')
  check(causeCodeOf({ cause: { code: 'a'.repeat(41) } }) !== 'a'.repeat(41), 'an over-long code is refused (not echoed)')
  check(causeCodeOf({ cause: { code: 'connect ECONNREFUSED 1.2.3.4:443' } }) !== 'connect ECONNREFUSED 1.2.3.4:443', 'a spaced raw message is refused as a code')
  const smuggled = describeFetchFailure({ cause: { code: 'x\ny' }, message: 'boom at /app/main.js:1:1' }, 'https://a.example/', { locale: 'en' })
  check(!/boom|\/app\/main\.js/.test(smuggled.message), 'a stack-bearing message never reaches the sentence')
  check(requestHost('not a url') === 'not a url', 'a non-URL input is echoed instead of crashing')
  check(requestHost(undefined) === 'unknown host', 'a missing url yields a stable token')
  check(requestHost('https://Example.COM:8443/x') === 'example.com:8443', 'the host (with port, URL-normalized) is taken from the parsed URL')
}

// ── 3. the catalogue the host will validate ─────────────────────────────────
{
  check(JSON.stringify(Object.keys(locales).sort()) === JSON.stringify(['en', 'zh']), 'locales.json ships exactly zh and en')
  const zhKeys = Object.keys(locales.zh).sort()
  check(JSON.stringify(zhKeys) === JSON.stringify(Object.keys(locales.en).sort()), 'zh and en carry the same key set (no half-translated pack)')
  for (const key of ['fetchFailed', 'fetchTimeout']) {
    check(zhKeys.includes(key), `locales.json declares ${key}`)
  }
  check(zhKeys.length <= 2000, 'entry count stays inside pluginLocales MAX_ENTRIES_PER_LOCALE')
  for (const [lang, table] of Object.entries(locales)) {
    for (const [key, value] of Object.entries(table)) {
      check(typeof value === 'string' && value.length > 0 && value.length <= 2000, `${lang}.${key} is a non-empty string ≤2000 chars`)
      check(key.length <= 100, `${lang}.${key} key is ≤100 chars`)
    }
    check(
      Object.values(table).every((v) => typeof v === 'string' && v.trim() === v),
      `${lang} values carry no leading/trailing whitespace`,
    )
  }
  check(!CJK.test(locales.en.fetchFailed), 'en fetchFailed has no CJK')
  check(CJK.test(locales.zh.fetchFailed), 'zh fetchFailed is Chinese')
  for (const key of ['fetchFailed', 'fetchTimeout']) {
    for (const lang of ['zh', 'en']) {
      check(locales[lang][key].includes('{host}'), `${lang}.${key} tells the user which host failed`)
      check(locales[lang][key].includes('{code}'), `${lang}.${key} carries the cause token`)
    }
  }
  check(packCopyText('no.such.key', undefined, 'zh') === 'no.such.key', 'a missing key resolves to the key, never to undefined')
  check(packCopyText('fetchFailed', { host: 'h.example', code: 'ENOTFOUND' }, 'fr') === packCopyText('fetchFailed', { host: 'h.example', code: 'ENOTFOUND' }, 'en'), 'an unsupported locale falls back to en')
  check(normalizePackLocale('zh-Hant') === 'zh' && normalizePackLocale('zh') === 'zh', 'zh* maps to the zh table')
  check(normalizePackLocale('ja') === 'en' && normalizePackLocale('') === null, 'anything else non-empty maps to en; empty maps to null')
}

// ── 4. locale resolution: <dataRoot>/ui-locale → env → zh ──────────────────
{
  const dir = mkdtempSync(join(tmpdir(), 'fatiao-web-fetch-error-'))
  const savedRoot = process.env.FATIAO_DATA_ROOT
  const savedLocale = process.env.FATIAO_UI_LOCALE
  try {
    const root = join(dir, 'data')
    mkdirSync(root, { recursive: true })
    process.env.FATIAO_DATA_ROOT = root
    delete process.env.FATIAO_UI_LOCALE
    check(resolvePackLocale() === 'zh', 'no ui-locale file and no env → zh default')
    writeFileSync(join(root, 'ui-locale'), 'en\n', 'utf-8')
    check(resolvePackLocale() === 'en', 'the ui-locale file the host writes wins')
    process.env.FATIAO_UI_LOCALE = 'zh'
    check(resolvePackLocale() === 'en', 'the file beats a stale env value')
    rmSync(join(root, 'ui-locale'))
    check(resolvePackLocale() === 'zh', 'env is used when the file is absent')
    process.env.FATIAO_UI_LOCALE = 'en'
    check(resolvePackLocale() === 'en', 'env is honoured when the file is absent')
    const relative = describeFetchFailure(undiciFailure(), 'https://example.com/', {})
    check(relative.message === locales.en.fetchFailed.replace('{host}', 'example.com').replace('{code}', 'ECONNREFUSED'), 'the default locale resolution reaches the formatter (no explicit locale)')
    writeFileSync(join(root, 'ui-locale'), 'zh-Hant', 'utf-8')
    check(resolvePackLocale() === 'zh', 'a zh-hant UI resolves to the zh table')
  } finally {
    if (savedRoot === undefined) delete process.env.FATIAO_DATA_ROOT
    else process.env.FATIAO_DATA_ROOT = savedRoot
    if (savedLocale === undefined) delete process.env.FATIAO_UI_LOCALE
    else process.env.FATIAO_UI_LOCALE = savedLocale
    rmSync(dir, { recursive: true, force: true })
  }
}

// ── 5. every network catch in the pack goes through the formatter ──────────
{
  const body = (startMarker, endMarker) => {
    const start = backendSource.indexOf(startMarker)
    assert.ok(start >= 0, `backend.js must still contain ${startMarker}`)
    const end = backendSource.indexOf(endMarker, start)
    assert.ok(end > start, `could not delimit ${startMarker}`)
    return backendSource.slice(start, end)
  }

  const redirects = body('async function fetchWithRedirects(', 'function backoffMs(')
  check(redirects.includes('throw describeFetchFailure(err, currentUrl.href, { kind })'), 'fetchWithRedirects catch throws the formatted envelope')
  check(!/const msg = err instanceof Error \? err\.message/.test(redirects), 'fetchWithRedirects no longer passes err.message through')

  const retry = body('async function fetchWithRetry(', 'function looksBlocked(')
  check(retry.includes('throw describeFetchFailure(null, url.href, { kind: \'network\' })'), 'the exhausted-retries fallback names the host too')
  check(!retry.includes("message: 'Fetch failed'"), 'the bare `Fetch failed` fallback is gone')

  const fetchHtmlFn = body('async function fetchHtml(', 'function parseEngineHtml(')
  check(fetchHtmlFn.includes('throw describeFetchFailure(err, url, { kind })'), 'the search engine fetchHtml catch is formatted as well')
  check(!/const msg = err instanceof Error \? err\.message/.test(fetchHtmlFn), 'fetchHtml no longer passes err.message through')

  const webFetch = body('const webFetchFn = async (args) => {', '// ── web.search tool')
  check(webFetch.includes('...describeFetchFailure(err, safe.url.href, { kind: \'network\' })'), 'the web.fetch catch-all is formatted')
  check(/if \(err && typeof err === 'object' && 'fatiaoCode' in err\)/.test(webFetch), 'a coded error from a lower layer still passes through untouched')
}

// ── 6. end to end: the registered web.fetch handler on a dead connection ───
{
  const tools = new Map()
  register({ require: () => { throw new Error('host require not expected in this fixture') }, registerTool: (name, fn) => tools.set(name, fn) })
  const webFetch = tools.get('web.fetch')
  check(typeof webFetch === 'function', 'register() still exposes web.fetch')

  const savedFetch = globalThis.fetch
  const savedLocale = process.env.FATIAO_UI_LOCALE
  const savedRoot = process.env.FATIAO_DATA_ROOT
  try {
    delete process.env.FATIAO_DATA_ROOT
    process.env.FATIAO_UI_LOCALE = 'en'
    let calls = 0
    // A public IP literal keeps DNS out of the picture, so the fixture is
    // hermetic; the stub fails the way undici does on a refused connection.
    globalThis.fetch = async () => {
      calls++
      throw undiciFailure('ECONNREFUSED')
    }
    const result = await webFetch({ url: 'https://1.1.1.1/', timeoutMs: 1000 })
    check(calls === 3, `the pack still retries a network failure 3 times (got ${calls})`)
    check(result.ok === false, 'the tool result is a failure envelope')
    check(result.fatiaoCode === 'E_FETCH_NETWORK', 'the failure envelope keeps E_FETCH_NETWORK')
    check(result.message.includes('1.1.1.1'), 'the user-visible message names the host that failed')
    check(result.message.includes('ECONNREFUSED'), 'the user-visible message names the cause')
    check(result.message !== 'fetch failed' && !/^fetch failed$/i.test(result.message), 'the message is no longer the bare "fetch failed"')
    check(result.message === locales.en.fetchFailed.replace('{host}', '1.1.1.1').replace('{code}', 'ECONNREFUSED'), 'the shipped en catalogue sentence is what the model receives')
  } finally {
    globalThis.fetch = savedFetch
    if (savedLocale === undefined) delete process.env.FATIAO_UI_LOCALE
    else process.env.FATIAO_UI_LOCALE = savedLocale
    if (savedRoot !== undefined) process.env.FATIAO_DATA_ROOT = savedRoot
  }
}

console.log(`\nfetchError.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`fetchError.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('fetchError.selfcheck: ALL PASSED')
