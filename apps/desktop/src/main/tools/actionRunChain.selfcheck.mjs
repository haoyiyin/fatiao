#!/usr/bin/env node
/**
 * actionRunChain selfcheck — run:
 *   node apps/desktop/src/main/tools/actionRunChain.selfcheck.mjs
 *
 * Exercises the REAL action.run executor (actionTools.ts) via Node typeless ESM.
 * Same loader mechanism as stepsGate.selfcheck.mjs: extensionless relative
 * specifiers resolve to `.ts`. actionTools pulls registry/denyList/actionsStore/
 * bridgePolicy/approvalQueue only (path+fs+crypto+zod), so no electron is loaded.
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

const { registerActionTools } = await import('./actionTools.ts')
const { register, getTool } = await import('./registry.ts')
const { setActionsDataRoot, upsertAction } = await import('../actions/actionsStore.ts')
const { beginApprovalRunContext, endApprovalRunContext, resolveApproval } = await import('../agent/approvalQueue.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const fakeSchema = { safeParse: () => ({ success: true, data: {} }) }

// Gated Stage-3 step (mouse.moveTo → risk 'input', requiresApproval true).
register({
  name: 'mouse.moveTo',
  description: 'selfcheck gated step',
  schema: fakeSchema,
  fn: () => ({ ok: true, value: 'moved-ok' }),
})

// Free Stage-1 step.
register({
  name: 'clipboard.get',
  description: 'selfcheck free step',
  schema: fakeSchema,
  fn: () => ({ ok: true, value: 'clip-ok' }),
})

registerActionTools()

const dataRoot = mkdtempSync(join(tmpdir(), 'actionrun-'))
setActionsDataRoot(dataRoot)

upsertAction({ id: 'gated', title: 'g', steps: [{ toolId: 'mouse.moveTo', args: { x: 1 } }] })
upsertAction({ id: 'free', title: 'f', steps: [{ toolId: 'clipboard.get', args: {} }] })
upsertAction({ id: 'deny', title: 'd', steps: [{ toolId: 'process.kill', args: {} }] })
upsertAction({ id: 'unbridged', title: 'u', steps: [{ toolId: 'not.bridged', args: {} }] })

const actionRun = getTool('action.run').fn

async function run_() {
  // ── denyList step inside chain → throws ──
  let deniedThrew = false
  try {
    await actionRun({ actionId: 'deny', params: {} }, { runId: 'x' })
  } catch (e) {
    deniedThrew = /Denied tool: process\.kill/.test(String(e?.message ?? e))
  }
  check(deniedThrew, 'denyList step inside chain throws')

  // ── gated step without approval context → fails closed ──
  const noCtx = await actionRun({ actionId: 'gated', params: {} }, { runId: 'no-ctx' })
  check(noCtx.ok === false, 'gated step without context fails closed')
  check(/只读沙箱/.test(noCtx.message ?? ''), 'gated rejection message is E_SANDBOX_DENIED_RO copy')

  // ── non-bridged step → whole chain rejected (approval-bypass guard) ──
  const unbridged = await actionRun({ actionId: 'unbridged', params: {} }, { runId: 'x' })
  check(unbridged.ok === false, 'non-bridged step rejected')
  check(/tool not allowed in action: not\.bridged/.test(unbridged.message ?? ''), 'non-bridged rejection message clear')

  // ── free Stage-1 step → runs ──
  const free = await actionRun({ actionId: 'free', params: {} }, {})
  check(free.ok === true, 'free Stage-1 step runs')
  check(free.value?.steps?.[0]?.value === 'clip-ok', 'free step returns value')

  // ── begin context + gated step → parks; resolveApproval → proceeds ──
  const emitted = []
  beginApprovalRunContext('g', 'ctx-run', (e) => emitted.push(e), { sandbox: 'workspace-write', approval: 'ask' })
  let parkedResolved = false
  const parked = actionRun({ actionId: 'gated', params: {} }, { runId: 'ctx-run' }).then((r) => {
    parkedResolved = true
    return r
  })
  await new Promise((r) => setTimeout(r, 20))
  check(parkedResolved === false, 'gated step parks with approval context')
  check(emitted[0]?.kind === 'approval', 'approval event emitted to renderer')
  const resolved = resolveApproval(emitted[0]?.requestId, true)
  check(resolved.ok === true, 'resolveApproval accepts pending request')
  const parkedResult = await parked
  check(parkedResolved === true, 'gated step proceeds after approval')
  check(
    parkedResult.ok === true && parkedResult.value?.steps?.[0]?.value === 'moved-ok',
    'gated step runs approved tool',
  )
  endApprovalRunContext('ctx-run')

  // ── denial → aborts chain ──
  let emittedDeny = null
  beginApprovalRunContext('g', 'ctx-run-deny', (e) => { emittedDeny = e }, { sandbox: 'workspace-write', approval: 'ask' })
  const denyP = actionRun({ actionId: 'gated', params: {} }, { runId: 'ctx-run-deny' })
  await new Promise((r) => setTimeout(r, 20))
  check(emittedDeny?.kind === 'approval', 'approval emitted for denial test')
  resolveApproval(emittedDeny.requestId, false)
  const denyResult = await denyP
  check(denyResult.ok === false, 'denial aborts chain')
  check(/tool approval rejected: mouse\.moveTo/.test(denyResult.message ?? ''), 'denial message is clear')
  endApprovalRunContext('ctx-run-deny')

  // ── end context rejects pending approval ──
  beginApprovalRunContext('g', 'ctx-run-end', () => {}, { sandbox: 'workspace-write', approval: 'ask' })
  const pendingEnd = actionRun({ actionId: 'gated', params: {} }, { runId: 'ctx-run-end' })
  endApprovalRunContext('ctx-run-end')
  const endedResult = await pendingEnd
  check(endedResult.ok === false, 'end context rejects pending gated step')
  check(/tool approval rejected: mouse\.moveTo/.test(endedResult.message ?? ''), 'end context rejection is clear')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run_().catch((err) => {
  console.error(err)
  process.exit(1)
})
