#!/usr/bin/env node
/**
 * approvalQueue concurrency selfcheck — run:
 *   node apps/desktop/src/main/agent/approvalQueue.concurrent.selfcheck.mjs
 *
 * Imports the REAL approvalQueue.ts via Node typeless ESM (same mechanism as
 * harnessTools.selfcheck.mjs). approvalQueue.ts has only a `crypto` builtin
 * and type-only imports at runtime, so no resolve hook is needed.
 */
import {
  beginApprovalRunContext,
  endApprovalRunContext,
  requestApproval,
  resolveApproval,
  resolveAllForRun,
  listPending,
} from './approvalQueue.ts'

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const noop = () => {}

async function run() {
  // ── Core concurrency fix ──
  beginApprovalRunContext('sA', 'runA', noop, { sandbox: 'workspace-write', approval: 'ask' })
  const pA1 = requestApproval('runA', { toolName: 'a', args: {}, risk: 'mutate' })
  check(listPending().length === 1, 'A ask parks first request')

  beginApprovalRunContext('sB', 'runB', noop, { sandbox: 'danger-full-access', approval: 'never' })
  // Old bug: a concurrent run's context would cross-approve A's NEXT gated call.
  const pA2 = requestApproval('runA', { toolName: 'a2', args: {}, risk: 'mutate' })
  check(listPending().length === 2, 'A request after B begin still parks (no cross-approve)')

  const bDecision = await requestApproval('runB', { toolName: 'b', args: {}, risk: 'mutate' })
  check(bDecision === 'rejected', "B 'never' deterministically rejects its own request (no auto-approve)")

  endApprovalRunContext('runA')
  check((await pA1) === 'rejected', 'A1 rejected on end A')
  check((await pA2) === 'rejected', 'A2 rejected on end A')
  check(listPending().length === 0, 'no leak after end A')

  endApprovalRunContext('runB')
  check(listPending().length === 0, 'clean after end B')

  // ── Fail closed: missing context ──
  const missing = await requestApproval('runX', { toolName: 'x', args: {}, risk: 'mutate' })
  check(missing === 'rejected', 'missing context fails closed')

  // ── resolveApproval still per-run off the Map ──
  beginApprovalRunContext('sC', 'runC', noop, { sandbox: 'workspace-write', approval: 'ask' })
  const pC = requestApproval('runC', { toolName: 'c', args: {}, risk: 'mutate' })
  const itemC = listPending().find((i) => i.runId === 'runC')
  const resC = resolveApproval(itemC.id, true)
  check(resC.ok === true, 'resolveApproval finds item')
  check((await pC) === 'approved', 'resolveApproval approves')
  endApprovalRunContext('runC')

  // ── resolveAllForRun still per-run ──
  beginApprovalRunContext('sD', 'runD', noop, { sandbox: 'workspace-write', approval: 'ask' })
  const pD1 = requestApproval('runD', { toolName: 'd1', args: {}, risk: 'mutate' })
  const pD2 = requestApproval('runD', { toolName: 'd2', args: {}, risk: 'mutate' })
  const nD = resolveAllForRun('sD', 'runD', false)
  check(nD === 2, 'resolveAllForRun counts 2')
  check((await pD1) === 'rejected', 'resolveAllForRun rejects D1')
  check((await pD2) === 'rejected', 'resolveAllForRun rejects D2')
  endApprovalRunContext('runD')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
