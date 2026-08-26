#!/usr/bin/env node
/**
 * fatiaoPromptParity selfcheck — run:
 *   node apps/desktop/src/main/pluginHost/fatiaoPromptParity.selfcheck.mjs
 *
 * Proves the shipped fatiao-prompt pack is wired for the system-prompt stitch:
 *   - options.json declares key `prompt` (type string, non-empty default)
 *   - plugin.json parses via the REAL manifest parser (bricks include `ui`)
 *   - locales.json has zh + en keys under `plugin.fatiao-prompt.`
 *     (assert title + save exist in both languages)
 *   - ui/client.js contains TextArea + plugin.config + registrant: 'fatiao-prompt'
 *
 * Reads the REAL pluginManifest.ts (parsePluginManifest) via the same resolve
 * hook as pluginManifest.selfcheck.mjs. The pack files are parsed straight off
 * disk under resources/plugins/fatiao-prompt.
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { readFileSync } from 'node:fs'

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

const { parsePluginManifest } = await import('../pluginManifest.ts')

const HERE = new URL('.', import.meta.url)
const packDir = new URL('../../../resources/plugins/fatiao-prompt/', HERE)

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// ── options.json ──
const options = JSON.parse(readFileSync(new URL('options.json', packDir), 'utf8'))
const opt0 = options.options?.[0]
check('options.json declares key `prompt`', !!opt0 && opt0.key === 'prompt')
check('option `prompt` is type string', !!opt0 && opt0.type === 'string')
check(
  'option `prompt` has non-empty default',
  !!opt0 && typeof opt0.default === 'string' && opt0.default.length > 0,
)

// ── plugin.json (real manifest parser) ──
const manifest = JSON.parse(readFileSync(new URL('plugin.json', packDir), 'utf8'))
let parsed = null
try {
  parsed = parsePluginManifest(manifest)
} catch {
  parsed = null
}
check('plugin.json parses via parsePluginManifest', parsed !== null)
check(
  'manifest bricks include `ui`',
  !!parsed && Array.isArray(parsed.bricks) && parsed.bricks.includes('ui'),
)
check(
  'manifest declares capabilities.prompt === true (prompt slot owner)',
  !!manifest && manifest.capabilities?.prompt === true,
)

// ── locales.json (BARE keys; host applyPluginLocales adds the plugin.<slug> prefix) ──
const locales = JSON.parse(readFileSync(new URL('locales.json', packDir), 'utf8'))
check('locales has zh', !!locales.zh)
check('locales has en', !!locales.en)
check('zh has title', typeof locales.zh?.['title'] === 'string')
check('zh has save', typeof locales.zh?.['save'] === 'string')
check('en has title', typeof locales.en?.['title'] === 'string')
check('en has save', typeof locales.en?.['save'] === 'string')

// ── ui/client.js ──
const client = readFileSync(new URL('ui/client.js', packDir), 'utf8')
check('ui/client.js contains TextArea', client.includes('TextArea'))
check('ui/client.js contains plugin.config', client.includes('plugin.config'))
check(
  "ui/client.js contains registrant: 'fatiao-prompt'",
  client.includes("registrant: 'fatiao-prompt'"),
)

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
