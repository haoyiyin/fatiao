#!/usr/bin/env node
/**
 * pluginHost/chromeStore selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/chromeStore.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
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

const {
  PIN_SEATS,
  readChrome,
  pinWanted,
  setPin,
  defaultPinsFromManifests,
} = await import('./chromeStore.ts')

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

check('PIN_SEATS has 3 seats', PIN_SEATS.length === 3)

// DEFAULT_PINS table must be gone from chromeStore.ts (replaced by
// manifest-declared `pins`). Grep the real source.
const chromeStoreSrc = readFileSync('./apps/desktop/src/main/pluginHost/chromeStore.ts', 'utf-8')
check('DEFAULT_PINS removed from chromeStore.ts', !chromeStoreSrc.includes('DEFAULT_PINS'))

const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-chrome-'))
try {
  // Seed two pack dirs so manifest-declared defaults are observable.
  function seedPack(slug, manifest) {
    const dir = join(dataRoot, 'agent', 'plugins', slug)
    mkdirSync(join(dir, 'ui'), { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest), 'utf-8')
  }
  seedPack('fatiao-knowledge', {
    id: 'fatiao.knowledge',
    name: '知识库',
    version: '1.0.0',
    api: 2,
    bricks: ['ui', 'tools'],
    pins: { 'shell.nav.item': true, 'conversation.input.left': true },
  })
  seedPack('weather', {
    id: 'weather',
    name: 'Weather',
    version: '1.0.0',
    api: 2,
    bricks: ['tools'],
    pins: { 'settings.tab': true },
  })

  // manifest-declared default honored
  check('manifest default → knowledge nav default true', pinWanted(dataRoot, 'fatiao-knowledge', 'shell.nav.item') === true)
  check('manifest default → knowledge input.left default true', pinWanted(dataRoot, 'fatiao-knowledge', 'conversation.input.left') === true)
  check('manifest default → knowledge settings.tab default false', pinWanted(dataRoot, 'fatiao-knowledge', 'settings.tab') === false)

  // unknown pack (no manifest) → false
  check('unknown pack → input.left default false', pinWanted(dataRoot, 'fatiao-models', 'conversation.input.left') === false)

  // defaultPinsFromManifests aggregates only `true` seats per pack
  const defaults = defaultPinsFromManifests(dataRoot, ['fatiao-knowledge', 'weather', 'fatiao-models'])
  check('defaultPinsFromManifests knowledge nav+input', defaults['fatiao-knowledge']?.['shell.nav.item'] === true && defaults['fatiao-knowledge']?.['conversation.input.left'] === true && !('settings.tab' in (defaults['fatiao-knowledge'] ?? {})))
  check('defaultPinsFromManifests weather settings.tab', defaults['weather']?.['settings.tab'] === true)
  check('defaultPinsFromManifests omits unknown pack', !('fatiao-models' in defaults))

  // missing file → default
  check('missing file → knowledge nav default true', pinWanted(dataRoot, 'fatiao-knowledge', 'shell.nav.item') === true)

  // setPin false → pinWanted false
  setPin(dataRoot, 'fatiao-knowledge', 'shell.nav.item', false)
  check('setPin false → pinWanted false', pinWanted(dataRoot, 'fatiao-knowledge', 'shell.nav.item') === false)

  // unknown seat setPin throws
  let threw = ''
  try {
    setPin(dataRoot, 'fatiao-knowledge', 'not.a.seat', true)
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('unknown seat setPin throws', threw.includes('unknown pin seat'))

  // setPin does not create/write disabled.json
  check('does not create disabled.json', !existsSync(join(dataRoot, 'agent', 'plugins', 'disabled.json')))

  // invalid storageKey rejects dotted factory id
  let dottedThrew = ''
  try {
    setPin(dataRoot, 'fatiao.knowledge', 'shell.nav.item', true)
  } catch (e) {
    dottedThrew = e instanceof Error ? e.message : String(e)
  }
  check('dotted storageKey setPin throws', dottedThrew.includes('invalid pin storageKey'))

  // models has no default → conversation.input.left false
  check('models conversation.input.left default false', pinWanted(dataRoot, 'fatiao-models', 'conversation.input.left') === false)

  // unknown seat in file ignored by pinWanted (no crash)
  const chromePath = join(dataRoot, 'agent', 'plugins', 'chrome.json')
  mkdirSync(dirname(chromePath), { recursive: true })
  writeFileSync(
    chromePath,
    JSON.stringify({
      'fatiao-models': { 'shell.nav.item': true, 'unknown.seat': true, 'settings.tab': 123 },
    }),
    'utf-8',
  )
  check('extra unknown seat in file ignored (no crash)', pinWanted(dataRoot, 'fatiao-models', 'shell.nav.item') === true)
  check('unknown seat not exposed via readChrome', !('unknown.seat' in readChrome(dataRoot)['fatiao-models']))
  // non-boolean seat value dropped → falls back to default false for models
  check('non-boolean seat value ignored', pinWanted(dataRoot, 'fatiao-models', 'settings.tab') === false)
} finally {
  rmSync(dataRoot, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
