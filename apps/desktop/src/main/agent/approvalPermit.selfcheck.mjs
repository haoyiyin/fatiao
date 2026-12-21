/**
 * approvalPermit selfcheck — the Smart Gate has NO soft-boundary permit store.
 *
 * The old design recorded an `ask-pending` permit and allowed an EXACT re-issue
 * within 5 minutes (`ask-allow`). That bypass is gone: every uncovered call now
 * goes through a real blocking approval card, and the ONLY standing grants are
 * explicit `session` / `always` choices (approval memory / permanent allowlist).
 *
 * This gate pins:
 *   ① __pendingPermitCount() is always 0 — no permit store / re-issue bypass;
 *   ② an attended uncovered call emits a blocking approval_request card;
 *   ③ `once` allows that call but the exact re-issue asks AGAIN (no permit);
 *   ④ `deny` returns a real denial; the exact re-issue asks again;
 *   ⑤ `session` remembers in session memory but never crosses sessions;
 *   ⑥ `endApprovalRunContext` cancels a pending card; stale/unknown ids fail;
 *   ⑦ timeout / cancelled outcomes map to user-timeout / aborted.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalPermit.selfcheck.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const diagRoot = mkdtempSync(join(tmpdir(), 'fatiao-approval-permit-'))
process.env['FATIAO_DATA_ROOT'] = diagRoot
process.env['FATIAO_APPROVAL_RULES'] = '1'

const approvalUi = await import('./approvalUi.ts')
const guardian = await import('./approvalGuardian.ts')
const policy = await import('./approvalPolicy.ts')
const mem = await import('./approvalMemory.ts')
const {
  APPROVAL_CACHE_TTL_MS,
  __pendingPermitCount,
  __resetApprovalState,
  __setApprovalNowForTest,
  decideToolCall,
  rememberRunContext,
} = await import('./toolApproval.ts')

let passed = 0
let failed = 0
const check = (name, cond, detail) => {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0))
async function waitFor(pred, tries = 100) {
  for (let i = 0; i < tries; i++) {
    const v = pred()
    if (v) return v
    await tick()
  }
  return pred()
}

const ws = mkdtempSync(join(tmpdir(), 'fatiao-permit-ws-'))
// Deterministic Guardian outcome (escalate) so every uncovered call reaches the card.
guardian.setGuardianEvaluatorForTest(() => ({ verdict: 'escalate', reason: 'selfcheck escalate', ms: 0 }))
policy.setApprovalPolicyForTest({})

const callOf = (sid, run, command) =>
  decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command } })

// ── ① zero permit store ─────────────────────────────────────────────────────
{
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  __setApprovalNowForTest(1_000_000)
  check('permit: __pendingPermitCount is hard zero', __pendingPermitCount() === 0)
  check('permit: APPROVAL_CACHE_TTL_MS stays exported', APPROVAL_CACHE_TTL_MS === 5 * 60 * 1000)
  __setApprovalNowForTest(null)
}

// ── ②–④ real blocking card through beginApprovalRunContext/respondToApproval
{
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  const sid = 's-card'
  const run = 'r-card'
  const events = []
  rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
  approvalUi.beginApprovalRunContext(sid, run, (e) => events.push(e))

  const firstP = callOf(sid, run, 'quiet-tool --ttl')
  const req1 = await waitFor(() => events.find((e) => e.kind === 'approval_request'))
  check('card: first attended call emits approval_request', !!req1 && approvalUi.pendingApprovalCount(sid) === 1)
  check('card: request view carries once/session/always choices', req1?.approvalRequest?.allowSession === true && req1?.approvalRequest?.allowPermanent === true)
  check('card: no permit is registered while blocked', __pendingPermitCount() === 0)
  const res1 = approvalUi.respondToApproval({ requestId: req1.requestId, choice: 'once' })
  check('card: respondToApproval accepts the request', res1.ok === true)
  const first = await firstP
  check('card: "once" allows the call (source=user-allow)', first.allow === true && first.source === 'user-allow', JSON.stringify(first))
  check('card: the permit count stays zero after allow', __pendingPermitCount() === 0)

  events.length = 0
  const secondP = callOf(sid, run, 'quiet-tool --ttl')
  const req2 = await waitFor(() => events.find((e) => e.kind === 'approval_request'))
  check('no bypass: the EXACT re-issue emits a fresh card (no ask-allow permit)', !!req2 && req2.requestId !== req1.requestId)
  check('no bypass: never returns ask-pending/ask-allow', approvalUi.pendingApprovalCount(sid) === 1)
  approvalUi.respondToApproval({ requestId: req2.requestId, choice: 'deny', reason: 'not this time' })
  const denied = await secondP
  check('deny: user denial returns source=user-deny with custom reason verbatim',
    denied.allow === false && denied.source === 'user-deny' && denied.reason.includes('not this time'), JSON.stringify(denied))

  events.length = 0
  const thirdP = callOf(sid, run, 'quiet-tool --ttl')
  const req3 = await waitFor(() => events.find((e) => e.kind === 'approval_request'))
  check('no bypass: after denial the same call asks AGAIN (still no permit)', !!req3 && req3.requestId !== req2.requestId)
  approvalUi.respondToApproval({ requestId: req3.requestId, choice: 'session' })
  const third = await thirdP
  check('session: choosing session allows this call (source=user-allow)', third.allow === true && third.source === 'user-allow')

  const fourth = await callOf(sid, run, 'quiet-tool --ttl')
  check('session: the same call now hits session memory (source=memory, no card)',
    fourth.allow === true && fourth.source === 'memory', JSON.stringify(fourth))

  // another session does not inherit the session memory; it gets its own card
  const sidB = 's-card-B'
  const runB = 'r-card-B'
  const eventsB = []
  rememberRunContext(sidB, runB, { cwd: ws, approvals: 'auto', attended: true })
  approvalUi.beginApprovalRunContext(sidB, runB, (e) => eventsB.push(e))
  const bP = callOf(sidB, runB, 'quiet-tool --ttl')
  const reqB = await waitFor(() => eventsB.find((e) => e.kind === 'approval_request'))
  check('cross-session: B gets its own approval card (A memory does not leak)', !!reqB)
  approvalUi.respondToApproval({ requestId: reqB.requestId, choice: 'once' })
  const bRes = await bP
  check('cross-session: B approve-once succeeds independently', bRes.allow === true && bRes.source === 'user-allow')

  approvalUi.endApprovalRunContext(sid)
  approvalUi.endApprovalRunContext(sidB)
  check('teardown: run contexts are gone and no card remains pending',
    approvalUi.pendingApprovalCount() === 0 && !approvalUi.hasApprovalRunContext(sid))
}

// ── ⑥ stale ids and cancellation ────────────────────────────────────────────
{
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  const stale = approvalUi.respondToApproval({ requestId: 'missing-id', choice: 'once' })
  check('stale: unknown requestId is rejected', stale.ok === false)

  const sid = 's-cancel'
  const run = 'r-cancel'
  const events = []
  rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
  approvalUi.beginApprovalRunContext(sid, run, (e) => events.push(e))
  const p = callOf(sid, run, 'quiet-tool --cancel')
  const req = await waitFor(() => events.find((e) => e.kind === 'approval_request'))
  check('cancel: card is pending before teardown', !!req && approvalUi.pendingApprovalCount(sid) === 1)
  approvalUi.endApprovalRunContext(sid)
  const cancelled = await p
  check('cancel: endApprovalRunContext resolves the pending card as aborted',
    cancelled.allow === false && cancelled.source === 'aborted' && /cancelled/i.test(cancelled.reason), JSON.stringify(cancelled))
  check('cancel: pending registry is empty afterwards', approvalUi.pendingApprovalCount() === 0)
}

// ── ⑦ timeout / cancelled prompt handler outcomes ───────────────────────────
{
  __resetApprovalState()
  mem.__resetApprovalMemoryForTest()
  const sid = 's-outcomes'
  const run = 'r-outcomes'
  rememberRunContext(sid, run, { cwd: ws, approvals: 'auto', attended: true })
  approvalUi.setApprovalPromptHandlerForTest(() => ({ approved: false, outcome: 'timeout', requestId: 't' }))
  const t = await callOf(sid, run, 'quiet-tool --timeout')
  check('timeout: maps to source=user-timeout with the configured deadline',
    t.allow === false && t.source === 'user-timeout' && /Approval timed out after 300s/.test(t.reason), JSON.stringify(t))
  approvalUi.setApprovalPromptHandlerForTest(() => ({ approved: false, outcome: 'cancelled', requestId: 'c' }))
  const c = await callOf(sid, run, 'quiet-tool --cancelled')
  check('cancelled: maps to source=aborted (not a denial)',
    c.allow === false && c.source === 'aborted', JSON.stringify(c))
  approvalUi.setApprovalPromptHandlerForTest(null)
  check('permit: final permit count is still zero', __pendingPermitCount() === 0)
}

guardian.setGuardianEvaluatorForTest(null)
policy.setApprovalPolicyForTest(null)
approvalUi.setApprovalPromptHandlerForTest(null)
approvalUi.__resetApprovalUiForTest()
__resetApprovalState()
mem.__resetApprovalMemoryForTest()
process.env['FATIAO_APPROVAL_RULES'] = '1'
rmSync(ws, { recursive: true, force: true })
rmSync(diagRoot, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
