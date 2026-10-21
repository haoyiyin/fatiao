#!/usr/bin/env node
/**
 * tools/registry selfcheck — run:
 *   node apps/desktop/src/main/tools/registry.selfcheck.mjs
 *
 * Locks the shared tool registry contract used by the family registration
 * layer (familyTools.syncFamilyRegistrations):
 *   - unregister('absent') is a no-op (never throws)
 *   - register → unregister → isRegistered false
 *   - re-register after unregister works (idempotent diff re-add)
 *   - registering a duplicate name still throws (fail-closed on collision)
 *
 * Plus the #149 recovery surface: a rejected tool name must name the closest
 * real candidates (word-wise edit distance over registered names + the four pi
 * builtins) and tell the model to pick one, and the soul default prompt must
 * carry that same rule — the model confabulated "tools are placeholders" after
 * a bare not-found and burned the run.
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

const { register, unregister, isRegistered, getTool, listTools, invokeTool, suggestToolNames } =
  await import('./registry.ts')

const SOUL_DIR = new URL('../../../resources/plugins/soul/', import.meta.url)
const soulPrompt = JSON.parse(readFileSync(new URL('options.json', SOUL_DIR), 'utf8')).options.find(
  (o) => o.key === 'prompt',
).default
const soulVersion = JSON.parse(readFileSync(new URL('plugin.json', SOUL_DIR), 'utf8')).version

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

// Minimal ToolDef stub — these assertions never invoke, so schema/fn are stubs.
function def(name) {
  return {
    name,
    description: `desc for ${name}`,
    risk: 'none',
    schema: { safeParse: () => ({ success: true, data: {} }) },
    fn: () => ({ ok: true }),
  }
}

check('registry starts empty', listTools().length === 0)

// unregister('absent') is a no-op
let absentThrew = ''
try {
  unregister('never.registered')
} catch (e) {
  absentThrew = e instanceof Error ? e.message : String(e)
}
check('unregister(absent) no throw', absentThrew === '')
check('unregister(absent) leaves isRegistered false', isRegistered('never.registered') === false)

// register → unregister → isRegistered false
register(def('mouse.moveTo'))
check('register then isRegistered true', isRegistered('mouse.moveTo') === true)
check('getTool returns the def', getTool('mouse.moveTo')?.name === 'mouse.moveTo')
unregister('mouse.moveTo')
check('unregister then isRegistered false', isRegistered('mouse.moveTo') === false)

// re-register after unregister works (idempotent sync re-add)
register(def('mouse.moveTo'))
check('re-register after unregister isRegistered true', isRegistered('mouse.moveTo') === true)
check('re-register did not duplicate listTools', listTools().length === 1)
unregister('mouse.moveTo')

// register duplicate still throws
register(def('file.search'))
let dupThrew = ''
try {
  register(def('file.search'))
} catch (e) {
  dupThrew = e instanceof Error ? e.message : String(e)
}
check('register duplicate throws', /Tool already registered: file\.search/.test(dupThrew))
check('duplicate failed register leaves original intact', getTool('file.search')?.name === 'file.search')
unregister('file.search')
check('cleanup leaves registry empty', listTools().length === 0)

// ── #149: unknown-tool suggestion surface ────────────────────────────────────
const SAMPLE_NAMES = ['artifact.import', 'file.search', 'read_file', 'bash.powershell', 'read', 'write']

check(
  'suggestToolNames: read_client → read first',
  suggestToolNames('read_client', SAMPLE_NAMES)[0] === 'read',
)
check(
  'suggestToolNames: exact match never suggests itself',
  !suggestToolNames('read', SAMPLE_NAMES, 10).includes('read'),
)
check(
  'suggestToolNames: nothing within bound → empty list',
  suggestToolNames('zzzzzzzzzzzz', SAMPLE_NAMES).length === 0,
)
check('suggestToolNames: empty name → empty list', suggestToolNames('  ', SAMPLE_NAMES).length === 0)
check('suggestToolNames: caps the list at max', suggestToolNames('read_client', SAMPLE_NAMES, 1).length === 1)

register(def('artifact.import'))
const notFound = await invokeTool('read_client', {})
check('unknown tool: reports ok:false', notFound.ok === false)
check('unknown tool: message says it does not exist', /does not exist/.test(notFound.message))
check('unknown tool: message names the candidate read', /\bread\b/.test(notFound.message))
check(
  'unknown tool: message tells the model to call a listed tool',
  /call one of the listed tools/i.test(notFound.message),
)
unregister('artifact.import')

const farNotFound = await invokeTool('qqqqqqqqqqqq', {})
check('unknown tool: no suggestion when nothing is close', !/Closest available tools/.test(farNotFound.message))
check(
  'unknown tool: message stays actionable without suggestions',
  /does not exist/.test(farNotFound.message) && /provided tool list/i.test(farNotFound.message),
)

// ── soul default prompt carries the same recovery rule ───────────────────────
check(
  'soul prompt: every exposed tool is real',
  /every tool exposed in the API is real/i.test(soulPrompt),
)
check('soul prompt: rejected name → pick another listed tool', /pick another listed tool/i.test(soulPrompt))
check('soul prompt: never "tools are placeholders"', /never conclude the tools are placeholders/i.test(soulPrompt))
const [maj, min, pat] = soulVersion.split('.').map(Number)
check('soul plugin.json version bumped to ≥1.1.2 (bundle content refresh)', maj > 1 || (maj === 1 && (min > 1 || (min === 1 && pat >= 2))))

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
