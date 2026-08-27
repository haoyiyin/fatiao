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
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'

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

const { register, unregister, isRegistered, getTool, listTools } = await import('./registry.ts')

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

console.log(failed === 0 ? '\nPASSED' : `\n${failed} failed`)
if (failed) process.exit(1)
