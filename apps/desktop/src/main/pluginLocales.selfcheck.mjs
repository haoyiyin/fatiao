#!/usr/bin/env node
/**
 * pluginLocales selfcheck — run:
 *   node apps/desktop/src/main/pluginLocales.selfcheck.mjs
 *
 * Imports the REAL pluginLocales.ts via Node typeless ESM with a resolve
 * hook mapping extensionless relative specifiers to `.ts` (same mechanism
 * as chromeStore.selfcheck.mjs). pluginLocales pulls only node:fs/path +
 * pluginsStore/pluginManifest (zod), so no electron is loaded.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { readPluginLocales, collectEnabledPluginLocales } = await import('./pluginLocales.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-plugloc-'))
try {
  const dir = join(tmp, 'pack')
  mkdirSync(dir, { recursive: true })

  // no locales.json → null
  check('missing locales.json → null', readPluginLocales(dir) === null)

  // good file parses
  writeFileSync(
    join(dir, 'locales.json'),
    JSON.stringify({ en: { hello: 'hi' }, 'zh-CN': { hello: '你好' } }),
  )
  const good = readPluginLocales(dir)
  check('good file parses', !!good && good.en.hello === 'hi' && good['zh-CN'].hello === '你好')

  // bad locale code throws
  for (const bad of ['EN', 'jap anese']) {
    writeFileSync(join(dir, 'locales.json'), JSON.stringify({ [bad]: { a: 'b' } }))
    let threw = false
    try {
      readPluginLocales(dir)
    } catch {
      threw = true
    }
    check(`bad locale code '${bad}' throws`, threw)
  }

  // oversize value >2000 throws
  writeFileSync(join(dir, 'locales.json'), JSON.stringify({ en: { big: 'x'.repeat(2001) } }))
  let bigThrew = false
  try {
    readPluginLocales(dir)
  } catch {
    bigThrew = true
  }
  check('oversize value >2000 throws', bigThrew)

  // ── collect: dataRoot with an enabled i18n pack, a non-i18n pack, a disabled i18n pack ──
  const dataRoot = join(tmp, 'data')
  const i18nPack = join(dataRoot, 'agent', 'plugins', 'langpack')
  mkdirSync(i18nPack, { recursive: true })
  writeFileSync(
    join(i18nPack, 'plugin.json'),
    JSON.stringify({ id: 'langpack', name: 'Lang', version: '0.0.1', api: 2, bricks: ['i18n'] }),
  )
  writeFileSync(join(i18nPack, 'locales.json'), JSON.stringify({ ja: { hi: 'や' } }))

  const toolPack = join(dataRoot, 'agent', 'plugins', 'toolpack')
  mkdirSync(toolPack, { recursive: true })
  writeFileSync(
    join(toolPack, 'plugin.json'),
    JSON.stringify({ id: 'toolpack', name: 'Tool', version: '0.0.1', api: 2, bricks: ['tools'] }),
  )
  writeFileSync(
    join(toolPack, 'tools.json'),
    JSON.stringify({ tools: [{ name: 'ping', description: 'ping', kind: 'text', template: 'pong' }] }),
  )

  // non-i18n brick pack dir without file → readPluginLocales null
  check('non-i18n pack readPluginLocales null', readPluginLocales(toolPack) === null)

  const collected = collectEnabledPluginLocales(dataRoot)
  check(
    'collect includes enabled i18n pack',
    collected.length === 1 &&
      collected[0].slug === 'langpack' &&
      collected[0].locales.ja.hi === 'や',
  )
  check('collect skips non-i18n pack (no locales)', !collected.some((c) => c.slug === 'toolpack'))

  // disabled i18n pack → not collected
  const offPack = join(dataRoot, 'agent', 'plugins', 'offpack')
  mkdirSync(offPack, { recursive: true })
  writeFileSync(
    join(offPack, 'plugin.json'),
    JSON.stringify({ id: 'offpack', name: 'Off', version: '0.0.1', api: 2, bricks: ['i18n'] }),
  )
  writeFileSync(join(offPack, 'locales.json'), JSON.stringify({ fr: { a: 'b' } }))
  writeFileSync(join(dataRoot, 'agent', 'plugins', 'disabled.json'), JSON.stringify(['offpack']))
  const collected2 = collectEnabledPluginLocales(dataRoot)
  check(
    'collect skips disabled i18n pack',
    collected2.length === 1 && !collected2.some((c) => c.slug === 'offpack'),
  )

  // ── hostLocales: brick i18n gate, malformed fail-closed, unprefixed passthrough ──
  // Give the enabled i18n pack a hostLocales.json with an UNPREFIXED chrome key.
  writeFileSync(join(i18nPack, 'hostLocales.json'), JSON.stringify({ ja: { 'nav.settings': '設定' } }))

  const collected3 = collectEnabledPluginLocales(dataRoot)
  const lang = collected3.find((c) => c.slug === 'langpack')
  check('hostLocales collected only with brick i18n (i18n pack has it)', !!lang && !!lang.hostLocales)
  check(
    'hostLocales keys pass through unprefixed',
    !!lang && lang.hostLocales.ja['nav.settings'] === '設定',
  )

  // non-i18n pack with hostLocales.json present → ignored (no brick gate)
  const toolHost = join(dataRoot, 'agent', 'plugins', 'toolhost')
  mkdirSync(toolHost, { recursive: true })
  writeFileSync(
    join(toolHost, 'plugin.json'),
    JSON.stringify({ id: 'toolhost', name: 'ToolHost', version: '0.0.1', api: 2, bricks: ['tools'] }),
  )
  writeFileSync(join(toolHost, 'hostLocales.json'), JSON.stringify({ ja: { 'nav.settings': 'X' } }))
  const collected4 = collectEnabledPluginLocales(dataRoot)
  check(
    'hostLocales ignored when pack lacks i18n brick',
    !collected4.some((c) => c.slug === 'toolhost'),
  )

  // malformed hostLocales.json with i18n brick → fail-closed (throws)
  const badRoot = join(tmp, 'baddata')
  const badPack = join(badRoot, 'agent', 'plugins', 'badlang')
  mkdirSync(badPack, { recursive: true })
  writeFileSync(
    join(badPack, 'plugin.json'),
    JSON.stringify({ id: 'badlang', name: 'Bad', version: '0.0.1', api: 2, bricks: ['i18n'] }),
  )
  writeFileSync(join(badPack, 'hostLocales.json'), JSON.stringify({ ja: { big: 'x'.repeat(2001) } }))
  let hostThrew = false
  try {
    collectEnabledPluginLocales(badRoot)
  } catch {
    hostThrew = true
  }
  check('malformed hostLocales.json fail-closed (collect throws)', hostThrew)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
