#!/usr/bin/env node
// Plain-node selfcheck: a non-existent file.search `path` is an error naming
// the path, not a misleading total:0. A valid directory stays empty (no error).
//
// Issue #153: that error sentence was a hardcoded Chinese literal, so an English
// UI got Chinese back through the model. The sentence now comes from this pack's
// locales.json, selected by the UI locale (`<dataRoot>/ui-locale` → env → zh).
// The original Chinese assertion stays byte-for-byte; the locale legs below pin
// the English twin and the documented zh fallback.
//
// Run: node apps/desktop/resources/plugins/file/fileSearchMissingPath.selfcheck.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mod = await import(fileURLToPath(new URL('./backend.js', import.meta.url)))
const here = dirname(fileURLToPath(import.meta.url))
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

const root = mkdtempSync(join(tmpdir(), 'file-search-path-'))
const savedRoot = process.env.FATIAO_DATA_ROOT
const savedLocale = process.env.FATIAO_UI_LOCALE
try {
  mkdirSync(join(root, 'existing'), { recursive: true })
  delete process.env.FATIAO_UI_LOCALE
  process.env.FATIAO_DATA_ROOT = root

  // ── the original assertions (unchanged) ──
  const missing = mod.searchPathError('does-not-exist')
  assert.equal(missing, '路径不存在: does-not-exist')
  assert.equal(mod.searchPathError(join(root, 'existing')), '')
  assert.equal(mod.searchPathError('existing'), '')
  assert.equal(mod.searchPathError(''), '')
  console.log('PASS: file.search distinguishes a missing path from a valid empty path')
  checks++

  // ── catalogue shape the host validates (pluginLocales.ts: zh/en strings) ──
  check(JSON.stringify(Object.keys(locales).sort()) === JSON.stringify(['en', 'zh']), 'locales.json ships exactly zh and en')
  check(
    JSON.stringify(Object.keys(locales.zh).sort()) === JSON.stringify(Object.keys(locales.en).sort()),
    'zh and en carry the same key set (no half-translated pack)',
  )
  for (const key of ['pathMissing', 'nativeLoadFailed', 'indexInitFailed', 'searchFailed']) {
    check(typeof locales.zh[key] === 'string' && locales.zh[key].length > 0, `zh.${key} is a non-empty string`)
    check(typeof locales.en[key] === 'string' && locales.en[key].length > 0, `en.${key} is a non-empty string`)
  }
  check(CJK.test(locales.zh.pathMissing), 'zh pathMissing is Chinese')
  check(!CJK.test(locales.en.pathMissing), 'en pathMissing carries no CJK')
  check(locales.zh.pathMissing.includes('{path}') && locales.en.pathMissing.includes('{path}'), 'both pathMissing entries keep the {path} token')
  check(locales.zh.pathMissing === '路径不存在: {path}', 'zh pathMissing keeps the measured punctuation byte-for-byte')
  check(locales.en.pathMissing === 'Path not found: {path}', 'en pathMissing is the shipped English twin')

  // ── ui-locale = en ⇒ English sentence ──
  writeFileSync(join(root, 'ui-locale'), 'en\n', 'utf-8')
  const missingEn = mod.searchPathError('does-not-exist')
  check(missingEn === 'Path not found: does-not-exist', `en UI gets the English sentence (got: ${missingEn})`)
  check(!CJK.test(missingEn), 'the en sentence carries no CJK')
  check(mod.searchPathError('existing') === '', 'a valid path is still silent under en')

  // ── ui-locale = zh ⇒ the original Chinese sentence, byte-for-byte ──
  writeFileSync(join(root, 'ui-locale'), 'zh\n', 'utf-8')
  check(mod.searchPathError('does-not-exist') === '路径不存在: does-not-exist', 'zh UI keeps the original Chinese sentence byte-for-byte')

  // ── the locale file beats a stale env value (tray writes the file) ──
  process.env.FATIAO_UI_LOCALE = 'zh'
  check(mod.searchPathError('does-not-exist') === '路径不存在: does-not-exist', 'the ui-locale file beats a stale env value')
  rmSync(join(root, 'ui-locale'))
  process.env.FATIAO_UI_LOCALE = 'en'
  check(mod.searchPathError('does-not-exist') === 'Path not found: does-not-exist', 'env is honoured when the file is absent')

  // ── no locale source at all ⇒ zh (the documented fallback) ──
  delete process.env.FATIAO_UI_LOCALE
  delete process.env.FATIAO_DATA_ROOT
  check(mod.searchPathError('does-not-exist') === '路径不存在: does-not-exist', 'no ui-locale file and no env → zh default')

  // ── locale mapping + the empty/valid contract are unchanged ──
  check(mod.normalizePackLocale('zh-Hant') === 'zh' && mod.normalizePackLocale('zh') === 'zh', 'zh* maps to the zh table')
  check(mod.normalizePackLocale('ja') === 'en' && mod.normalizePackLocale('') === null, 'anything else non-empty maps to en; empty maps to null')
  check(mod.packCopyText('no.such.key', undefined, 'zh') === 'no.such.key', 'a missing key resolves to the key, never to undefined')
  check(mod.searchPathError('') === '' && mod.searchPathError(undefined) === '', 'the empty-path contract still returns an empty string')

  // ── tools.json descriptions are bilingual in ONE string ──
  // The family-pack convention (browser.open / web.* / computer-use): a Chinese
  // sentence, ` / `, then the English one — the host has no per-locale
  // description plumbing for pack tool specs (#151 settled the shape).
  //
  // MEASURED (issue #153): for the `file` family this string is NOT what the
  // model reads at registration. familyTools.loadFamilyExecutors overlays only
  // `fn` over the host ToolDef:
  //     map.set(def.name, { ...host, fn: pack.fn })   // host = fileSearch.ts
  // so the model-visible description (and the zod param `.describe()` text)
  // still comes from apps/desktop/src/main/tools/fileSearch.ts. Keeping these
  // two halves in sync is a BLOCKER recorded in the lane report; the assertions
  // below only pin THIS file's contract.
  const tools = JSON.parse(readFileSync(join(here, 'tools.json'), 'utf-8')).tools
  check(tools.length === 2, 'the file pack declares its two tools')
  for (const tool of tools) {
    const text = String(tool.description)
    // The zh sentence itself contains `find / 快`, so split on the LAST ` / `
    // (the bilingual separator sits between the two full sentences).
    const cut = text.lastIndexOf(' / ')
    check(cut > 0, `${tool.name}: description carries the bilingual separator`)
    const zhDesc = cut > 0 ? text.slice(0, cut) : ''
    const enDesc = cut > 0 ? text.slice(cut + 3) : ''
    check(CJK.test(zhDesc), `${tool.name}: the zh half is Chinese`)
    check(enDesc.trim().length > 0 && !CJK.test(enDesc), `${tool.name}: the en half carries no CJK`)
  }
} finally {
  if (savedRoot === undefined) delete process.env.FATIAO_DATA_ROOT
  else process.env.FATIAO_DATA_ROOT = savedRoot
  if (savedLocale === undefined) delete process.env.FATIAO_UI_LOCALE
  else process.env.FATIAO_UI_LOCALE = savedLocale
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nfileSearchMissingPath.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`fileSearchMissingPath.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('PASS: file.search distinguishes a missing path from a valid empty path (zh / en / fallback)')
