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

const { applyHalf, createFatiao } = await import(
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

{
  // fatiao namespace: signature resolution, envelope filter, opts forwarding, dispose
  const listeners = []
  const subs = []
  globalThis.window = {
    __fatiaoSessionId: 's1',
    api: {
      pluginSubscribe(args) {
        subs.push(args)
        return Promise.resolve({})
      },
      onPluginEvent(cb) {
        listeners.push(cb)
        return () => {
          cb.detached = true
        }
      },
      toolsInvoke: () => Promise.resolve({}),
      systemPlaySound: () => Promise.resolve({}),
      systemNotify: () => Promise.resolve({}),
    },
  }
  const f = createFatiao('t')
  let got = null
  f.on('agent:done', (p) => {
    got = p
  })
  f.on('todo:updated', { sessionId: 's9', excludeSubagent: true }, () => {})
  check('fatiao.on subscribes twice', subs.length === 2)
  listeners[0]({ event: 'agent:done', payload: { ok: true } })
  listeners[0]({ event: 'agent:error', payload: {} })
  listeners[1]({ event: 'todo:updated', payload: { tasks: [] } })
  check('fatiao.on dispatches only matching event', got !== null && got.ok === true)
  check(
    'fatiao.on forwards sessionId/excludeSubagent to pluginSubscribe',
    subs[0].sessionId === 's1' &&
      subs[1].sessionId === 's9' &&
      subs[1].excludeSubagent === true,
  )
  f.dispose()
  check('fatiao dispose detaches all listeners', listeners.every((cb) => cb.detached))
  globalThis.window = { api: {} } // no __fatiaoSessionId → dead handle, no crash
  const f2 = createFatiao('t2')
  const h = f2.on('agent:done', () => {})
  check('fatiao.on without sessionId returns dead handle', typeof h.off === 'function')
  delete globalThis.window
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
