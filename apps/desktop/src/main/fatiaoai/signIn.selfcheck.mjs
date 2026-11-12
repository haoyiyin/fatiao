#!/usr/bin/env node
/**
 * signIn.selfcheck — the REAL `signIn.ts` flow, end to end, without Electron.
 *
 * run: node apps/desktop/src/main/fatiaoai/signIn.selfcheck.mjs
 * (plain node; `electron` and `./accountHost` are replaced by data:-URL stubs
 * before signIn.ts is imported — see run-selfchecks.mjs for why that must be the
 * plain-node invocation and why `node --import tsx` retries it)
 *
 * signIn.ts is the one place where the PKCE contract can be broken without any
 * pure module noticing: it decides which verifier is stored, which URL is opened,
 * and which verifier accompanies an inbound code. This gate drives that code
 * rather than grepping it:
 *
 *   ① a sign-in click opens an allowlisted URL carrying the S256 challenge — and
 *     no verifier anywhere in it;
 *   ② the callback exchanges `{code, codeVerifier}` with the verifier that matches
 *     the challenge that was opened;
 *   ③ a replayed callback spends nothing (code one-time, no second exchange);
 *   ④ a callback with no pending flow never reaches the network at all;
 *   ⑤ two clicks: the completed tab's verifier is the one used (newest flow);
 *   ⑥ a refused exchange is reported as `failed` and the flow is already gone;
 *   ⑦ logout-style `clearPendingSignIns()` makes the next callback inert;
 *   ⑧ the outcome object never contains the verifier.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const state = {
  opened: [],
  calls: [],
  reject: false,
  client: null,
  base: 'https://console.example.com',
}

// Stubs live in a temp dir as real ES modules (not data: URLs): the runner's
// first attempt is `node --import tsx`, and tsx cannot resolve data: specifiers
// for a bare import. The dir uses the runner's `fatiao-` fixture prefix so a
// crashed run is pruned by run-selfchecks instead of filling /tmp forever.
const STUB_DIR = mkdtempSync(join(tmpdir(), 'fatiao-signin-'))
process.on('exit', () => {
  try {
    rmSync(STUB_DIR, { recursive: true, force: true })
  } catch {
    /* already gone */
  }
})

const ACCOUNT_HOST_STUB = `const g = globalThis
export const fatiaoAccountBaseUrl = () => g.__fatiaoSignInTest.base
export const tryFatiaoAccountClient = () => g.__fatiaoSignInTest.client
export const ensureFatiaoAccountGateway = async () => undefined
`
const ELECTRON_STUB = `export const shell = {
  openExternal: async (url) => {
    globalThis.__fatiaoSignInTest.opened.push(url)
  },
}
`
const MODULE_STUBS = {
  electron: pathToFileURL(join(STUB_DIR, 'electron.mjs')).href,
  accountHost: pathToFileURL(join(STUB_DIR, 'accountHost.mjs')).href,
}
writeFileSync(fileURLToPath(MODULE_STUBS.electron), ELECTRON_STUB)
writeFileSync(fileURLToPath(MODULE_STUBS.accountHost), ACCOUNT_HOST_STUB)

