#!/usr/bin/env node
// fileSearchError selfcheck — run:
//   node apps/desktop/resources/plugins/file/fileSearchError.selfcheck.mjs
//
// Locks `mapNativeLoadError` (issue #153): the VC++/DLL sentence used to be a
// hardcoded Chinese literal, so an English UI got Chinese back through the
// model. It now comes from this pack's locales.json, and the per-arch platform
// segment (win32-x64 vs win32-arm64, ARM-B-file-01) still comes from
// `process.platform` / `process.arch` — never a hardcoded x64.
//
// The locale legs read `FATIAO_DATA_ROOT`'s `ui-locale` file; the same file is
// what the tray writes on a language switch.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'
import { mapNativeLoadError, normalizePackLocale, packCopyText, resolvePackLocale } from './backend.js'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
})

const here = dirname(fileURLToPath(import.meta.url))
const locales = JSON.parse(readFileSync(join(here, 'locales.json'), 'utf-8'))
const CJK = /[\u4e00-\u9fff]/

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

/** The exact platform directory the payload is staged into for this host/arch. */
const hostPlatform = process.platform === 'win32' ? `win32-${process.arch}` : `${process.platform}-${process.arch}`

// ── the original assertions (unchanged) ──
const mapped = mapNativeLoadError('The specified module could not be found. (os error 126)')
assert.match(mapped, /vcruntime140\.dll/)
assert.match(mapped, /resources\/plugins\/knowledge\/vendor\/msvc/)
const unrelated = 'permission denied'
assert.equal(mapNativeLoadError(unrelated), unrelated)
console.log('PASS: native file-search load errors are actionable; unrelated errors pass through')
checks++

// ── the arch segment is resolved, never hardcoded ──
check(mapped.includes(`/msvc/${hostPlatform}/`), `the msvc directory names this host's real arch (${hostPlatform})`)
check(mapped.includes('The specified module could not be found'), 'the original error text is carried into the sentence')
check(mapNativeLoadError('x Electron failed to install correctly, please delete node_modules/electron and try installing again') ===
  'x Electron failed to install correctly, please delete node_modules/electron and try installing again',
  'an unrelated message still passes through untouched')

// ── catalogue shape the host validates (pluginLocales.ts) ──
check(locales.zh.nativeLoadFailed.includes('{platform}') && locales.en.nativeLoadFailed.includes('{platform}'), 'both nativeLoadFailed entries keep the {platform} token')
check(locales.zh.nativeLoadFailed.includes('{error}') && locales.en.nativeLoadFailed.includes('{error}'), 'both nativeLoadFailed entries keep the {error} token')
check(CJK.test(locales.zh.nativeLoadFailed) && !CJK.test(locales.en.nativeLoadFailed), 'zh is Chinese, en carries no CJK')
check(
  locales.zh.nativeLoadFailed ===
    '本地搜索的原生组件加载失败（缺 vcruntime140.dll / VC++ 运行库）。请确认 resources/plugins/knowledge/vendor/msvc/{platform}/ 已正确部署。原始错误：{error}',
  'zh nativeLoadFailed keeps the measured sentence byte-for-byte (only the values are tokens)',
)
check(
  locales.en.nativeLoadFailed ===
    'The native search component failed to load (missing vcruntime140.dll / VC++ runtime). Make sure resources/plugins/knowledge/vendor/msvc/{platform}/ is deployed correctly. Original error: {error}',
  'en nativeLoadFailed is the shipped English twin',
)

