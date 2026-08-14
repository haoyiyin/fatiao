#!/usr/bin/env node
/**
 * escalation selfcheck — run:
 *   node apps/desktop/src/main/agent/escalation.selfcheck.mjs
 *
 * Imports the REAL approvalQueue.ts via Node typeless ESM (same mechanism as
 * approvalQueue.ttl.selfcheck.mjs). Injects a controllable clock via
 * __setNowFnForTest so grant TTL expiry is exercised without a real 10-minute
 * timer.
 */
import {
  APPROVAL_TTL_MS,
  __setNowFnForTest,
  isWiderThan,
  beginApprovalRunContext,
  endApprovalRunContext,
  requestEscalation,
  resolveApproval,
  consumeEscalationGrant,
  listEscalationGrants,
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

  // ── isWiderThan full matrix ──
  check(isWiderThan('read-only', 'workspace-write') === true, 'read-only → workspace-write wider')
  check(isWiderThan('read-only', 'danger-full-access') === true, 'read-only → danger-full-access wider')
  check(isWiderThan('workspace-write', 'danger-full-access') === true, 'workspace-write → danger-full-access wider')
  check(isWiderThan('read-only', 'read-only') === false, 'same mode not wider')
  check(isWiderThan('workspace-write', 'workspace-write') === false, 'same mode not wider')
  check(isWiderThan('danger-full-access', 'danger-full-access') === false, 'same mode not wider')
  check(isWiderThan('workspace-write', 'read-only') === false, 'narrowing not wider')
  check(isWiderThan('danger-full-access', 'workspace-write') === false, 'narrowing not wider')
  check(isWiderThan('danger-full-access', 'read-only') === false, 'narrowing not wider')

  // ── missing ctx → rejected ──
  const missing = requestEscalation('missing-run', {
    requestedMode: 'danger-full-access',
    justification: 'j',
    argsHash: 'h',
  })
  check((await missing) === 'rejected', 'missing ctx → rejected')

  // ── non-widening → rejected, no pending item ──
  beginApprovalRunContext('sN', 'runN', emit, { sandbox: 'workspace-write', approval: 'ask' })
  const dNon = requestEscalation('runN', {
    requestedMode: 'workspace-write',
    justification: 'same mode',
    argsHash: 'hN',
  })
  check((await dNon) === 'rejected', 'non-widening → rejected')
  check(listPending().filter((i) => i.runId === 'runN').length === 0, 'non-widening parks no item')
  endApprovalRunContext('runN')

  // ── widening → parks + event carries escalation payload ──
  beginApprovalRunContext('sW', 'runW', emit, { sandbox: 'workspace-write', approval: 'ask' })
  const dW = requestEscalation('runW', {
    requestedMode: 'danger-full-access',
    justification: 'need write',
    argsHash: 'hashW',
  })
  const itemsW = listPending().filter((i) => i.runId === 'runW')
  check(itemsW.length === 1, 'widening escalation parked')
  check(itemsW[0].escalation?.requestedMode === 'danger-full-access', 'pending item carries escalation payload')
  const evW = events.filter((e) => e.runId === 'runW' && e.reason === 'escalation')
  check(evW.length === 1, 'escalation event emitted')
  check(evW[0].escalation?.argsHash === 'hashW', 'event carries escalation argsHash')
  check(evW[0].requestId === itemsW[0].id, 'event requestId matches parked item')

  const resApprove = resolveApproval(itemsW[0].id, true)
  check(resApprove.ok === true, 'approve escalation → ok:true')
  check((await dW) === 'approved', 'escalation promise approved')
  const grantsW = listEscalationGrants('runW')
  check(grantsW.length === 1, 'one grant stored')
  check(grantsW[0].argsHash === 'hashW' && grantsW[0].used === false, 'grant stored {argsHash, used:false}')

  const g1 = consumeEscalationGrant('runW', 'hashW')
  check(g1?.argsHash === 'hashW', 'consume returns matching grant')
  const g2 = consumeEscalationGrant('runW', 'hashW')
  check(g2 === undefined, 'second consume → undefined (one-shot)')

  endApprovalRunContext('runW')
  check(listEscalationGrants('runW').length === 0, 'end run clears grants')

  // ── cap: 4th approved escalation → treated rejected ──
  beginApprovalRunContext('sC', 'runC', emit, { sandbox: 'workspace-write', approval: 'ask' })
  const decisions = []
  for (let i = 0; i < 4; i++) {
    decisions.push(
      requestEscalation('runC', {
        requestedMode: 'danger-full-access',
        justification: `j${i}`,
        argsHash: `h${i}`,
      }),
    )
  }
  const itemsC = listPending().filter((i) => i.runId === 'runC')
  check(itemsC.length === 4, 'four escalation items parked')
  for (let i = 0; i < 3; i++) {
    const r = resolveApproval(itemsC[i].id, true)
    check(r.ok === true, `approve ${i} → ok:true`)
  }
  const r4 = resolveApproval(itemsC[3].id, true)
  check(r4.ok === false, '4th approval → ok:false (cap)')
  check(
    r4.message === 'escalation limit reached for this run; the command was not escalated to "danger-full-access"',
    'cap rejection text states the escalation limit',
  )
  check(listEscalationGrants('runC').length === 3, 'cap holds at 3 grants')
  check((await decisions[3]) === 'rejected', '4th promise rejected')
  check((await decisions[0]) === 'approved', '1st promise approved')
  endApprovalRunContext('runC')

  // ── expiry: clock advance → consume purges + undefined ──
  beginApprovalRunContext('sX', 'runX', emit, { sandbox: 'workspace-write', approval: 'ask' })
  const dX = requestEscalation('runX', {
    requestedMode: 'danger-full-access',
    justification: 'j',
    argsHash: 'hx',
  })
  const itX = listPending().find((i) => i.runId === 'runX')
  check(itX != null, 'expiry escalation parked')
  check(resolveApproval(itX.id, true).ok === true, 'approve before expiry → ok:true')
  check(listEscalationGrants('runX').length === 1, 'grant present before expiry')
  now += APPROVAL_TTL_MS + 1
  const consumedX = consumeEscalationGrant('runX', 'hx')
  check(consumedX === undefined, 'consume after expiry → undefined (purged)')
  check(listEscalationGrants('runX').length === 0, 'expired grant purged from store')
  await dX
  endApprovalRunContext('runX')

  // ── approval 'never' → deterministic reject, no prompt ──
  beginApprovalRunContext('sN', 'runN', () => {}, {
    sandbox: 'workspace-write',
    approval: 'never',
  })
  const nPendingBefore = listPending().length
  const neverRes = await requestEscalation('runN', {
    requestedMode: 'danger-full-access',
    justification: 'need it',
    argsHash: 'hn',
  })
  check(neverRes === 'rejected', "approval 'never' rejects escalation")
  check(listPending().length === nPendingBefore, "'never' parks nothing")
  endApprovalRunContext('runN')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
