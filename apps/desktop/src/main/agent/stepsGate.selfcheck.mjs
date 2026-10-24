#!/usr/bin/env node
/**
 * stepsGate selfcheck — run:
 *   node apps/desktop/src/main/agent/stepsGate.selfcheck.mjs
 *
 * Exercises the REAL host.ts gate via Node typeless ESM. host.ts imports
 * registry/bridgePolicy with extensionless relative specifiers
 * (typecheck-clean under bundler resolution), which host node ESM cannot
 * resolve — a tiny resolve hook maps those to `.ts` (same mechanism as
 * refineLoop.selfcheck.mjs). bridgePolicy pulls path+fs, so no electron is loaded.
 */
import { registerHooks } from 'node:module'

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

const { run } = await import('./host.ts')
const { register } = await import('../tools/registry.ts')
const { FatiaoErrorMessageZh } = await import('@fatiao/shared')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

// Free Stage-1 tool so the "free step runs" path can invoke the real registry.
// Type is erased at runtime; registry only calls def.schema.safeParse(args).
register({
  name: 'skill.list',
  description: 'selfcheck free tool',
  schema: { safeParse: () => ({ success: true, data: {} }) },
  fn: () => ({ ok: true, value: 'clip-ok' }),
})

// Plugin instance tools are allowed by policy.
register({
  name: 'plugin.demo.free',
  description: 'selfcheck free plugin instance tool',
  schema: { safeParse: () => ({ success: true, data: {} }) },
  fn: () => ({ ok: true, value: 'free-ok' }),
})

async function run_() {
  // ── denyList → rejected (hard reject throws) ──
  let deniedThrew = false
  try {
    await run('g', { steps: [{ name: 'process.kill', args: {} }] })
  } catch (e) {
    deniedThrew = /process\.kill|Denied/.test(String(e?.message ?? e))
  }
  check(deniedThrew, 'denyList step rejected (throws)')

  // ── plugin instance tool is allowed ──
  const freeInstance = await run('g', {
    runId: 'no-ctx',
    steps: [{ name: 'plugin.demo.free', args: {} }],
  })
  check(freeInstance.ok === true, 'plugin instance tool allowed')
  check(freeInstance.steps[0]?.value === 'free-ok', 'plugin instance free step returns value')

  // ── unbridged tool → hard deny ──
  // Policy no longer keeps a stage allowlist: a tool that is not registered
  // simply cannot resolve, which is the same fail-closed outcome (never runs).
  const roGated = await run('g', { steps: [{ name: 'unknown.unbridged', args: {} }] })
  check(roGated.ok === false, 'unbridged tool denied')
  check(/Unknown tool|denied/i.test(roGated.message ?? ''), 'unbridged tool returns deny message')
  check(roGated.steps[0]?.ok === false, 'unbridged tool step marked failed')

  // ── free Stage-1 step → runs ──
  const free = await run('g', { steps: [{ name: 'skill.list', args: {} }] })
  check(free.ok === true, 'free Stage-1 step runs')
  check(free.steps[0]?.value === 'clip-ok', 'free step returns value')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run_().catch((err) => {
  console.error(err)
  process.exit(1)
})
