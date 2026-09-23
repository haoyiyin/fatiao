#!/usr/bin/env node
/**
 * pluginUiLoader selfcheck — run:
 *   node apps/desktop/src/renderer/src/slots/pluginUiLoader.selfcheck.mjs
 *
 * Slice W1b: a pin flip must drop+remount the client half even when the
 * clientJs source string is identical. Exercises the extracted pure helper
 * pinSnapshotDiff (slugs needing drop on chrome pin-record change).
 */
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'
import { readFileSync } from 'node:fs'

registerHooks({
  resolve(specifier, context, nextResolve) {
    // antd is a bundler (Vite) dependency whose es build uses extensionless
    // relative imports raw Node ESM cannot resolve. The node selfcheck only
    // exercises pinSnapshotDiff and never touches antd, so map it to a no-op stub.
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

const { pinSnapshotDiff } = await import(
  pathToFileURL(joinPath(process.cwd(), 'apps/desktop/src/renderer/src/slots/pluginUiLoader.ts')).href
)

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

// same source + changed pins -> drop
{
  const prev = new Map([['demo', '{"nav":true}']])
  const next = { demo: { nav: false } }
  const drops = pinSnapshotDiff(prev, next)
  check('changed pins -> drop', drops.length === 1 && drops[0] === 'demo')
}

// unchanged -> none (same source, same pins)
{
  const prev = new Map([['demo', '{"nav":true}']])
  const next = { demo: { nav: true } }
  check('unchanged pins -> none', pinSnapshotDiff(prev, next).length === 0)
}

// missing vs {} both stable: slug never pinned (prev absent) + empty record
{
  const prev = new Map() // demo absent
  const next = { demo: {} }
  check('missing vs {} stable (prev absent, next {})', pinSnapshotDiff(prev, next).length === 0)
}

// missing vs {} both stable: prev empty record, next absent slug
{
  const prev = new Map([['demo', '{}']])
  const next = {} // demo absent
  check('missing vs {} stable (prev {}, next absent)', pinSnapshotDiff(prev, next).length === 0)
}

// genuine new slug with real pins -> drop (it is a change, reconcile only
// acts on already-mounted slugs so this never drops a fresh mount)
{
  const prev = new Map()
  const next = { fresh: { nav: true } }
  check('new slug with pins -> drop', pinSnapshotDiff(prev, next).join() === 'fresh')
}

// ── Static source checks: reconcile wiring (Slice E) ──
const src = readFileSync(
  joinPath(process.cwd(), 'apps/desktop/src/renderer/src/slots/pluginUiLoader.ts'),
  'utf8',
)

// 2a. per-slug in-flight mount guard present
check('reconcile has in-flight mount map',
  /mountInflight\s*=\s*new Map<string,\s*Promise<void>>\(\)/.test(src))
check('reconcile awaits existing in-flight mount',
  /const existing = mountInflight.get\(row\.slug\)[\s\S]*?await existing/.test(src))

// 2b. fail-open early return keeps live UIs (never proceeds with rows=[])
check('reconcile fail-open early return',
  /if \(!res\?\.ok \|\| !Array\.isArray\(res\.value\)\)\s*\{[\s\S]*?console\.warn\([\s\S]*?keeping live UIs[\s\S]*?return\s*\}/.test(src))

// 2c. pinSnapshotDiff wired into reconcilePluginUi (no dead export)
check('pinSnapshotDiff called by reconcilePluginUi',
  /reconcilePluginUi\([\s\S]*?pinSnapshotDiff\(lastPinsSnapshot,\s*cachedChromePins\.pins\)/.test(src))

// 2d. FIX 15: the dead pluginTodo compat surface is gone. preload/env.d.ts no
// longer define api.pluginTodo*, so a `ctx.fatiao.todo.*` call would silently
// resolve undefined forever. Nothing in this module may advertise it again.
check('no dead pluginTodo API surface', !/pluginTodo/.test(src))
check('fatiao namespace has no todo section', !/\btodo:\s*\{/.test(src))

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)