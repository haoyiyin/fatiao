#!/usr/bin/env node
/**
 * stepsGate selfcheck — run:
 *   node apps/desktop/src/main/agent/stepsGate.selfcheck.mjs
 *
 * Exercises the REAL host.ts gate via Node typeless ESM. host.ts imports
 * registry/bridgePolicy/approvalQueue with extensionless relative specifiers
 * (typecheck-clean under bundler resolution), which host node ESM cannot
 * resolve — a tiny resolve hook maps those to `.ts` (same mechanism as
 * refineLoop.selfcheck.mjs). bridgePolicy pulls path+fs, approvalQueue pulls
 * crypto only, so no electron is loaded.
 */
import { registerHooks } from 'node:module'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
const { beginApprovalRunContext, endApprovalRunContext, resolveApproval } = await import('./approvalQueue.ts')
const { registerActionTools } = await import('../tools/actionTools.ts')
const { setActionsDataRoot, upsertAction } = await import('../actions/actionsStore.ts')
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
  name: 'clipboard.get',
  description: 'selfcheck free tool',
  schema: { safeParse: () => ({ success: true, data: {} }) },
  fn: () => ({ ok: true, value: 'clip-ok' }),
})

register({
  name: 'mouse.moveTo',
  description: 'selfcheck gated tool',
  schema: { safeParse: () => ({ success: true, data: {} }) },
  fn: () => ({ ok: true, value: 'moved-ok' }),
})

registerActionTools()
const dataRoot = mkdtempSync(join(tmpdir(), 'stepsgate-'))
setActionsDataRoot(dataRoot)
upsertAction({ id: 'nested-gated', title: 'n', steps: [{ toolId: 'mouse.moveTo', args: { x: 1 } }] })

async function run_() {
  // ── denyList → rejected (hard reject throws) ──
  let deniedThrew = false
  try {
    await run('g', { steps: [{ name: 'process.kill', args: {} }] })
  } catch (e) {
    deniedThrew = /process\.kill|Denied/.test(String(e?.message ?? e))
  }
  check(deniedThrew, 'denyList step rejected (throws)')

  // ── gated step without approval context → fails closed ──
  const gated = await run('g', {
    runId: 'no-ctx',
    steps: [{ name: 'mouse.moveTo', args: {} }],
  })
  check(gated.ok === false, 'gated step without context fails closed')
  check(gated.message === FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO, 'gated step without context denies E_SANDBOX_DENIED_RO')

  // ── read-only gated step → hard deny (no park, E_SANDBOX_DENIED_RO copy) ──
  const emittedRO = []
  beginApprovalRunContext('g', 'ctx-ro', (e) => emittedRO.push(e), {
    sandbox: 'read-only',
    approval: 'ask',
  })
  const roGated = await run('g', {
    runId: 'ctx-ro',
    steps: [{ name: 'mouse.moveTo', args: {} }],
  })
  check(roGated.ok === false, 'read-only gated step denied')
  check(
    roGated.message === FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO,
    'read-only gated message is E_SANDBOX_DENIED_RO copy',
  )
  check(roGated.steps[0]?.ok === false, 'read-only gated step marked failed')
  check(emittedRO.length === 0, 'read-only gated step does not park (no approval event)')

  // ── read-only × write-ish Stage-1 tool → deny ──
  const roInstall = await run('g', {
    runId: 'ctx-ro',
    steps: [{ name: 'skill.installGithub', args: {} }],
  })
  check(roInstall.ok === false, 'read-only denies skill.installGithub step')
  check(
    roInstall.message === FatiaoErrorMessageZh.E_SANDBOX_DENIED_RO,
    'read-only skill.installGithub message is E_SANDBOX_DENIED_RO copy',
  )
  endApprovalRunContext('ctx-ro')

  // ── free Stage-1 step → runs ──
  const free = await run('g', { steps: [{ name: 'clipboard.get', args: {} }] })
  check(free.ok === true, 'free Stage-1 step runs')
  check(free.steps[0]?.value === 'clip-ok', 'free step returns value')

  // ── begin context + gated step → parks; resolveApproval → proceeds ──
  const emitted = []
  beginApprovalRunContext('g', 'ctx-run', (e) => emitted.push(e), { sandbox: 'workspace-write', approval: 'ask' })
  let parkedResolved = false
  const parked = run('g', {
    runId: 'ctx-run',
    steps: [{ name: 'mouse.moveTo', args: {} }],
  }).then((r) => {
    parkedResolved = true
    return r
  })
  await new Promise((r) => setTimeout(r, 20))
  check(parkedResolved === false, 'gated step parks with approval context (promise pending)')
  check(emitted[0]?.kind === 'approval', 'approval event emitted to renderer')
  const resolved = resolveApproval(emitted[0]?.requestId, true)
  check(resolved.ok === true, 'resolveApproval accepts pending request')
  const parkedResult = await parked
  check(parkedResolved === true, 'gated step proceeds after approval')
  check(
    parkedResult.ok === true && parkedResult.steps[0]?.value === 'moved-ok',
    'gated step runs approved tool',
  )
  endApprovalRunContext('ctx-run')

  // ── end context rejects pending approval ──
  beginApprovalRunContext('g', 'ctx-run-end', () => {}, { sandbox: 'workspace-write', approval: 'ask' })
  const rejected = run('g', {
    runId: 'ctx-run-end',
    steps: [{ name: 'mouse.moveTo', args: {} }],
  })
  endApprovalRunContext('ctx-run-end')
  const rejectedResult = await rejected
  check(rejectedResult.ok === false, 'end context rejects pending gated step')
  check(/approval rejected/.test(rejectedResult.message ?? ''), 'end context rejection is clear')

  // ── action.run step inside steps-mode: ctx threaded into nested chain ──
  const emitted2 = []
  beginApprovalRunContext('g', 'ctx-run-nested', (e) => emitted2.push(e), { sandbox: 'workspace-write', approval: 'ask' })
  const nested = run('g', {
    runId: 'ctx-run-nested',
    steps: [{ name: 'action.run', args: { actionId: 'nested-gated', params: {} } }],
  })
  await new Promise((r) => setTimeout(r, 20))
  check(emitted2[0]?.kind === 'approval', 'steps-mode action.run itself parks (Stage-2)')
  resolveApproval(emitted2[0]?.requestId, true)
  await new Promise((r) => setTimeout(r, 20))
  check(emitted2[1]?.kind === 'approval', 'nested gated step parks (ctx threaded from host.ts)')
  resolveApproval(emitted2[1]?.requestId, true)
  const nestedResult = await nested
  check(nestedResult.ok === true, 'action.run chain in steps-mode proceeds after approvals')
  check(
    nestedResult.steps[0]?.value?.steps?.[0]?.value === 'moved-ok',
    'nested gated step executed approved tool',
  )
  endApprovalRunContext('ctx-run-nested')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run_().catch((err) => {
  console.error(err)
  process.exit(1)
})
