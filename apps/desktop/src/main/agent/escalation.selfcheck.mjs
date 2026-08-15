#!/usr/bin/env node
/**
 * escalation selfcheck — run:
 *   node apps/desktop/src/main/agent/escalation.selfcheck.mjs
 *
 * Step 4 two-tier assertions over the REAL approvalQueue.ts:
 *   approval 'never' → requestEscalation resolves 'approved' (direct passthrough)
 *   approval 'ask'   → requestEscalation parks + emits an approval event
 * The escalation object is the whole command ({ argsHash, justification }) —
 * no requestedMode anywhere.
 */
import {
  APPROVAL_TTL_MS,
  __setNowFnForTest,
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

  // ── missing ctx → rejected ──
  const missing = requestEscalation('missing-run', {
    justification: 'j',
    argsHash: 'h',
  })
  check((await missing) === 'rejected', 'missing ctx → rejected')

  // ── 'ask' → park + event carries escalation payload (no requestedMode) ──
  beginApprovalRunContext('sA', 'runA', emit, { approval: 'ask' })
  const dA = requestEscalation('runA', {
    justification: 'need write',
    argsHash: 'hashA',
  })
  const itemsA = listPending().filter((i) => i.runId === 'runA')
  check(itemsA.length === 1, "'ask' escalation parked")
  check(itemsA[0].escalation?.argsHash === 'hashA', 'pending item carries argsHash')
  check(itemsA[0].escalation?.justification === 'need write', 'pending item carries justification')
  check(itemsA[0].escalation?.requestedMode === undefined, 'pending item has no requestedMode')
  const evA = events.filter((e) => e.runId === 'runA' && e.reason === 'escalation')
  check(evA.length === 1, 'escalation event emitted')
  check(evA[0].escalation?.argsHash === 'hashA', 'event carries escalation argsHash')
  check(evA[0].escalation?.requestedMode === undefined, 'event carries no requestedMode')
  check(evA[0].requestId === itemsA[0].id, 'event requestId matches parked item')

  const resApprove = resolveApproval(itemsA[0].id, true)
  check(resApprove.ok === true, 'approve escalation → ok:true')
  check((await dA) === 'approved', 'escalation promise approved')
  const grantsA = listEscalationGrants('runA')
  check(grantsA.length === 1, 'one grant stored')
  check(grantsA[0].argsHash === 'hashA' && grantsA[0].used === false, 'grant stored {argsHash, used:false}')
  check(grantsA[0].requestedMode === undefined, 'grant has no requestedMode')

  const g1 = consumeEscalationGrant('runA', 'hashA')
  check(g1?.argsHash === 'hashA', 'consume returns matching grant')
  const g2 = consumeEscalationGrant('runA', 'hashA')
  check(g2 === undefined, 'second consume → undefined (one-shot)')

  endApprovalRunContext('runA')
  check(listEscalationGrants('runA').length === 0, 'end run clears grants')

  // ── cap: 4th approved escalation → treated rejected ──
  beginApprovalRunContext('sC', 'runC', emit, { approval: 'ask' })
  const decisions = []
  for (let i = 0; i < 4; i++) {
    decisions.push(
      requestEscalation('runC', {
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
    r4.message === 'escalation limit reached for this run; the command was not approved',
    'cap rejection text (no mode)',
  )
  check(listEscalationGrants('runC').length === 3, 'cap holds at 3 grants')
  check((await decisions[3]) === 'rejected', '4th promise rejected')
  check((await decisions[0]) === 'approved', '1st promise approved')
  endApprovalRunContext('runC')

  // ── expiry: clock advance → consume purges + undefined ──
  beginApprovalRunContext('sX', 'runX', emit, { approval: 'ask' })
  const dX = requestEscalation('runX', {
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

  // ── approval 'never' → direct approved, no prompt ──
  beginApprovalRunContext('sN', 'runN', () => {}, { approval: 'never' })
  const nPendingBefore = listPending().length
  const neverRes = await requestEscalation('runN', {
    justification: 'need it',
    argsHash: 'hn',
  })
  check(neverRes === 'approved', "approval 'never' → direct approved")
  check(listPending().length === nPendingBefore, "'never' parks nothing")
  endApprovalRunContext('runN')

  console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${failed} failed)`)
  if (failed > 0) process.exit(1)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