// ── locale resolution: <dataRoot>/ui-locale → env → zh ──
const dir = mkdtempSync(join(tmpdir(), 'file-search-error-'))
const savedRoot = process.env.FATIAO_DATA_ROOT
const savedLocale = process.env.FATIAO_UI_LOCALE
const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
const savedArch = Object.getOwnPropertyDescriptor(process, 'arch')
try {
  // The failure sentence follows the UI locale; the platform segment does not.
  process.env.FATIAO_DATA_ROOT = dir
  delete process.env.FATIAO_UI_LOCALE
  const zhMapped = mapNativeLoadError('The specified module could not be found. (os error 126)')
  check(zhMapped === packCopyText('nativeLoadFailed', { platform: hostPlatform, error: 'The specified module could not be found. (os error 126)' }, 'zh'),
    'no ui-locale file and no env → the zh sentence (documented default)')
  check(zhMapped === mapped, 'the zh sentence is byte-identical to the original hardcoded literal')
  // The literal as it stood before #153, rebuilt inline: proves the catalogue
  // template + tokens render to exactly the same bytes.
  const originalLiteral = (platform, text) =>
    `本地搜索的原生组件加载失败（缺 vcruntime140.dll / VC++ 运行库）。请确认 resources/plugins/knowledge/vendor/msvc/${platform}/ 已正确部署。原始错误：${text}`
  check(zhMapped === originalLiteral(hostPlatform, 'The specified module could not be found. (os error 126)'),
    'zh output equals the pre-#153 literal with the real platform/error substituted')

  writeFileSync(join(dir, 'ui-locale'), 'en\n', 'utf-8')
  const enMapped = mapNativeLoadError('The specified module could not be found. (os error 126)')
  check(!CJK.test(enMapped), 'ui-locale = en ⇒ no Chinese reaches the model')
  check(enMapped.startsWith('The native search component failed to load'), 'ui-locale = en ⇒ the English sentence')
  check(enMapped.includes(`/msvc/${hostPlatform}/`), 'the en sentence still names the real per-arch msvc directory')
  check(enMapped.includes('The specified module could not be found'), 'the en sentence still carries the original error')

  writeFileSync(join(dir, 'ui-locale'), 'zh-Hant\n', 'utf-8')
  check(resolvePackLocale() === 'zh', 'a zh-hant UI resolves to the zh table')
  check(normalizePackLocale('ja') === 'en' && normalizePackLocale('') === null, 'any other non-empty tag maps to en; empty maps to null')

  // ARM-B-file-01: on win32 the directory is derived from process.arch. Prove it
  // by redefining platform/arch for the call, so an x64-only hardcode goes red.
  try {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    Object.defineProperty(process, 'arch', { value: 'arm64', configurable: true })
    writeFileSync(join(dir, 'ui-locale'), 'en\n', 'utf-8')
    const arm = mapNativeLoadError('The specified module could not be found. (os error 126)')
    check(arm.includes('/msvc/win32-arm64/'), 'Windows-on-ARM (win32/arm64) points at win32-arm64, not win32-x64 (ARM-B-file-01)')
    check(!arm.includes('/msvc/win32-x64/'), 'the x64 directory is never hardcoded')
  } finally {
    if (savedPlatform) Object.defineProperty(process, 'platform', savedPlatform)
    if (savedArch) Object.defineProperty(process, 'arch', savedArch)
  }

  // The unrelated pass-through leg must not localize at all.
  check(mapNativeLoadError(unrelated) === unrelated, 'an unrelated error passes through untouched in every locale')

  // ── end to end: the two tool envelopes localize too ──
  // The other two Chinese-only literals (#153) are only reachable through the
  // registered handlers, so drive them with a stubbed native finder — the same
  // shape @ff-labs/fff-node returns, no native module involved.
  {
    const tools = new Map()
    const bridgeFor = (fff) => ({ require: async () => fff, registerTool: (name, fn) => tools.set(name, fn) })
    process.env.FATIAO_DATA_ROOT = dir

    const createFails = { FileFinder: { create: async () => ({ ok: false, error: 'native init exploded' }) } }
    const { register: registerFailing } = await import('./backend.js')
    registerFailing(bridgeFor(createFails))
    const failEnvelope = await tools.get('file.search')({ query: 'needle' })
    check(failEnvelope.ok === false, 'a failed index init is still a failure envelope')
    check(
      failEnvelope.message === packCopyText('indexInitFailed', { error: 'native init exploded' }, 'en'),
      `en UI: the index-init failure is the English sentence (got: ${String(failEnvelope.message).slice(0, 80)})`,
    )
    check(!CJK.test(failEnvelope.message), 'en UI: the index-init failure carries no CJK')
    // `initError` is sticky by design (a failed native load is not retried on
    // every call), so the zh leg needs its own module instance.
    const zhInitUrl = new URL('./backend.js', import.meta.url)
    const zhInit = await import(`${zhInitUrl.href}?init-fail=${Date.now()}`)
    tools.clear()
    zhInit.register(bridgeFor(createFails))
    writeFileSync(join(dir, 'ui-locale'), 'zh\n', 'utf-8')
    const failZh = await tools.get('file.grep')({ query: 'needle' })
    check(failZh.message === '本地搜索索引初始化失败: native init exploded', `zh UI: the index-init failure keeps the measured Chinese sentence (got: ${String(failZh.message).slice(0, 80)})`)
    check(
      failEnvelope.message !== failZh.message,
      'the two envelopes really differ by locale (the literal is not hardcoded)',
    )

    // Fresh module instance so the cached initError does not shadow the next stub.
    const searchFails = {
      FileFinder: {
        create: async () => ({
          ok: true,
          value: { waitForIndexReady: async () => ({ ok: true, value: true }), fileSearch: async () => ({ ok: false, error: 'query exploded' }) },
        }),
      },
    }
    const backendUrl = new URL('./backend.js', import.meta.url)
    const fresh = await import(`${backendUrl.href}?search-fail=${Date.now()}`)
    tools.clear()
    fresh.register(bridgeFor(searchFails))
    writeFileSync(join(dir, 'ui-locale'), 'en\n', 'utf-8')
    const searchEnvelope = await tools.get('file.search')({ query: 'needle' })
    check(searchEnvelope.ok === false, 'a failed search is still a failure envelope')
    check(
      searchEnvelope.message === packCopyText('searchFailed', { error: 'query exploded' }, 'en'),
      `en UI: the search failure is the English sentence (got: ${String(searchEnvelope.message).slice(0, 80)})`,
    )
    check(!CJK.test(searchEnvelope.message), 'en UI: the search failure carries no CJK')

    // The pack also refuses to run without a data root; that refusal is model-visible.
    const noRootUrl = new URL('./backend.js', import.meta.url)
    const noRoot = await import(`${noRootUrl.href}?no-root=${Date.now()}`)
    tools.clear()
    noRoot.register(bridgeFor(searchFails))
    delete process.env.FATIAO_DATA_ROOT
    delete process.env.FATIAO_UI_LOCALE
    const noRootEnvelope = await tools.get('file.search')({ query: 'needle' })
    check(noRootEnvelope.ok === false && noRootEnvelope.message === 'FATIAO_DATA_ROOT 未设置，无法初始化本地搜索', 'no data root ⇒ the measured zh refusal (documented default)')
  }

  // ── the pre-existing steam-helper leg, unchanged ──
  const resourcesPath = join(dir, 'resources')
  const helperDir = join(dir, 'missing-helper')
  mkdirSync(resourcesPath, { recursive: true })
  globalThis.__dirname = join(dir, 'module')
  const { resolveSteamHelperPaths } = await import('../../../src/main/workshop/steamHelper/resolveHelperPaths.ts')
  const paths = resolveSteamHelperPaths({
    platform: 'win32', arch: 'arm64', resourcesPath, execPath: join(dir, 'Fatiao.exe'),
    env: { STEAM_HELPER_ELECTRON: helperDir },
  })
  assert.equal(paths.mode, 'unsupported')
  assert.match(paths.reason ?? '', /development environment/)
} finally {
  if (savedRoot === undefined) delete process.env.FATIAO_DATA_ROOT
  else process.env.FATIAO_DATA_ROOT = savedRoot
  if (savedLocale === undefined) delete process.env.FATIAO_UI_LOCALE
  else process.env.FATIAO_UI_LOCALE = savedLocale
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\nfileSearchError.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`fileSearchError.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('PASS: native file-search load errors are actionable and follow the UI locale; unrelated errors pass through; missing dev helper is distinguished')
