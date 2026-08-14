#!/usr/bin/env node
/**
 * approvalQueue TTL selfcheck — run:
 *   node apps/desktop/src/main/agent/approvalQueue.ttl.selfcheck.mjs
 *
 * Imports the REAL approvalQueue.ts via Node typeless ESM (same mechanism as
 * approvalQueue.concurrent.selfcheck.mjs). Injects a controllable clock via
 * __setNowFnForTest so the lazy expiry sweep is exercised without waiting for
 * the real 10-minute setTimeout.
 *
 * The setTimeout expiry path is NOT exercised here: APPROVAL_TTL_MS is a const
 * (not overridable), and a real-clock timer would keep the process alive for
 * the full TTL. It shares the same expireApproval() body as the lazy sweep.
 */
import {
  APPROVAL_TTL_MS,
  __setNowFnForTest,
  beginApprovalRunContext,
  endApprovalRunContext,
  requestApproval,
  resolveApproval,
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

async function run() {
  let now = 1_000_000
  __setNowFnForTest(() => now)

  const events = []
  const emit = (e) => events.push(e)

  beginApprovalRunContext('sT', 'runT', emit, { sandbox: 'workspace-write', approval: 'ask' })
  const decision = requestApproval('runT', { toolName: 'rm', args: {}, risk: 'mutate' })
  const item = listPending().find((i) => i.runId === 'runT')
  check(item != null, 'item parked in pending')

  // advance clock past TTL
  now += APPROVAL_TTL_MS + 1

  const res = resolveApproval(item.id, true)
  check(res.ok === false, 'resolveApproval on expired id → ok:false')
  check(res.message === 'unknown or expired approval request', 'expired id message matches')
  check(listPending().length === 0, 'pending empty after expiry')
  check((await decision) === 'rejected', 'parked promise resolved rejected')

  const expiredEvents = events.filter((e) => e.kind === 'approval-expired')
  check(expiredEvents.length === 1, 'exactly one approval-expired event')
  const ev = expiredEvents[0]
  check(ev?.runId === 'runT', 'expiry event carries runId')
  check(ev?.requestId === item.id, 'expiry event carries requestId')
  check(ev?.sessionId === 'sT', 'expiry event carries sessionId')

  // absent id (never parked) → same failure message
  const resAbsent = resolveApproval('does-not-exist', true)
  check(resAbsent.ok === false && resAbsent.message === 'unknown or expired approval request', 'absent id → ok:false + message')

  endApprovalRunContext('runT')
  check(listPending().length === 0, 'no leak after end runT')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
