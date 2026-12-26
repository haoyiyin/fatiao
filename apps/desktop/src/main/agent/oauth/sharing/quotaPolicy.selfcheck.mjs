/**
 * Selfcheck: pure sharing quota availability policy + upstream rejection body
 * classification (issue #105).
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/quotaPolicy.selfcheck.mjs
 *
 * Why: pre-enable gating, first-rejection auto-pause, and scheduled auto-resume
 * all key off `evaluateSharingQuotaAvailability` / `classifyUpstreamRejectionBody`.
 * The policy is pure, so pin every branch (balance zero, provider-wide max reset,
 * multi-pool min reset, error-with-rejected-window, stale/error, ban priority)
 * without timers or network.
 */
import assert from 'node:assert/strict'
import {
  MAX_AUTO_RESUME_HORIZON_MS,
  NO_RESET_QUOTA_RETRY_MS,
  classifyUpstreamRejectionBody,
  evaluateSharingQuotaAvailability,
  isHardSharingPauseReason,
  isStandbySharingPauseReason,
  SHARING_AUTO_PAUSE_REASONS,
  sharingErrorPrefixForReason,
} from './quotaPolicy.ts'

let n = 0
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++ }
const ok = (v, m) => { assert.ok(v, m); n++ }
const deep = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++ }

