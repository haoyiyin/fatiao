/**
 * approvalPermit selfcheck — the pending `ask-pending` permit store in
 * toolApproval.ts (plan section 2: a blocked safe+attended call records a permit
 * so an EXACT re-issue within the TTL is allowed).
 *
 * Covers:
 *   ① TTL boundary — one ms before expiry the re-issue is allowed (ask-allow);
 *      at exactly the TTL the permit is expired (ask-pending again).
 *   ② cap 500 — the oldest permit is evicted once the store is full.
 *   ③ cross-session isolation — a permit for session A does not permit the same
 *      call in session B.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalPermit.selfcheck.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// diag() resolves FATIAO_DATA_ROOT lazily; keep the audit trail out of the real root.
const diagRoot = mkdtempSync(join(tmpdir(), 'fatiao-approval-permit-'))
process.env['FATIAO_DATA_ROOT'] = diagRoot
process.env['FATIAO_APPROVAL_RULES'] = '1'

import {
  APPROVAL_CACHE_TTL_MS,
  __pendingPermitCount,
  __resetApprovalState,
  __setApprovalNowForTest,
  decideToolCall,
  rememberRunContext,
} from './toolApproval.ts'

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

const ws = mkdtempSync(join(tmpdir(), 'fatiao-permit-ws-'))
/** toolApproval.ts `PERMIT_MAX_ENTRIES` (the store's hard cap). */
const PERMIT_CAP = 500

const callOf = (sid, run, command) =>
  decideToolCall({ sessionId: sid, runId: run, toolName: 'bash', args: { command } })

// ── ① TTL boundary ──────────────────────────────────────────────────────────
{
  __resetApprovalState()
  __setApprovalNowForTest(1_000_000)
  rememberRunContext('s-ttl', 'r-ttl', { cwd: ws, approvals: 'auto', attended: true })
  const first = await callOf('s-ttl', 'r-ttl', 'quiet-tool --ttl')
  check('TTL: the first call registers a permit and blocks',
    first.allow === false && first.source === 'ask-pending' && __pendingPermitCount() === 1, JSON.stringify(first))
  __setApprovalNowForTest(1_000_000 + APPROVAL_CACHE_TTL_MS - 1)
  const inside = await callOf('s-ttl', 'r-ttl', 'quiet-tool --ttl')
  check('TTL: one ms before expiry the re-issue is allowed (ask-allow)',
    inside.allow === true && inside.source === 'ask-allow', JSON.stringify(inside))
  check('TTL: the consumed permit is gone', __pendingPermitCount() === 0)

  // Exactly at the TTL the permit must be treated as EXPIRED.
  __resetApprovalState()
  __setApprovalNowForTest(2_000_000)
  rememberRunContext('s-ttl2', 'r-ttl2', { cwd: ws, approvals: 'auto', attended: true })
  const firstB = await callOf('s-ttl2', 'r-ttl2', 'quiet-tool --ttl')
  check('TTL boundary: the first call blocks with ask-pending', firstB.allow === false && firstB.source === 'ask-pending', JSON.stringify(firstB))
  __setApprovalNowForTest(2_000_000 + APPROVAL_CACHE_TTL_MS)
  const atBoundary = await callOf('s-ttl2', 'r-ttl2', 'quiet-tool --ttl')
  check('TTL boundary: at exactly the TTL the permit is expired → ask-pending again',
    atBoundary.allow === false && atBoundary.source === 'ask-pending', `source=${atBoundary.source}`)
  __setApprovalNowForTest(null)
}

// ── ③ cross-session isolation ───────────────────────────────────────────────
{
  __resetApprovalState()
  rememberRunContext('s-A', 'r-A', { cwd: ws, approvals: 'auto', attended: true })
  rememberRunContext('s-B', 'r-B', { cwd: ws, approvals: 'auto', attended: true })
  const a1 = await callOf('s-A', 'r-A', 'quiet-tool --iso')
  check('cross-session: A registers its own permit', a1.allow === false && a1.source === 'ask-pending' && __pendingPermitCount() === 1)
  const b1 = await callOf('s-B', 'r-B', 'quiet-tool --iso')
  check("cross-session: the same call in B is NOT permitted by A's permit",
    b1.allow === false && b1.source === 'ask-pending', JSON.stringify(b1))
  check('cross-session: two permits now exist (one per session)', __pendingPermitCount() === 2)
  const a2 = await callOf('s-A', 'r-A', 'quiet-tool --iso')
  check("cross-session: A's own re-issue is allowed (ask-allow)", a2.allow === true && a2.source === 'ask-allow', JSON.stringify(a2))
  const b2 = await callOf('s-B', 'r-B', 'quiet-tool --iso')
  check("cross-session: B's own re-issue is allowed (ask-allow)", b2.allow === true && b2.source === 'ask-allow', JSON.stringify(b2))
}

// ── ② cap 500 eviction ──────────────────────────────────────────────────────
{
  __resetApprovalState()
  __setApprovalNowForTest(3_000_000)
  rememberRunContext('s-cap', 'r-cap', { cwd: ws, approvals: 'auto', attended: true })
  const first = await callOf('s-cap', 'r-cap', 'quiet-tool --cap 0')
  check('cap: the first permit is registered', first.allow === false && first.source === 'ask-pending')
  for (let i = 1; i <= PERMIT_CAP; i++) {
    await callOf('s-cap', 'r-cap', `quiet-tool --cap ${i}`)
  }
  check(`cap: the store is bounded to ${PERMIT_CAP}`, __pendingPermitCount() === PERMIT_CAP, `count=${__pendingPermitCount()}`)
  const oldest = await callOf('s-cap', 'r-cap', 'quiet-tool --cap 0')
  check('cap: the oldest permit was evicted (re-issue is ask-pending again)',
    oldest.allow === false && oldest.source === 'ask-pending', `source=${oldest.source}`)
  const newest = await callOf('s-cap', 'r-cap', `quiet-tool --cap ${PERMIT_CAP}`)
  check('cap: the newest permit still hits (ask-allow)',
    newest.allow === true && newest.source === 'ask-allow', `source=${newest.source}`)
  __setApprovalNowForTest(null)
}

__resetApprovalState()
process.env['FATIAO_APPROVAL_RULES'] = '1'
rmSync(ws, { recursive: true, force: true })
rmSync(diagRoot, { recursive: true, force: true })
console.log(`\n${failed ? 'FAILED' : 'PASSED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
