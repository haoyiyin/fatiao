/**
 * approvalReview selfcheck — plain node + tsx, NO network, NO electron.
 *
 * Proves the codex-style model reviewer (approvalReview.ts):
 *   ① reviewEnabled default ON, `=0` the only rollback;
 *   ② approvalReviewTimeoutMs default 30s, env override, sub-second/NaN ignored,
 *      test seam wins then resets;
 *   ③ buildReviewPrompt is pure and BIASED TO ALLOW (deny only on the three
 *      narrow dangers) and carries the call's facts;
 *   ④ parseReviewAnswer accepts clean/fenced/wrapped JSON, rejects a non-boolean
 *      `allow`, defaults a blank reason and caps it at 200 chars;
 *   ⑤ reviewToolCall maps the completer answer to the four terminals
 *      (allow/deny/timeout/error) and NEVER throws;
 *   ⑥ on timeout the completer's signal IS aborted;
 *   ⑦ a caller abort settles without hanging.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/approvalReview.selfcheck.mjs
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep any lazy root resolution out of the real dataRoot.
process.env['FATIAO_DATA_ROOT'] = mkdtempSync(join(tmpdir(), 'fatiao-approval-review-selfcheck-'))
delete process.env['FATIAO_APPROVAL_REVIEW']
delete process.env['FATIAO_TOOL_APPROVAL_TIMEOUT_MS']

import {
  approvalReviewTimeoutMs,
  buildReviewPrompt,
  parseReviewAnswer,
  reviewEnabled,
  reviewToolCall,
  setReviewCompleterForTest,
  setReviewTimeoutForTest,
} from './approvalReview'

let passed = 0
let failed = 0

function check(name, cond) {
  if (cond) {
    passed++
    console.log(`  ok  ${name}`)
  } else {
    failed++
    console.log(`  FAIL ${name}`)
  }
}

// reviewToolCall must never reject — every case goes through this.
async function safeReview(input, opts) {
  try {
    return { verdict: await reviewToolCall(input, opts), threw: false }
  } catch (err) {
    return { verdict: { outcome: 'THREW', reason: String(err), ms: -1 }, threw: true }
  }
}

// ── ① switch ──────────────────────────────────────────────────────────────────

check('review: enabled by default', reviewEnabled() === true)
process.env['FATIAO_APPROVAL_REVIEW'] = '0'
check('review: `=0` rolls back', reviewEnabled() === false)
process.env['FATIAO_APPROVAL_REVIEW'] = '1'
check('review: `=1` stays on', reviewEnabled() === true)
process.env['FATIAO_APPROVAL_REVIEW'] = 'nope'
check('review: any other value is on', reviewEnabled() === true)
delete process.env['FATIAO_APPROVAL_REVIEW']

// ── ② deadline ────────────────────────────────────────────────────────────────

check('timeout: default is 30000', approvalReviewTimeoutMs() === 30_000)
process.env['FATIAO_TOOL_APPROVAL_TIMEOUT_MS'] = '5000'
check('timeout: env override honored', approvalReviewTimeoutMs() === 5000)
process.env['FATIAO_TOOL_APPROVAL_TIMEOUT_MS'] = '500'
check('timeout: sub-second ignored', approvalReviewTimeoutMs() === 30_000)
process.env['FATIAO_TOOL_APPROVAL_TIMEOUT_MS'] = 'NaN'
check('timeout: NaN ignored', approvalReviewTimeoutMs() === 30_000)
delete process.env['FATIAO_TOOL_APPROVAL_TIMEOUT_MS']
setReviewTimeoutForTest(1234)
check('timeout: test override wins', approvalReviewTimeoutMs() === 1234)
setReviewTimeoutForTest(null)
check('timeout: reset restores default', approvalReviewTimeoutMs() === 30_000)

// ── ③ prompt ──────────────────────────────────────────────────────────────────

const prompt = buildReviewPrompt({
  toolName: 'bash',
  args: { command: 'rm -rf ./build' },
  risk: 'medium',
  cwd: '/work/project',
  goal: 'ship the release',
  rule: {
    id: 'destructive-delete',
    label: 'destructive delete',
    rationale: 'deletes files irreversibly',
    severity: 'block',
  },
  recoverability: 'irreversible',
  inWorkspace: false,
  localP: 0.42,
})
check('prompt: contains the tool name', prompt.includes('bash'))
check('prompt: contains the goal', prompt.includes('ship the release'))
check('prompt: contains the cwd', prompt.includes('/work/project'))
check('prompt: contains the rule label', prompt.includes('destructive delete'))
check('prompt: contains the rule rationale', prompt.includes('deletes files irreversibly'))
check('prompt: contains recoverability', prompt.includes('irreversible'))
check('prompt: contains inWorkspace', prompt.includes('Inside the session workspace: no'))
check('prompt: contains localP', prompt.includes('0.420'))
check('prompt: asks for the JSON verdict', prompt.includes('{"allow": true|false, "reason": "short justification"}'))
check('prompt: is allow-biased', prompt.includes('Bias to allow') && prompt.includes('Otherwise allow'))

const longArgs = buildReviewPrompt({ toolName: 'bash', args: { command: 'x'.repeat(5000) } })
check('prompt: args preview capped at 1200', longArgs.length < 5000 && !longArgs.includes('x'.repeat(1201)))

// no rule hint → the "Matched rule" line is absent, prompt still builds
const noHint = buildReviewPrompt({ toolName: 'read', args: {} })
check('prompt: no rule hint omits the rule lines', !noHint.includes('Matched rule:'))

// ── ④ parseReviewAnswer ───────────────────────────────────────────────────────

check(
  'parse: clean JSON',
  JSON.stringify(parseReviewAnswer('{"allow":true,"reason":"fine"}')) ===
    JSON.stringify({ allow: true, reason: 'fine' }),
)
check(
  'parse: fenced JSON',
  parseReviewAnswer('```json\n{"allow":false,"reason":"nope"}\n```')?.allow === false,
)
check(
  'parse: text-wrapped JSON',
  parseReviewAnswer('Sure! {"allow":true,"reason":"ok"} thanks')?.reason === 'ok',
)
check('parse: non-boolean allow rejected', parseReviewAnswer('{"allow":"yes"}') === null)
check('parse: numeric allow rejected', parseReviewAnswer('{"allow":1}') === null)
check('parse: missing allow rejected', parseReviewAnswer('{"reason":"x"}') === null)
check('parse: garbage rejected', parseReviewAnswer('not json') === null)
check('parse: empty rejected', parseReviewAnswer('') === null)
check(
  'parse: blank reason defaults (allow)',
  parseReviewAnswer('{"allow":true,"reason":"  "}')?.reason === 'allowed by auto-approval',
)
check(
  'parse: blank reason defaults (deny)',
  parseReviewAnswer('{"allow":false}')?.reason === 'denied by auto-approval',
)
{
  const capped = parseReviewAnswer(`{"allow":true,"reason":"${'z'.repeat(500)}"}`)
  check('parse: reason capped at 200', capped?.reason.length === 200)
}

// ── ⑤ reviewToolCall terminals ────────────────────────────────────────────────

setReviewTimeoutForTest(5000)

setReviewCompleterForTest(async () => '{"allow":true,"reason":"fine"}')
{
  const { verdict, threw } = await safeReview({ toolName: 'bash', args: {} })
  check('review: allow answer → outcome allow', !threw && verdict.outcome === 'allow')
  check('review: allow carries the reason', verdict.reason === 'fine')
  check('review: allow reports a non-negative ms', typeof verdict.ms === 'number' && verdict.ms >= 0)
}

setReviewCompleterForTest(async () => '{"allow":false,"reason":"nope"}')
{
  const { verdict, threw } = await safeReview({ toolName: 'bash', args: {} })
  check('review: deny answer → outcome deny', !threw && verdict.outcome === 'deny')
  check('review: deny carries the reason', verdict.reason === 'nope')
}

setReviewCompleterForTest(async () => {
  throw new Error('boom')
})
{
  const { verdict, threw } = await safeReview({ toolName: 'bash', args: {} })
  check('review: throwing completer → outcome error (never throws)', !threw && verdict.outcome === 'error')
}

setReviewCompleterForTest(async () => 'absolutely not json')
{
  const { verdict, threw } = await safeReview({ toolName: 'bash', args: {} })
  check('review: garbage answer → outcome error', !threw && verdict.outcome === 'error')
}

setReviewCompleterForTest(async () => '')
{
  const { verdict, threw } = await safeReview({ toolName: 'bash', args: {} })
  check('review: missing answer → outcome error', !threw && verdict.outcome === 'error')
}

// timeout: completer resolves AFTER the deadline; its signal must be aborted.
let sawReviewAbort = false
setReviewCompleterForTest(async (_prompt, opts) => {
  if (opts?.signal?.aborted) sawReviewAbort = true
  opts?.signal?.addEventListener('abort', () => {
    sawReviewAbort = true
  })
  await new Promise((r) => setTimeout(r, 250))
  return '{"allow":true,"reason":"late"}'
})
setReviewTimeoutForTest(40)
{
  const { verdict, threw } = await safeReview({ toolName: 'bash', args: {} })
  check('review: late answer → outcome timeout', !threw && verdict.outcome === 'timeout')
  check('review: timeout aborts the completer signal', sawReviewAbort === true)
}

// caller abort: a never-resolving completer must not hang the review.
setReviewTimeoutForTest(5000)
setReviewCompleterForTest(() => new Promise(() => {}))
{
  const ac = new AbortController()
  const pending = safeReview({ toolName: 'bash', args: {} }, { signal: ac.signal })
  setTimeout(() => ac.abort(), 20)
  const { verdict, threw } = await pending
  check('review: caller abort settles (no hang)', !threw && verdict.outcome === 'error')
}

// already-aborted caller signal → error immediately, no completer call.
let completerCalled = false
setReviewCompleterForTest(async () => {
  completerCalled = true
  return '{"allow":true,"reason":"x"}'
})
{
  const ac = new AbortController()
  ac.abort()
  const { verdict, threw } = await safeReview({ toolName: 'bash', args: {} }, { signal: ac.signal })
  check('review: pre-aborted signal → error', !threw && verdict.outcome === 'error')
  check('review: pre-aborted signal does not call the completer', completerCalled === false)
}

// ── teardown ──────────────────────────────────────────────────────────────────

setReviewCompleterForTest(null)
setReviewTimeoutForTest(null)

console.log(`\napprovalReview.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