const now = Date.parse('2026-06-01T12:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()
const hour = 60 * 60 * 1000
const snap = (windows, extra = {}) => ({
  providerId: 'deepseek-oauth',
  status: 'ok',
  source: 'active',
  windows,
  ...extra,
})

// ── missing / expired / empty ──
deep(evaluateSharingQuotaAvailability('deepseek-oauth', null, now), { available: false, reason: 'quota_unavailable', autoResumeEligible: false })
deep(evaluateSharingQuotaAvailability('deepseek-oauth', undefined, now), { available: false, reason: 'quota_unavailable', autoResumeEligible: false })
deep(evaluateSharingQuotaAvailability('deepseek-oauth', snap([], { status: 'expired' }), now), { available: false, reason: 'plan_expired', autoResumeEligible: false })
deep(evaluateSharingQuotaAvailability('deepseek-oauth', snap([]), now), { available: false, reason: 'quota_unavailable', autoResumeEligible: false })
deep(
  evaluateSharingQuotaAvailability('deepseek-oauth', snap([{ id: 'a', name: 'a', used: 100, status: 'rejected', aside: true }]), now),
  { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
  'aside-only windows are ignored',
)

// ── balance-only windows (DeepSeek wallet shape) ──
deep(
  evaluateSharingQuotaAvailability('deepseek-oauth', snap([{ id: 'balance', name: 'Balance', amount: 0 }]), now),
  { available: false, reason: 'insufficient_balance', autoResumeEligible: false },
)
deep(
  evaluateSharingQuotaAvailability('deepseek-oauth', snap([{ id: 'balance', name: 'Balance', amount: -1.5 }]), now),
  { available: false, reason: 'insufficient_balance', autoResumeEligible: false },
)
deep(
  evaluateSharingQuotaAvailability('deepseek-oauth', snap([{ id: 'balance', name: 'Balance', amount: 0.25 }]), now),
  { available: true },
)
deep(
  evaluateSharingQuotaAvailability(
    'deepseek-oauth',
    snap([
      { id: 'balance', name: 'Balance', amount: 0 },
      { id: 'bonus', name: 'Bonus', amount: 2 },
    ]),
    now,
  ),
  { available: true },
  'any positive provider-wide balance window passes the balance check',
)
deep(
  evaluateSharingQuotaAvailability(
    'deepseek-oauth',
    snap([
      { id: 'balance', name: 'Balance', amount: 0, status: 'rejected' },
      { id: 'bonus', name: 'Bonus', amount: 0 },
    ]),
    now,
  ),
  { available: false, reason: 'insufficient_balance', autoResumeEligible: false },
  'all provider-wide balance windows <= 0 blocks',
)

// ── provider-wide metered windows ──
deep(
  evaluateSharingQuotaAvailability('chatgpt-api', snap([{ id: '5h', name: '5h', used: 94, limit: 100 }]), now),
  { available: true },
  '94% is below the 95% exhaustion threshold',
)
deep(
  evaluateSharingQuotaAvailability('kimi-oauth', snap([{ id: 'h5', name: '5h', used: 470, limit: 500 }]), now),
  { available: true },
  'normalized 470/500 = 94% is not exhausted',
)
deep(
  evaluateSharingQuotaAvailability('kimi-oauth', snap([{ id: 'h5', name: '5h', used: 475, limit: 500 }]), now),
  { available: false, reason: 'quota_exhausted', autoResumeEligible: false },
  'normalized 475/500 = 95% is exhausted (no reset => not eligible)',
)
{
  const reset = iso(now + 3 * hour)
  deep(
    evaluateSharingQuotaAvailability('kimi-oauth', snap([{ id: 'h5', name: '5h', used: 480, limit: 500, resetsAt: reset }]), now),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: reset },
  )
  const future = iso(now + 7 * 24 * hour)
  deep(
    evaluateSharingQuotaAvailability(
      'chatgpt-api',
      snap([
        { id: '5h', name: '5h', used: 100, limit: 100, status: 'rejected', resetsAt: reset },
        { id: '7d', name: '7d', used: 96, limit: 100, resetsAt: future },
      ]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: future },
    'two exhausted provider-wide windows wait for the LATEST reset',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'chatgpt-api',
      snap([
        { id: '5h', name: '5h', used: 100, limit: 100, status: 'rejected', resetsAt: reset },
        { id: '7d', name: '7d', used: 96, limit: 100 },
      ]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: false },
    'a blocking window without a reset makes auto-resume ineligible',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'chatgpt-api',
      snap([{ id: '5h', name: '5h', used: 100, limit: 100, status: 'rejected', resetsAt: iso(now - 1000) }]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: false },
    'past resetsAt is invalid',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'chatgpt-api',
      snap([{ id: '5h', name: '5h', used: 100, limit: 100, status: 'rejected', resetsAt: iso(now + MAX_AUTO_RESUME_HORIZON_MS + 1000) }]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: false },
    'far-future resetsAt beyond 60d horizon is rejected',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'chatgpt-api',
      snap([{ id: '5h', name: '5h', used: 100, limit: 100, status: 'rejected', resetsAt: iso(now + MAX_AUTO_RESUME_HORIZON_MS) }]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: iso(now + MAX_AUTO_RESUME_HORIZON_MS) },
    'exact 60d horizon is accepted',
  )
}
deep(
  evaluateSharingQuotaAvailability('chatgpt-api', snap([{ id: 'u', name: 'Unlimited', used: 100, status: 'unlimited' }]), now),
  { available: true },
  'unlimited window is healthy',
)
deep(
  evaluateSharingQuotaAvailability('chatgpt-api', snap([{ id: 'u', name: 'Unknown', status: 'unavailable' }]), now),
  { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
  'provider-wide unavailable window without usedPct is quota_unavailable',
)

// ── snapshot error/stale vs real windows ──
{
  const reset = iso(now + 2 * hour)
  deep(
    evaluateSharingQuotaAvailability(
      'grok-oauth',
      snap([{ id: 'limit', name: 'Limit', used: 100, status: 'rejected', resetsAt: reset }], { status: 'error', source: 'passive' }),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: reset },
    'error snapshot with rejected window reports quota_exhausted',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'grok-oauth',
      snap([{ id: 'limit', name: 'Limit', used: 100, status: 'rejected' }], { status: 'error', source: 'passive' }),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: false },
    'error snapshot with rejected window but no reset still reports quota_exhausted',
  )
  deep(
    evaluateSharingQuotaAvailability('grok-oauth', snap([{ id: 'ok', name: 'ok', used: 10, limit: 100 }], { status: 'error' }), now),
    { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
    'error snapshot with healthy window fails closed as unavailable',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'grok-oauth',
      snap([{ id: 'ok', name: 'ok', used: 10, limit: 100 }], { status: 'error', stale: true }),
      now,
    ),
    { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
    'stale error snapshot with healthy window is unavailable',
  )
  deep(
    evaluateSharingQuotaAvailability('grok-oauth', snap([{ id: 'ok', name: 'ok', used: 10, limit: 100 }], { status: 'ok', stale: true }), now),
    { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
    'stale healthy snapshot is unavailable (no fresh confirmation)',
  )
  deep(
    evaluateSharingQuotaAvailability('grok-oauth', snap([{ id: 'ok', name: 'ok', used: 10, limit: 100 }], { status: 'unavailable' }), now),
    { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
  )
  deep(
    evaluateSharingQuotaAvailability('grok-oauth', snap([{ id: 'ok', name: 'ok', used: 10, limit: 100 }], { status: 'error', stale: true }), now),
    { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
  )
}

// ── pool/model-scoped windows (multi-pool isolation) ──
{
  const poolA = iso(now + 4 * hour)
  const poolB = iso(now + 1 * hour)
  deep(
    evaluateSharingQuotaAvailability(
      'google-antigravity-acp',
      snap([
        { id: 'claude', name: 'Claude', used: 100, status: 'rejected', pool: 'Claude and GPT', resetsAt: poolA },
        { id: 'gemini', name: 'Gemini', used: 0, status: 'ok', pool: 'Gemini' },
      ]),
      now,
    ),
    { available: true },
    'one healthy pool keeps a multi-pool provider available',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'google-antigravity-acp',
      snap([
        { id: 'claude', name: 'Claude', used: 100, status: 'rejected', pool: 'Claude and GPT', resetsAt: poolA },
        { id: 'gemini', name: 'Gemini', used: 97, status: 'rejected', pool: 'Gemini', resetsAt: poolB },
      ]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: poolB },
    'all pools exhausted waits for the EARLIEST pool reset',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'google-antigravity-acp',
      snap([
        { id: 'claude', name: 'Claude', used: 100, status: 'rejected', pool: 'Claude and GPT', resetsAt: poolA },
        { id: 'gemini', name: 'Gemini', used: 97, status: 'rejected', pool: 'Gemini' },
      ]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: poolA },
    'any pool with a valid reset is enough for auto-resume',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'google-antigravity-acp',
      snap([
        { id: 'claude', name: 'Claude', used: 100, status: 'rejected', pool: 'Claude and GPT' },
        { id: 'gemini', name: 'Gemini', used: 97, status: 'rejected', pool: 'Gemini' },
      ]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: false },
  )
  // Same pool with two exhausted windows waits for the later window.
  deep(
    evaluateSharingQuotaAvailability(
      'google-antigravity-acp',
      snap([
        { id: 'claude-5h', name: '5h', used: 100, status: 'rejected', pool: 'Claude and GPT', resetsAt: poolB },
        { id: 'claude-7d', name: '7d', used: 100, status: 'rejected', pool: 'Claude and GPT', resetsAt: poolA },
      ]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: poolA },
    'multiple exhausted windows inside one pool wait for the latest reset',
  )
  // Model-scoped windows are grouped by sorted canonical model keys.
  deep(
    evaluateSharingQuotaAvailability(
      'minimax-oauth',
      snap([
        { id: 'm1', name: 'M4', used: 100, status: 'rejected', models: ['MiniMax-M4', 'MiniMax-M3'], resetsAt: poolA },
        { id: 'm2', name: 'M4b', used: 100, status: 'rejected', models: ['minimax-m4', 'minimax-m3'], resetsAt: poolB },
      ]),
      now,
    ),
    { available: false, reason: 'quota_exhausted', autoResumeEligible: true, autoResumeAt: poolA },
    'model-scoped windows with the same canonical key set form one pool (latest reset)',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'minimax-oauth',
      snap([
        { id: 'm1', name: 'M4', used: 100, status: 'rejected', models: ['MiniMax-M4'], resetsAt: poolA },
        { id: 'm2', name: 'M3', used: 0, status: 'ok', models: ['MiniMax-M3'] },
      ]),
      now,
    ),
    { available: true },
    'healthy model-scoped pool keeps provider available',
  )
  // Regression: a stale/error multi-pool snapshot with non-exhausted windows
  // must NOT short-circuit to available before the stale/error fail-closed step.
  deep(
    evaluateSharingQuotaAvailability(
      'google-antigravity-acp',
      snap([
        { id: 'claude', name: 'Claude', used: 100, status: 'rejected', pool: 'Claude and GPT', resetsAt: poolA },
        { id: 'gemini', name: 'Gemini', used: 0, status: 'ok', pool: 'Gemini' },
      ], { status: 'error', stale: true }),
      now,
    ),
    { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
    'stale error multi-pool snapshot with healthy pool fails closed as quota_unavailable',
  )
  deep(
    evaluateSharingQuotaAvailability(
      'google-antigravity-acp',
      snap([
        { id: 'claude', name: 'Claude', used: 10, limit: 100, status: 'ok', pool: 'Claude and GPT' },
        { id: 'gemini', name: 'Gemini', used: 0, status: 'ok', pool: 'Gemini' },
      ], { stale: true }),
      now,
    ),
    { available: false, reason: 'quota_unavailable', autoResumeEligible: false },
    'stale multi-pool snapshot with healthy pools fails closed as quota_unavailable',
  )
}

// ── upstream rejection body classification ──
eq(classifyUpstreamRejectionBody(403, '{"error":{"message":"account_banned"}}'), 'account_banned')
eq(classifyUpstreamRejectionBody(403, 'Your account has been suspended for policy reasons'), 'account_banned')
eq(classifyUpstreamRejectionBody(400, 'organization_disabled'), 'account_banned')
eq(classifyUpstreamRejectionBody(401, 'suspended account'), 'account_banned')
eq(classifyUpstreamRejectionBody(429, 'user_suspended'), 'account_banned')
eq(classifyUpstreamRejectionBody(403, 'account has been disabled'), 'account_banned')
eq(classifyUpstreamRejectionBody(403, 'account_banned insufficient_quota'), 'account_banned', 'ban has highest priority')
eq(classifyUpstreamRejectionBody(402, ''), 'insufficient_balance')
eq(classifyUpstreamRejectionBody(402, 'anything'), 'insufficient_balance')
eq(classifyUpstreamRejectionBody(400, 'insufficient_balance'), 'insufficient_balance')
eq(classifyUpstreamRejectionBody(403, 'Insufficient balance'), 'insufficient_balance')
eq(classifyUpstreamRejectionBody(429, 'out of credits'), 'insufficient_balance')
eq(classifyUpstreamRejectionBody(402, 'billing_hard_limit_reached'), 'insufficient_balance')
eq(classifyUpstreamRejectionBody(401, 'subscription_expired'), 'plan_expired')
eq(classifyUpstreamRejectionBody(403, 'Your plan has expired'), 'plan_expired')
eq(classifyUpstreamRejectionBody(400, 'no active subscription'), 'plan_expired')
eq(classifyUpstreamRejectionBody(429, 'entitlement has expired'), 'plan_expired')
eq(classifyUpstreamRejectionBody(400, 'insufficient_quota'), 'quota_exhausted')
eq(classifyUpstreamRejectionBody(403, 'quota exhausted'), 'quota_exhausted')
eq(classifyUpstreamRejectionBody(429, 'usage limit reached'), 'quota_exhausted')
eq(classifyUpstreamRejectionBody(429, 'monthly limit reached'), 'quota_exhausted')
eq(classifyUpstreamRejectionBody(403, 'rate_limit_exceeded: quota depleted'), 'quota_exhausted')
eq(classifyUpstreamRejectionBody(400, 'bad payload'), null)
eq(classifyUpstreamRejectionBody(500, 'insufficient_quota'), null, '5xx is not classified as a quota rejection')
eq(classifyUpstreamRejectionBody(401, ''), null)
eq(classifyUpstreamRejectionBody(429, 'too many requests'), null)

// ── machine-readable error prefixes ──
eq(sharingErrorPrefixForReason('quota_exhausted'), 'E_SHARING_QUOTA_EXHAUSTED')
eq(sharingErrorPrefixForReason('insufficient_balance'), 'E_SHARING_INSUFFICIENT_BALANCE')
eq(sharingErrorPrefixForReason('plan_expired'), 'E_SHARING_PLAN_EXPIRED')
eq(sharingErrorPrefixForReason('account_banned'), 'E_SHARING_ACCOUNT_BANNED')
eq(sharingErrorPrefixForReason('quota_unavailable'), 'E_SHARING_QUOTA_UNAVAILABLE')

// ── #109 standby policy: hard pause reasons vs recoverable quota_exhausted ──
eq(NO_RESET_QUOTA_RETRY_MS, 30 * 60 * 1000, 'no-reset background recheck default is 30 minutes')
eq(isHardSharingPauseReason('insufficient_balance'), true)
eq(isHardSharingPauseReason('plan_expired'), true)
eq(isHardSharingPauseReason('account_banned'), true)
eq(isHardSharingPauseReason('quota_unavailable'), false, 'transient quota_unavailable is recoverable standby, not hard pause')
eq(isHardSharingPauseReason('quota_exhausted'), false, 'quota_exhausted is recoverable standby, not hard pause')

// ── recoverable standby classification across every reason ──
for (const reason of SHARING_AUTO_PAUSE_REASONS) {
  const standby = isStandbySharingPauseReason(reason)
  eq(standby, !isHardSharingPauseReason(reason), `${reason} standby matches non-hard classification`)
  if (reason === 'quota_exhausted' || reason === 'quota_unavailable') {
    eq(standby, true, `${reason} is recoverable standby`)
  } else {
    eq(standby, false, `${reason} is not recoverable standby`)
  }
}

console.log(`quotaPolicy.selfcheck: ${n} assertions passed`)
