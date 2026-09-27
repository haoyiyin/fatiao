#!/usr/bin/env node
/**
 * hostBridge.lifecycleScope selfcheck — run:
 *   node --import tsx apps/desktop/src/main/plugins/hostBridge.lifecycleScope.selfcheck.mjs
 *
 * Regression: plugin-enabled / plugin-disabled must reach ONLY the toggled
 * pack. The old broadcast delivered 'plugin-disabled' to every active pack, so
 * disabling one plugin closed desktop-pet's window and stopped automation's
 * tick. app-ready / before-quit stay broadcasts.
 */
import assert from 'node:assert/strict'
import {
  activePackBackends,
  createHostBridge,
  disposePackBackend,
  emitHostLifecycle,
} from './hostBridge.ts'

const gotA = []
const gotB = []
createHostBridge('scope-a', null).onLifecycle((e) => gotA.push(e.type))
createHostBridge('scope-b', null).onLifecycle((e) => gotB.push(e.type))

await emitHostLifecycle({ type: 'plugin-disabled', slug: 'scope-b' })
assert.deepEqual(gotA, [], 'slug-scoped disable: pack a receives nothing')
assert.deepEqual(gotB, ['plugin-disabled'], 'slug-scoped disable: pack b receives it')

await emitHostLifecycle({ type: 'plugin-enabled', slug: 'scope-a' })
assert.deepEqual(gotA, ['plugin-enabled'], 'slug-scoped enable reaches only pack a')
assert.deepEqual(gotB, ['plugin-disabled'], 'slug-scoped enable does not reach pack b')

await emitHostLifecycle({ type: 'app-ready' })
assert.deepEqual(gotA, ['plugin-enabled', 'app-ready'], 'app-ready broadcasts to a')
assert.deepEqual(gotB, ['plugin-disabled', 'app-ready'], 'app-ready broadcasts to b')

await emitHostLifecycle({ type: 'before-quit' })
assert.deepEqual(gotA, ['plugin-enabled', 'app-ready', 'before-quit'], 'before-quit broadcasts to a')
assert.deepEqual(gotB, ['plugin-disabled', 'app-ready', 'before-quit'], 'before-quit broadcasts to b')

// Unknown slug must be a no-op (not a broadcast).
await emitHostLifecycle({ type: 'plugin-disabled', slug: 'scope-missing' })
assert.deepEqual(gotA, ['plugin-enabled', 'app-ready', 'before-quit'], 'unknown slug: a untouched')
assert.deepEqual(gotB, ['plugin-disabled', 'app-ready', 'before-quit'], 'unknown slug: b untouched')

await disposePackBackend('scope-a')
await disposePackBackend('scope-b')
assert.ok(!activePackBackends.has('scope-a') && !activePackBackends.has('scope-b'), 'cleanup')

console.log('hostBridge.lifecycleScope selfcheck: PASSED (slug-scoped toggles, broadcast kept)')
