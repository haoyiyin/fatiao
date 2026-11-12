#!/usr/bin/env node
/**
 * pkce.selfcheck — RFC 7636 (S256) verifier/challenge + the pending-flow registry.
 *
 * run: node apps/desktop/src/main/fatiaoai/pkce.selfcheck.mjs
 * (plain node; pkce.ts imports only `node:crypto`)
 *
 * Why this is a gate: the verifier is the ONLY thing that makes a `fatiao://` code
 * unusable to someone who intercepts it, and the registry is the ONLY thing that
 * binds an inbound code to the click that started it. Both are invisible to the
 * renderer and to the backend contract tests, so they are pinned here.
 *
 * Negative controls (flip the implementation, expect red):
 *   · `challengeForVerifier` returning the verifier itself ⇒ ② digest vector fails;
 *   · `claim()` not deleting the flow ⇒ ④ double-claim turns true;
 *   · dropping the TTL prune ⇒ ⑤ expiry turns true;
 *   · dropping the size cap ⇒ ⑥ cap turns true.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  PKCE_CHALLENGE_LENGTH,
  PKCE_FLOW_TTL_MS,
  PKCE_MAX_PENDING_FLOWS,
  PKCE_VERIFIER_BYTES,
  challengeForVerifier,
  createCodeVerifier,
  createPendingFlowStore,
  createPkcePair,
  isCodeChallenge,
  isCodeVerifier,
  safeEqual,
} from './pkce.ts'

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) console.log(`  PASS ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ' — ' + String(detail).slice(0, 400) : ''}`)
  }
}

// ── ① verifier shape (RFC 7636 §4.1: 43–128 unreserved characters) ──────────
{
  const v = createCodeVerifier()
  check('① 32 raw bytes ⇒ a 43-char base64url verifier', v.length === 43, v.length)
  check('① PKCE_VERIFIER_BYTES is 32', PKCE_VERIFIER_BYTES === 32)
  check('① the verifier is unreserved-only', /^[A-Za-z0-9._~-]+$/.test(v), v)
  check('① the verifier has no padding', !/=/.test(v))
  check('① isCodeVerifier accepts a generated verifier', isCodeVerifier(v) === true)
  check('① two verifiers differ (randomness)', createCodeVerifier() !== createCodeVerifier())
  check('① a 42-char verifier is refused', isCodeVerifier('a'.repeat(42)) === false)
  check('① a 129-char verifier is refused', isCodeVerifier('a'.repeat(129)) === false)
  check('① a verifier with a disallowed char is refused', isCodeVerifier('a'.repeat(42) + '+') === false)
  check('① a non-string verifier is refused', isCodeVerifier(undefined) === false && isCodeVerifier(42) === false)
}

// ── ② S256 challenge ─────────────────────────────────────────────────────────
// RFC 7636 Appendix B vector, recomputed independently with node:crypto here so a
// hand-rolled base64url in the implementation cannot quietly drift.
{
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
  const expected = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
  check('② the RFC 7636 Appendix B vector matches', challengeForVerifier(verifier) === expected, challengeForVerifier(verifier))
  check(
    '② the implementation agrees with an independent sha256+base64url',
    challengeForVerifier(verifier) === crypto.createHash('sha256').update(verifier, 'utf8').digest('base64url'),
  )
  const pair = createPkcePair()
  check('② createPkcePair derives the challenge from its own verifier', challengeForVerifier(pair.verifier) === pair.challenge)
  check('② createPkcePair declares S256', pair.method === 'S256')
  check('② the challenge is 43 chars', pair.challenge.length === PKCE_CHALLENGE_LENGTH && PKCE_CHALLENGE_LENGTH === 43)
  check('② isCodeChallenge accepts the derived challenge', isCodeChallenge(pair.challenge) === true)
  check('② a 42-char challenge is refused', isCodeChallenge('a'.repeat(42)) === false)
  check('② a challenge with padding is refused', isCodeChallenge(pair.challenge + '=') === false)
  check('② the challenge is NOT the verifier', pair.challenge !== pair.verifier)
  // The one property the whole flow rests on: a different verifier cannot produce
  // the stored challenge, so the backend's comparison must fail.
  const other = createCodeVerifier()
  check('② a different verifier yields a different challenge', challengeForVerifier(other) !== pair.challenge)
}

// ── ③ constant-time comparison helper ───────────────────────────────────────
{
  check('③ equal strings compare equal', safeEqual('abc', 'abc') === true)
  check('③ different same-length strings compare false', safeEqual('abc', 'abd') === false)
  check('③ different lengths compare false (no throw)', safeEqual('abc', 'abcd') === false)
  check('③ empty vs empty is true, empty vs a char is false', safeEqual('', '') === true && safeEqual('', 'a') === false)
}

// ── ④ pending-flow registry: binding + single use ───────────────────────────
{
  let t = 0
  const store = createPendingFlowStore(() => t)
  const flow = store.begin()
  check('④ begin() registers exactly one flow', store.size() === 1)
  check('④ the flow carries a verifier/challenge/state', isCodeVerifier(flow.verifier) && isCodeChallenge(flow.challenge) && flow.state.length > 0)
  check('④ the stored challenge is derived from the stored verifier', challengeForVerifier(flow.verifier) === flow.challenge)
  const claimed = store.claim(undefined)
  check('④ a state-less callback claims the pending flow', claimed?.state === flow.state && claimed?.verifier === flow.verifier)
  check('④ claiming REMOVES the flow (single use)', store.size() === 0)
  check('④ a second callback with the same code finds nothing', store.claim(undefined) === undefined)
  check('④ an empty store claims nothing', store.claim('whatever') === undefined)

  // state-carrying callbacks must match their own flow only
  const a = store.begin()
  const b = store.begin()
  const wrong = store.claim('not-a-real-state')
  check('④ an unknown state claims nothing', wrong === undefined && store.size() === 2)
  const exactB = store.claim(b.state)
  check('④ a matching state claims THAT flow', exactB?.state === b.state)
  const exactA = store.claim(a.state)
  check('④ the other flow is still independently claimable', exactA?.state === a.state)
  check('④ every claim cleared its entry', store.size() === 0)
}

// ── ⑤ expiry (wall clock, 10 minutes) ─────────────────────────────────────
{
  let t = 1_000
  const store = createPendingFlowStore(() => t)
  const flow = store.begin()
  t += PKCE_FLOW_TTL_MS
  check('⑤ a flow is still live at exactly the TTL', store.size() === 1)
  t += 1
  check('⑤ one millisecond past the TTL it is gone', store.size() === 0)
  check('⑤ an expired flow cannot be claimed', store.claim(flow.state) === undefined)
  check('⑤ PKCE_FLOW_TTL_MS matches the backend desktop-state TTL (600s)', PKCE_FLOW_TTL_MS === 600_000)
}

// ── ⑥ bounded registry (a hostile stream of clicks cannot grow memory) ─────
{
  const store = createPendingFlowStore(() => 0)
  const flows = []
  for (let i = 0; i < PKCE_MAX_PENDING_FLOWS + 3; i++) flows.push(store.begin())
  check('⑥ the registry is capped', store.size() === PKCE_MAX_PENDING_FLOWS, store.size())
  check('⑥ the cap is 4', PKCE_MAX_PENDING_FLOWS === 4)
  check('⑥ the OLDEST flows were evicted', store.claim(flows[0].state) === undefined && store.claim(flows[1].state) === undefined)
  check('⑥ the NEWEST flow is still claimable', store.claim(flows[flows.length - 1].state) !== undefined)
}

// ── ⑦ clear() drops everything (logout / quit) ──────────────────────────────
{
  const store = createPendingFlowStore(() => 0)
  const one = store.begin()
  store.begin()
  store.clear()
  check('⑦ clear() empties the registry', store.size() === 0)
  check('⑦ a cleared flow cannot be claimed', store.claim(one.state) === undefined)
  // drop() is the narrower path used when the OS hand-off itself fails.
  const keep = store.begin()
  const doomed = store.begin()
  store.drop(doomed.state)
  check('⑦ drop() removes exactly one flow', store.size() === 1 && store.claim(keep.state) !== undefined)
}

// ── ⑧ source gate: main-only verifier, cleared on every outcome ────────────
{
  const { readFileSync } = await import('node:fs')
  const signIn = readFileSync(new URL('./signIn.ts', import.meta.url), 'utf8')
  const accountIpc = readFileSync(new URL('./accountIpc.ts', import.meta.url), 'utf8')
  const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const clean = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const s = clean(signIn)
  check('⑧ the verifier is created only through the registry', !/createCodeVerifier|createPkcePair/.test(s) && /createPendingFlowStore\(\)/.test(s))
  check('⑧ the raw verifier string is never concatenated into a URL', !/verifier[^\n]{0,80}(\?|&|encodeURIComponent)/.test(s))
  check('⑧ logout clears pending flows before the session changes', /clearPendingSignIns\(\)\s*\n\s*const status = await c\.logout\(\)/.test(clean(accountIpc)))
  check('⑧ app quit clears pending flows', /before-quit[\s\S]{0,200}clearPendingSignIns\(\)/.test(clean(index)))
}

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
assert.ok(true)
