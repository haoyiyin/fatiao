#!/usr/bin/env node
/**
 * seedBundledPlugins refresh selfcheck — run:
 *   node apps/desktop/src/main/seedRefreshMissingFile.selfcheck.mjs
 *
 * QA-1029c regression: `packBodyMatches` returned `null` (cannot tell) when a
 * file the bundle ships was ABSENT from the installed copy. `bundledShouldRefresh`
 * treats null as "do not refresh", so a shipped fix that also added a file never
 * reached an existing install while a fresh install got it — the fix shipped dead.
 *
 * Contract: a bundled file missing from the installed pack counts as a difference
 * and the pack refreshes.
 */
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    if (specifier.startsWith('@/')) {
      return nextResolve(join(process.cwd(), 'apps/desktop/src', specifier.slice(2)) + '.ts', context)
    }
    return nextResolve(specifier, context)
  }
})

let failed = 0
function check(name, cond, detail) {
  if (cond) {
    console.log(`  ok   ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const { seedBundledPlugins, findPluginSeedRoot } = await import('./seedPlugins.ts')

function put(path, body) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, body)
}

const cwd0 = process.cwd()
const stage = mkdtempSync(join(tmpdir(), 'qa29c-seed-'))
const bundle = join(stage, 'resources', 'plugins', 'demo')
const dataRoot = join(stage, 'data')

try {
  // A pack as it looked before the fix: one file, version unchanged.
  put(
    join(bundle, 'plugin.json'),
    JSON.stringify({ name: 'demo', slug: 'demo', version: '1.0.0', description: 'd', tools: {} })
  )
  put(join(bundle, 'guide.md'), 'v1\n')

  process.chdir(stage)
  check('seed root resolves against cwd', findPluginSeedRoot() === join(stage, 'resources', 'plugins'))
  seedBundledPlugins(dataRoot)
  const installedGuide = join(dataRoot, 'agent', 'plugins', 'demo', 'guide.md')
  check('first seed installs the pack', existsSync(installedGuide))

  // The fix ships as an ADDED file only. Existing files stay byte-identical, so
  // nothing but the missing file can signal "bundle is newer".
  put(join(bundle, 'ui', 'savErr.js'), 'export const pick = () => 1\n')
  seedBundledPlugins(dataRoot)
  check(
    'a bundled file missing from the install triggers a refresh',
    existsSync(join(dataRoot, 'agent', 'plugins', 'demo', 'ui', 'savErr.js'))
  )
  check('the refresh keeps the previously installed files', readFileSync(installedGuide, 'utf-8') === 'v1\n')
} finally {
  process.chdir(cwd0)
  rmSync(stage, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? 'OK' : 'FAILED'}: ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)
