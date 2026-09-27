#!/usr/bin/env node
/**
 * plugins/hostBridge LLM-port guard selfcheck — run:
 *   node apps/desktop/src/main/plugins/hostBridgeLlmGuard.selfcheck.mjs
 *
 * Pins the raised per-pack LLM in-flight cap (MAX_LLM_HOST_INFLIGHT_PER_PACK = 4)
 * and proves the REAL guard path (callHostService → callLlmHostService) accepts a
 * legitimate run-end burst (review + flush + consolidate + refineOnce) while
 * still failing closed above the cap. Imported standalone: hostBridge.ts has no
 * runtime electron/pluginManifest imports (`import type` only) and its one
 * runtime repo import (agent/agentToolRunContext) is resolved through the shim
 * below, so no electron stub is needed.
 *
 * Regression: with the old cap of 2 the memory pack's run-end learn burst hit
 * "[hostBridge] completeOnce busy: 2 LLM host call(s) already in flight …";
 * this selfcheck fails if the cap is lowered back.
 */
import { registerHooks } from 'node:module'

// hostBridge.ts imports agent/agentToolRunContext.ts at runtime (agent-seat
// ports); resolve the extensionless relative specifier to its TS source. The
// agent-seat ports themselves are not exercised by this selfcheck.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

import { pathToFileURL } from 'node:url'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

// hostBridge.ts now imports agent/agentToolRunContext.ts at runtime (agent-seat
// ports). Static imports link BEFORE registerHooks runs, so load it dynamically
// after the resolve hook is installed (same idiom as the sibling selfchecks).
const {
  callHostService,
  provideHostService,
  inflightLlmHostCalls,
  MAX_LLM_HOST_INFLIGHT_PER_PACK,
} = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), 'hostBridge.ts')).href)

let failed = 0
function check(name, cond) {
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}`)
  }
}

const SLUG = 'memory'

check('cap constant is the raised value 4', MAX_LLM_HOST_INFLIGHT_PER_PACK === 4)

// One dispatch point per service; per-test handlers swap `currentHandler`.
let currentHandler = null
provideHostService('completeOnce', (args) => currentHandler(args))
provideHostService('refineOnce', (args) => currentHandler(args))

function makeGate() {
  let release
  const gate = new Promise((r) => {
    release = r
  })
  return { gate, release }
}

// ── phase A: four concurrent completeOnce calls accepted, fifth rejected ──
{
  const { gate, release } = makeGate()
  let maxObserved = 0
  const finished = []
  currentHandler = async (args) => {
    maxObserved = Math.max(maxObserved, inflightLlmHostCalls(SLUG))
    await gate
    finished.push(args.user)
    return { ok: true, text: String(args.user) }
  }

  const four = [1, 2, 3, 4].map((n) => callHostService('completeOnce', { user: `u${n}` }, SLUG))
  check('4 concurrent completeOnce calls accepted (none busy)', inflightLlmHostCalls(SLUG) === 4)

  const fifth = await callHostService('completeOnce', { user: 'u5' }, SLUG).then(
    () => null,
    (e) => e,
  )
  check(
    '5th call fails closed with the busy rejection (limit 4 in message)',
    fifth instanceof Error && /completeOnce busy/.test(fifth.message) && /limit 4/.test(fifth.message),
  )

  const refine = await callHostService('refineOnce', { op: 'run' }, SLUG).then(
    () => null,
    (e) => e,
  )
  check(
    'refineOnce shares the same per-pack counter and is busy while 4 completeOnce are in flight',
    refine instanceof Error && /refineOnce busy/.test(refine.message),
  )

  check('counter never exceeded the cap after the rejections', inflightLlmHostCalls(SLUG) === 4)
  release()
  const resolved = await Promise.all(four)
  check(
    'all four accepted calls resolve after release',
    resolved.every((r) => r?.ok === true) && finished.length === 4,
  )
  check('max observed in-flight equals 4 (never above cap)', maxObserved === 4)
  check('slots all released back to zero', inflightLlmHostCalls(SLUG) === 0)
}

// ── phase B: mixed service burst (2 + 2) accepted; a throw frees its slot ──
{
  const { gate, release } = makeGate()
  currentHandler = async (args) => {
    await gate
    if (args.user === 'boom') throw new Error('provider exploded')
    return { ok: true, text: 'ok' }
  }
  const calls = [
    callHostService('completeOnce', { user: 'a' }, SLUG),
    callHostService('completeOnce', { user: 'b' }, SLUG),
    callHostService('refineOnce', { op: 'run' }, SLUG),
    callHostService('refineOnce', { op: 'run' }, SLUG),
  ]
  check('mixed 2 completeOnce + 2 refineOnce accepted (shared counter)', inflightLlmHostCalls(SLUG) === 4)
  release()
  await Promise.all(calls)
  check('slots released after mixed burst', inflightLlmHostCalls(SLUG) === 0)

  const boom = await callHostService('completeOnce', { user: 'boom' }, SLUG).then(
    () => null,
    (e) => e,
  )
  check('a throwing service call rejects', boom instanceof Error && /provider exploded/.test(boom.message))
  check('a throwing call still frees its slot', inflightLlmHostCalls(SLUG) === 0)
  const afterBoom = await callHostService('completeOnce', { user: 'c' }, SLUG)
  check('next call after a throw is accepted', afterBoom?.ok === true)
}

console.log(`\nhostBridgeLlmGuard.selfcheck: ${failed === 0 ? 'all passed' : `${failed} failed`}`)
if (failed > 0) process.exit(1)
