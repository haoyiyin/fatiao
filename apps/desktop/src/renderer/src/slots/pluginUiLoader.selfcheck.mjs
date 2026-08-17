#!/usr/bin/env node
/**
 * pluginUiLoader selfcheck — run:
 *   node apps/desktop/src/renderer/src/slots/pluginUiLoader.selfcheck.mjs
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { readFileSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json|tsx)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const { applyHalf } = await import(
  pathToFileURL(joinPath(process.cwd(), 'apps/desktop/src/renderer/src/slots/pluginUiLoader.ts')).href
)

const core = {
  register(options) {
    if (this !== core) throw new Error('lost this')
    if (options.name !== 'conversation.input.dock') throw new Error('undeclared')
    return () => {}
  },
}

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

{
  let registered = false
  let threw = ''
  try {
    const half = {
      apply(ctx) {
        ctx.slots.register({ name: 'conversation.input.dock' }, () => null)
        registered = true
      },
    }
    const dispose = applyHalf(core, half)
    dispose()
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('dock register ok, this preserved', registered && threw === '')
}

{
  let threw = ''
  try {
    const half = {
      apply(ctx) {
        ctx.slots.register({ name: 'conversation.input.sidebar' }, () => null)
      },
    }
    applyHalf(core, half)
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('undeclared register swallowed', threw === '')
}

{
  let threw = ''
  let gotDisposer = false
  try {
    const half = { apply() { throw new Error('boom') } }
    const dispose = applyHalf(core, half)
    gotDisposer = typeof dispose === 'function'
    dispose()
  } catch (e) {
    threw = e instanceof Error ? e.message : String(e)
  }
  check('apply throw swallowed, disposer returned', threw === '' && gotDisposer)
}

{
  const src = readFileSync(
    joinPath(process.cwd(), 'apps/desktop/src/renderer/src/slots/pluginUiLoader.ts'),
    'utf8',
  )
  check('loader source contains .bind(core)', src.includes('.bind(core)'))
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
