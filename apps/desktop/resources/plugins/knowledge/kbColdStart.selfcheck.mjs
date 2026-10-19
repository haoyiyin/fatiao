#!/usr/bin/env node
// Plain-node selfcheck: a cold-start `kb` tool/service call must await the
// pending runtime instead of rejecting with "dataRoot not initialized".
//
// The panel used to warm the runtime first, so tool calls on a fresh root
// failed for minutes after launch. This drives the pack's real register()
// surface with a delayed test factory and calls kbList while setDataRoot is
// still awaiting the same factory. Run:
//   node apps/desktop/resources/plugins/knowledge/kbColdStart.selfcheck.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const mod = await import(fileURLToPath(new URL('./backend.js', import.meta.url)))
const services = new Map()
const bridge = {
  require: async () => ({}),
  registerService: (name, fn) => services.set(name, fn),
  registerTool: () => {},
  registerRetrieval: () => {},
  registerIpcChannel: () => {},
  onLifecycle: () => {},
}

const root = mkdtempSync(join(tmpdir(), 'kb-cold-start-'))
let released = false
mod.__setKnowledgeFactoryForTest(async () => {
  await new Promise((r) => setTimeout(r, 50))
  released = true
  return {
    list: async () => [{ id: 'kb1', name: 'demo' }],
    status: async () => ({ state: 'ready', modelsReady: true }),
    counts: async () => ({ queued: 0, running: 0 }),
    dispose: () => {},
  }
})

try {
  mod.register(bridge)
  const pendingRoot = services.get('setDataRoot')({ root })
  // No panel warm-up: the very first store call races the pending factory.
  const rows = await services.get('kbList')()
  assert.equal(released, true, 'kbList must wait for the pending runtime')
  assert.deepEqual(rows, [{ id: 'kb1', name: 'demo' }])
  await pendingRoot
  console.log('PASS: cold-start kbList awaits the pending runtime and returns rows')
} finally {
  mod.dispose()
  mod.__setKnowledgeFactoryForTest(null)
  rmSync(root, { recursive: true, force: true })
}
