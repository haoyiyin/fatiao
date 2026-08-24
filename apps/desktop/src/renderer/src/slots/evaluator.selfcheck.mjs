#!/usr/bin/env node
/**
 * evaluator selfcheck — run:
 *   node apps/desktop/src/renderer/src/slots/evaluator.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    // antd is a bundler (Vite) dependency whose es build uses extensionless
    // relative imports raw Node ESM cannot resolve. The node selfcheck only
    // exercises applyHalf and never touches antd, so map it to a no-op stub.
    if (specifier === 'antd') {
      const stub =
        'data:text/javascript,' +
        encodeURIComponent('export default new Proxy(function(){},{get:()=>null,apply:()=>null})')
      return { url: stub, shortCircuit: true }
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json|tsx)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { evaluateClientHalf, PluginStyles, instrumentReact } = await import(
  pathToFileURL(joinPath(process.cwd(), 'apps/desktop/src/renderer/src/slots/evaluator.ts')).href
)

const { applyHalf: loaderApplyHalf } = await import(
  pathToFileURL(joinPath(process.cwd(), 'apps/desktop/src/renderer/src/slots/pluginUiLoader.ts')).href
)

const ReactStub = { createElement: () => null }

let passed = 0
let failed = 0
function check(name, cond) {
  if (cond) {
    passed++
    console.log(`PASS  ${name}`)
  } else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

async function run(code) {
  const styles = new PluginStyles('t')
  return evaluateClientHalf('t', code, { React: ReactStub }, styles)
}

{
  let threw = ''
  try {
    await run("require('fs')")
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('require throws teaching redirect', threw.includes('require is not available'))
}

{
  const plugin = await run('return { apply() {}, timerType: typeof setTimeout, fetchType: typeof fetch }')
  check(
    'setTimeout and fetch stay global',
    typeof plugin === 'object' &&
      plugin !== null &&
      plugin.timerType === 'function' &&
      plugin.fetchType === 'function',
  )
}

{
  const plugin = await run('return { apply() {}, processType: typeof process }')
  check(
    'typeof process is undefined',
    typeof plugin === 'object' && plugin !== null && plugin.processType === 'undefined',
  )
}

{
  const plugin = await run("return { inject: ['slots'], apply() { return } }")
  check(
    'valid inject+apply object ok',
    typeof plugin === 'object' && plugin !== null && typeof plugin.apply === 'function',
  )
}

{
  let threw = ''
  try {
    await run('const x = 1')
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('missing return teaching error', threw.includes('forget `return`'))
}



{
  const stub = { useEffect: (fn) => fn(), useLayoutEffect: (fn) => fn() }
  let threw = false
  try {
    instrumentReact(stub).useEffect(() => {
      throw new Error('boom')
    })
  } catch {
    threw = true
  }
  check('effect callback throw swallowed', !threw)
}

{
  const stub = { useEffect: (fn) => fn(), useLayoutEffect: (fn) => fn() }
  let threw = false
  try {
    instrumentReact(stub).useEffect(() => () => {
      throw new Error('cleanup boom')
    })()
  } catch {
    threw = true
  }
  check('effect cleanup throw swallowed', !threw)
}

{
  const original = () => {}
  const stub = { useEffect: original, createElement: () => null }
  instrumentReact(stub)
  check('host React object not mutated', stub.useEffect === original)
}

{
  const out = instrumentReact({ createElement: () => null })
  check('missing hooks left as-is', !('useEffect' in out) && !('useLayoutEffect' in out))
}

{
  const styles = new PluginStyles('t')
  let crashed = false
  try {
    styles.insert('body{}')
    styles.dispose()
  } catch {
    crashed = true
  }
  check('styles.insert no-ops without document', !crashed)
}

{
  let noted = ''
  const stub = { useEffect: (fn) => fn(), useLayoutEffect: (fn) => fn() }
  instrumentReact(stub, (message) => {
    noted = message
  }).useEffect(() => {
    throw new Error('noted boom')
  })
  check('effect throw reaches noteError', noted === 'noted boom')
}

{
  // Slice 1.1 cross-check: the user-half ctx gains chrome + settings, and
  // slots.register still preserves `this` (the .bind(core) contract is intact).
  const core = {
    register(options) {
      if (this !== core) throw new Error('lost this')
      return () => {}
    },
  }
  let ctxShape = null
  let threw = ''
  try {
    loaderApplyHalf(core, {
      apply(ctx) {
        ctxShape = ctx
        ctx.slots.register({})
      },
    })
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('user ctx gains chrome helper (cross-check)', !!ctxShape && typeof ctxShape.chrome?.get === 'function')
  check('user ctx gains settings.locale (cross-check)', !!ctxShape && typeof ctxShape.settings?.locale === 'string')
  check('user ctx slots.register preserves this (cross-check)', threw === '')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