registerHooks({
  resolve(specifier, context, nextResolve) {
    // The stubs must be matched BEFORE the .ts-extension fallback.
    if (specifier === 'electron') return { url: MODULE_STUBS.electron, shortCircuit: true }
    if (specifier === './accountHost' && String(context.parentURL ?? '').endsWith('/fatiaoai/signIn.ts')) {
      return { url: MODULE_STUBS.accountHost, shortCircuit: true }
    }
    if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\.(ts|mjs|cjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

globalThis.__fatiaoSignInTest = state

const { challengeForVerifier } = await import('./pkce.ts')
const { startDesktopSignIn, handleDesktopAuthCallback, clearPendingSignIns } = await import('./signIn.ts')

// A fake account client that records what the flow actually sent. `reject` makes
// it behave like the backend refusing a bad verifier (E_PKCE_INVALID) without
// consuming anything.
function makeClient() {
  return {
    loginWithCode: async (code, codeVerifier) => {
      state.calls.push({ code, codeVerifier })
      if (state.reject) {
        const err = new Error('PKCE 校验失败：code_verifier 不匹配')
        err.backendCode = 'E_PKCE_INVALID'
        throw err
      }
      return { state: 'signed-in', signedIn: true, user: { email: 'person@example.com' }, plan: { slug: 'pro' }, quota: { creditsRemaining: 990, creditsPerPeriod: 1000 } }
    },
  }
}
state.client = makeClient()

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
const CHALLENGE_IN_URL = (url) => new URL(url).searchParams.get('code_challenge')
const lastFlowChallenge = () => state.calls[state.calls.length - 1]
const callbackUrl = (code) => `fatiao://auth/callback?code=${code}`

// ── ① click → challenged start URL, verifier stays home ─────────────────────
{
  state.opened.length = 0
  state.calls.length = 0
  const res = await startDesktopSignIn()
  check('① a click reports started', res.ok === true && res.value?.started === true, JSON.stringify(res))
  check('① exactly one browser tab was opened', state.opened.length === 1, JSON.stringify(state.opened))
  const opened = new URL(state.opened[0])
  check('① the opened URL is the configured origin + start path', opened.origin === state.base && opened.pathname === '/api/auth/desktop/start', opened.href)
  check('① the opened URL asks for the registered callback', opened.searchParams.get('redirect') === 'fatiao://auth/callback')
  check('① the opened URL carries a 43-char S256 challenge', /^[A-Za-z0-9_-]{43}$/.test(CHALLENGE_IN_URL(state.opened[0]) ?? ''), opened.search)
  check('① the method is S256', opened.searchParams.get('code_challenge_method') === 'S256')
  check('① NO verifier is in the URL', !/code_verifier|codeVerifier/i.test(state.opened[0]))
  check('① nothing was exchanged yet', state.calls.length === 0)
}

// ── ② the callback exchanges {code, codeVerifier} matching the challenge ────
{
  const openedChallenge = CHALLENGE_IN_URL(state.opened[0])
  const outcome = await handleDesktopAuthCallback(callbackUrl('one-time-code-1'))
  check('② the callback signs in', outcome.status === 'signed-in', JSON.stringify(outcome))
  check('② exactly one exchange happened', state.calls.length === 1, JSON.stringify(state.calls))
  const call = lastFlowChallenge()
  check('② the exchange carried the code', call?.code === 'one-time-code-1', JSON.stringify(call))
  check('② the exchange carried a verifier (not the challenge)', typeof call?.codeVerifier === 'string' && call.codeVerifier !== openedChallenge)
  check('② SHA256(verifier) === the challenge we opened', challengeForVerifier(call.codeVerifier) === openedChallenge)
  check('② the signed-in status carries plan/quota for the summary', outcome.account?.plan?.slug === 'pro' && outcome.account?.quota?.creditsRemaining === 990)
  check('② the outcome never contains the verifier', !JSON.stringify(outcome).includes(call.codeVerifier))
}

// ── ③ replay: same deep link again spends nothing ─────────────────────────
{
  const before = state.calls.length
  const outcome = await handleDesktopAuthCallback(callbackUrl('one-time-code-1'))
  check('③ a replayed callback is ignored', outcome.status === 'ignored', JSON.stringify(outcome))
  check('③ a replayed callback never reaches the network', state.calls.length === before, JSON.stringify(state.calls))
}

// ── ④ no pending flow ⇒ silent drop, no network ───────────────────────────
{
  const before = state.calls.length
  const outcome = await handleDesktopAuthCallback(callbackUrl('code-with-no-click'))
  check('④ a callback with no pending flow is ignored', outcome.status === 'ignored' && outcome.reason === 'no-pending-flow', JSON.stringify(outcome))
  check('④ it never reaches the network', state.calls.length === before)
  clearPendingSignIns()
}

// ── ⑤ two clicks: the newest flow's verifier is used ──────────────────────
{
  state.opened.length = 0
  state.calls.length = 0
  await startDesktopSignIn()
  const firstChallenge = CHALLENGE_IN_URL(state.opened[0])
  await startDesktopSignIn()
  const secondChallenge = CHALLENGE_IN_URL(state.opened[1])
  check('⑤ each click opens its own challenge', firstChallenge !== secondChallenge)
  const outcome = await handleDesktopAuthCallback(callbackUrl('one-time-code-2'))
  check('⑤ the callback still signs in', outcome.status === 'signed-in', JSON.stringify(outcome))
  const verifier = lastFlowChallenge().codeVerifier
  check('⑤ the verifier matches the MOST RECENT click', challengeForVerifier(verifier) === secondChallenge)
  check('⑤ it does not match the superseded click', challengeForVerifier(verifier) !== firstChallenge)
  check('⑤ only one exchange happened', state.calls.length === 1)
  // The first flow stays pending until its own TTL; a subsequent callback would
  // claim it (that is the documented newest-first order, not a replay).
  clearPendingSignIns()
}

// ── ⑥ a refused exchange: reported, and the flow is already gone ──────────
{
  state.opened.length = 0
  state.calls.length = 0
  await startDesktopSignIn()
  state.reject = true
  const outcome = await handleDesktopAuthCallback(callbackUrl('one-time-code-3'))
  state.reject = false
  check('⑥ a refused exchange is reported as failed', outcome.status === 'failed', JSON.stringify(outcome))
  check("⑥ the failure names the backend's PKCE code", outcome.reason === 'E_PKCE_INVALID', JSON.stringify(outcome))
  check('⑥ the flow was consumed by the attempt (no verifier left)', (await handleDesktopAuthCallback(callbackUrl('one-time-code-4'))).reason === 'no-pending-flow')
  check('⑥ the failure outcome carries no verifier', !/codeVerifier|code_verifier/.test(JSON.stringify(outcome)))
}

// ── ⑦ logout/quit clears: the next callback is inert ─────────────────────
{
  state.opened.length = 0
  state.calls.length = 0
  await startDesktopSignIn()
  clearPendingSignIns()
  const outcome = await handleDesktopAuthCallback(callbackUrl('one-time-code-5'))
  check('⑦ after clearing, a callback is ignored', outcome.status === 'ignored' && outcome.reason === 'no-pending-flow', JSON.stringify(outcome))
  check('⑦ after clearing, nothing is exchanged', state.calls.length === 0)
}

// ── ⑧ an unavailable client never opens a browser ────────────────────────
{
  state.opened.length = 0
  state.client = null
  const res = await startDesktopSignIn()
  check('⑧ sign-in fails when the account host is unavailable', res.ok === false && res.fatiaoCode === 'E_ACCOUNT_UNAVAILABLE', JSON.stringify(res))
  check('⑧ no browser tab was opened', state.opened.length === 0)
  state.client = makeClient()
}

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
assert.ok(true)
