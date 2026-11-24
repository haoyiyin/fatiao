/**
 * desktopAuth.selfcheck — the `fatiao://` sign-in URL shapes and the code ledger.
 *
 * run: node apps/desktop/src/main/fatiaoai/desktopAuth.selfcheck.mjs
 * (plain node; desktopAuth.ts imports nothing — this file also imports pkce.ts to
 * mint a REAL S256 challenge for the URL cases, so the allowlist is tested with a
 * value the implementation would actually produce)
 *
 * Why this is a gate and not a comment: this file is the ONLY place that decides
 * (a) which URL the OS browser is opened at, (b) which inbound deep link is
 * accepted, and (c) whether a code is spent twice. Each of those is a trust
 * boundary, so every accept case has a matching reject case — a permissive
 * parser here would let a `javascript:`/token-carrying link through.
 *
 * Negative controls (flip the implementation, expect red):
 *   · drop the `unknown-parameter` rejection ⇒ ④ token-in-query goes green-but-wrong;
 *   · drop the `credentials-in-url` rejection ⇒ ④ userinfo case passes;
 *   · drop `claim()` ⇒ ⑤ replay becomes true;
 *   · drop the PKCE check in the allowlist ⇒ ② challenge-less start URL passes;
 *   · put the verifier in the start URL ⇒ ⑥ only-the-challenge turns red.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  DESKTOP_AUTH_CALLBACK,
  DESKTOP_AUTH_START_PATH,
  addDesktopAuthChallenge,
  buildDesktopAuthStartUrl,
  createCallbackGuard,
  isAllowedDesktopAuthStartUrl,
  parseDesktopAuthCallback,
} from './desktopAuth.ts'
import { challengeForVerifier, createCodeVerifier } from './pkce.ts'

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

const BASE = 'https://console.example.com'
const CODE = 'AbC-123_xyz.~789'
/** A real S256 pair: the URL gate must see a well-shaped 43-char challenge. */
const CHALLENGE = challengeForVerifier(createCodeVerifier())
const START = () => addDesktopAuthChallenge(buildDesktopAuthStartUrl(BASE), CHALLENGE)

// ── ① the start URL ──────────────────────────────────────────────────────────
{
  const url = buildDesktopAuthStartUrl(BASE)
  const parsed = new URL(url)
  check('① start URL is on the account origin', parsed.origin === BASE, url)
  check('① start URL hits the desktop start path', parsed.pathname === DESKTOP_AUTH_START_PATH, parsed.pathname)
  check('① start URL carries the registered callback as redirect', parsed.searchParams.get('redirect') === DESKTOP_AUTH_CALLBACK, url)
  check('① exactly one redirect parameter', parsed.searchParams.getAll('redirect').length === 1)
  check('① a trailing slash on the base does not double up', buildDesktopAuthStartUrl(`${BASE}/`) === url)
  check('① the callback itself is fatiao://auth/callback', DESKTOP_AUTH_CALLBACK === 'fatiao://auth/callback')
}

// ── ①b PKCE parameters on the outbound start URL ──────────────────────────
{
  const parsed = new URL(START())
  check('①b the start URL carries code_challenge', parsed.searchParams.get('code_challenge') === CHALLENGE, parsed.search)
  check('①b exactly one code_challenge parameter', parsed.searchParams.getAll('code_challenge').length === 1)
  check('①b the method is S256', parsed.searchParams.get('code_challenge_method') === 'S256')
  check('①b exactly one code_challenge_method parameter', parsed.searchParams.getAll('code_challenge_method').length === 1)
  check('①b the challenge is 43 base64url chars (RFC 7636 §4.2)', /^[A-Za-z0-9_-]{43}$/.test(CHALLENGE), CHALLENGE)
  check('①b index order is preserved (redirect survives adding the challenge)', parsed.searchParams.get('redirect') === DESKTOP_AUTH_CALLBACK)
  check(
    '①b a re-added challenge does not duplicate the pair',
    (() => {
      const twice = new URL(addDesktopAuthChallenge(START(), CHALLENGE))
      return twice.searchParams.getAll('code_challenge').length === 1 && twice.searchParams.getAll('code_challenge_method').length === 1
    })(),
  )
}

// ── ② outbound allowlist ─────────────────────────────────────────────────────
{
  const good = START()
  check('② our own start URL is allowed', isAllowedDesktopAuthStartUrl(good, BASE) === true)
  check('② http is refused on a non-loopback origin', isAllowedDesktopAuthStartUrl(good.replace('https:', 'http:'), BASE) === false)
  check('② loopback http is allowed for dev', isAllowedDesktopAuthStartUrl(addDesktopAuthChallenge(buildDesktopAuthStartUrl('http://127.0.0.1:3000'), CHALLENGE), 'http://127.0.0.1:3000') === true)
  check('② a different origin is refused', isAllowedDesktopAuthStartUrl(good, 'https://evil.example') === false)
  check('② a different path is refused', isAllowedDesktopAuthStartUrl(`${BASE}/api/auth/desktop/other?redirect=${encodeURIComponent(DESKTOP_AUTH_CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, BASE) === false)
  check('② a missing redirect is refused', isAllowedDesktopAuthStartUrl(`${BASE}${DESKTOP_AUTH_START_PATH}?code_challenge=${CHALLENGE}&code_challenge_method=S256`, BASE) === false)
  check('② a foreign redirect is refused', isAllowedDesktopAuthStartUrl(`${BASE}${DESKTOP_AUTH_START_PATH}?redirect=${encodeURIComponent('https://evil.example')}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, BASE) === false)
  check('② a javascript: URL is refused', isAllowedDesktopAuthStartUrl('javascript:alert(1)', BASE) === false)
  check('② a custom scheme is refused for OUTBOUND opens', isAllowedDesktopAuthStartUrl(DESKTOP_AUTH_CALLBACK, BASE) === false)
  check('② userinfo is refused', isAllowedDesktopAuthStartUrl(`${BASE.replace('https://', 'https://u:p@')}${DESKTOP_AUTH_START_PATH}?redirect=${encodeURIComponent(DESKTOP_AUTH_CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, BASE) === false)
  check('② garbage is refused', isAllowedDesktopAuthStartUrl('not a url', BASE) === false)
  // PKCE is NOT optional on an outbound start URL: a challenge-less one would make
  // the backend mint a code we cannot prove, so it must never be opened.
  check('② a start URL without PKCE is refused', isAllowedDesktopAuthStartUrl(buildDesktopAuthStartUrl(BASE), BASE) === false)
  check('② a short/malformed challenge is refused', isAllowedDesktopAuthStartUrl(`${BASE}${DESKTOP_AUTH_START_PATH}?redirect=${encodeURIComponent(DESKTOP_AUTH_CALLBACK)}&code_challenge=short&code_challenge_method=S256`, BASE) === false)
  check('② a plain method is refused (S256 only)', isAllowedDesktopAuthStartUrl(`${BASE}${DESKTOP_AUTH_START_PATH}?redirect=${encodeURIComponent(DESKTOP_AUTH_CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=plain`, BASE) === false)
  check('② a missing method is refused', isAllowedDesktopAuthStartUrl(`${BASE}${DESKTOP_AUTH_START_PATH}?redirect=${encodeURIComponent(DESKTOP_AUTH_CALLBACK)}&code_challenge=${CHALLENGE}`, BASE) === false)
  check(
    '② a duplicated challenge pair is refused',
    isAllowedDesktopAuthStartUrl(`${BASE}${DESKTOP_AUTH_START_PATH}?redirect=${encodeURIComponent(DESKTOP_AUTH_CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, BASE) === false,
  )
}

// ── ③ accepted callbacks ─────────────────────────────────────────────────────
{
  const ok = parseDesktopAuthCallback(`fatiao://auth/callback?code=${CODE}`)
  check('③ a code-only callback is accepted', ok.ok === true && ok.code === CODE, JSON.stringify(ok))
  const withState = parseDesktopAuthCallback(`fatiao://auth/callback?code=${CODE}&state=opaque-state`)
  check('③ the optional state is carried through', withState.ok === true && withState.state === 'opaque-state', JSON.stringify(withState))
  const upperHost = parseDesktopAuthCallback(`fatiao://AUTH/callback?code=${CODE}`)
  check('③ an upper-cased host is accepted (OS normalisation)', upperHost.ok === true, JSON.stringify(upperHost))
  check('③ no state key when the backend omits it', ok.ok === true && !('state' in ok))
}

// ── ④ rejected callbacks (every one must be a silent drop) ───────────────────
{
  const cases = [
    ['http://auth/callback?code=' + CODE, 'wrong-scheme'],
    ['fatiao://evil/callback?code=' + CODE, 'wrong-host'],
    ['fatiao://auth/other?code=' + CODE, 'wrong-path'],
    ['fatiao://auth/callback/?code=' + CODE, 'wrong-path'],
    ['fatiao://u:p@auth/callback?code=' + CODE, 'credentials-in-url'],
    ['fatiao://auth/callback?code=' + CODE + '#frag', 'query-or-fragment'],
    ['fatiao://auth/callback', 'missing-code'],
    ['fatiao://auth/callback?code=', 'code-out-of-range'],
    ['fatiao://auth/callback?code=short', 'code-out-of-range'],
    ['fatiao://auth/callback?code=' + 'a'.repeat(600), 'code-out-of-range'],
    ['fatiao://auth/callback?code=' + CODE + '&access_token=SECRET', 'token-parameter'],
    ['fatiao://auth/callback?code=' + CODE + '&refreshToken=SECRET', 'token-parameter'],
    ['fatiao://auth/callback?code=' + CODE + '&api_key=SECRET', 'token-parameter'],
    ['fatiao://auth/callback?code=' + CODE + '&note=hi', 'unknown-parameter'],
    ['fatiao://auth/callback?code=' + CODE + '&state=a&state=b', 'duplicate-state'],
    ['fatiao://auth/callback?code=a&code=' + CODE, 'duplicate-code'],
    ['fatiao://auth/callback?code=has%20space', 'code-out-of-range'],
    ['javascript:alert(1)', 'wrong-scheme'],
    ['', 'not-a-url'],
  ]
  for (const [url, reason] of cases) {
    const res = parseDesktopAuthCallback(url)
    check(`④ ${reason}: ${url.slice(0, 56)}`, res.ok === false && res.reason === reason, JSON.stringify(res))
  }
  check('④ a non-string is refused', parseDesktopAuthCallback(undefined).ok === false && parseDesktopAuthCallback(42).ok === false)
  check('④ an oversized blob is refused before parsing', parseDesktopAuthCallback('fatiao://auth/callback?code=' + 'a'.repeat(5000)).ok === false)
  check(
    '④ no rejection leaks the code back to the caller',
    cases.every(([url]) => {
      const res = parseDesktopAuthCallback(url)
      return res.ok === false && !('code' in res)
    }),
  )
}

// ── ⑤ the single-use ledger ─────────────────────────────────────────────────
{
  let t = 0
  const guard = createCallbackGuard(() => t, 1000, 3)
  check('⑤ the first claim wins', guard.claim('CODE-A') === true)
  check('⑤ the same code cannot be claimed twice', guard.claim('CODE-A') === false)
  check('⑤ a different code is independent', guard.claim('CODE-B') === true)
  t = 2000 // CODE-A/CODE-B are now older than the 1000ms ttl
  check('⑤ an expired code may be claimed again', guard.claim('CODE-A') === true)
  check('⑤ the ledger is bounded (maxEntries)', guard.claim('CODE-C') === true && guard.claim('CODE-D') === true)
  check('⑤ the oldest entry was evicted', guard.claim('CODE-B') === true)
}

// ── ⑥ source gate: signIn.ts wires the pieces in the right order ────────────
// (signIn.ts imports electron, so it cannot be executed here — the shape is
// what matters: build the URL ourselves, allowlist it, and never let the
// inbound callback touch the outbound `assertOpenExternalUrl` gate, which would
// reject `fatiao:` and silently break every sign-in.)
{
  const src = readFileSync(new URL('./signIn.ts', import.meta.url), 'utf8')
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  check('⑥ start URL is built from the configured base, not from a caller', /buildDesktopAuthStartUrl\(base\)/.test(code))
  check('⑥ the S256 challenge is added before the URL is checked', code.indexOf('addDesktopAuthChallenge(buildDesktopAuthStartUrl(base)') >= 0 && code.indexOf('addDesktopAuthChallenge(') < code.indexOf('isAllowedDesktopAuthStartUrl('))
  check('⑥ the URL is re-checked before it reaches the OS', /isAllowedDesktopAuthStartUrl\(url, base\)/.test(code))
  check('⑥ openExternal is called exactly once', (code.match(/shell\.openExternal\(/g) ?? []).length === 1)
  check('⑥ openExternal receives the checked URL variable', /shell\.openExternal\(url\)/.test(code))
  check(
    '⑥ the inbound callback does NOT go through the outbound URL gate',
    !/assertOpenExternalUrl/.test(code),
  )
  check('⑥ the verifier is minted by the pending-flow registry (main only)', /pendingFlows\.begin\(\)/.test(code) && /createPendingFlowStore\(\)/.test(code))
  check('⑥ only the CHALLENGE rides the start URL', /flow\.challenge/.test(code) && !/searchParams\.set\('code_verifier'/.test(code) && !/\$\{flow\.verifier\}/.test(code))
  check('⑥ a failed OS hand-off drops the flow instead of leaving it pending', /catch[\s\S]{0,220}pendingFlows\.drop\(flow\.state\)/.test(code))
  check('⑥ the callback claims the pending flow before the exchange', code.indexOf('pendingFlows.claim(parsed.state)') >= 0 && code.indexOf('pendingFlows.claim(parsed.state)') < code.indexOf('loginWithCode('))
  check('⑥ a callback with no pending flow never reaches the network', /if \(!flow\) return \{ status: 'ignored', reason: 'no-pending-flow' \}/.test(code))
  check('⑥ the verifier is sent ONLY as the exchange verifier', (code.match(/flow\.verifier/g) ?? []).length === 1 && /loginWithCode\(parsed\.code, flow\.verifier\)/.test(code))
  check('⑥ logout/quit can clear the registry', /export function clearPendingSignIns\(\)/.test(code) && /pendingFlows\.clear\(\)/.test(code))
  check('⑥ the callback is parsed strictly before any network call', code.indexOf('parseDesktopAuthCallback(rawUrl)') < code.indexOf('loginWithCode('))
  check('⑥ a replayed code is dropped before the exchange', code.indexOf('guard.claim(parsed.code)') < code.indexOf('loginWithCode('))
  check('⑥ every parse rejection is a silent ignore, never a throw', /if \(!parsed\.ok\) return \{ status: 'ignored', reason: parsed\.reason \}/.test(code))
  check('⑥ the file never logs', !/console\.(log|warn|error|debug)/.test(code))
  check('⑥ no token is read out of the callback', !/searchParams\.get\('(access_token|refreshToken|token)'\)/.test(code))
}

// ── ⑦ source gate: the verifier never crosses to the renderer ───────────────
// The preload bridge, the IPC surface and the renderer control are read here so a
// later lane cannot quietly add a "give me the verifier" channel.
{
  const preload = readFileSync(new URL('../../preload/fatiaoai/fatiaoaiAccount.ts', import.meta.url), 'utf8')
  const ipc = readFileSync(new URL('./accountIpc.ts', import.meta.url), 'utf8')
  const button = readFileSync(new URL('../../renderer/src/layout/FatiaoAccountButton.tsx', import.meta.url), 'utf8')
  const account = readFileSync(new URL('./account.ts', import.meta.url), 'utf8')
  check('⑦ preload exposes no verifier/challenge channel', !/verifier|code_challenge|challenge/i.test(preload.replace(/\/\*[\s\S]*?\*\//g, '')))
  check('⑦ account IPC carries no verifier in any envelope', !/codeVerifier/.test(ipc))
  check('⑦ the renderer never names a verifier', !/codeVerifier|code_verifier|code_challenge/i.test(button))
  check('⑦ the account client forwards the verifier only inside the exchange body', /codeVerifier \? \{ code, codeVerifier \} : \{ code \}/.test(account))
}

// ── ⑧ source gate: callback state is INITIALIZED before the boot call (TDZ) ──
// index.ts imports electron, so it cannot be executed here — the property that broke
// Windows cold start is *order of evaluation*, and order is readable from the source:
// the launch sequence calls `registerDesktopAuthProtocol()` at module top level (it must
// run before the Steam gate's await), that call synchronously consumes `process.argv`, and
// `consumeDesktopAuthArgv` reads `desktopAuthReady`. Function declarations hoist, `let`
// does not — so with the two `let`s declared BELOW that call, a cold start launched as the
// deep link threw `ReferenceError: Cannot access 'desktopAuthReady' before initialization`
// and the browser sign-in never left "Waiting for your browser…".
//
// Negative control: move the `let desktopAuthReady = false` /
// `let pendingDesktopAuthUrl: string | undefined` pair back down next to the route docs
// (below the launch sequence) ⇒ ⑧ goes red, the rest of this file stays green.
{
  const src = readFileSync(new URL('../index.ts', import.meta.url), 'utf8')
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  const at = (re) => code.search(re)

  const callSite = at(/^[ \t]*registerDesktopAuthProtocol\(\)[ \t]*$/m)
  const declaration = at(/^let desktopAuthReady = false$/m)
  const pendingDeclaration = at(/^let pendingDesktopAuthUrl(: string \| undefined)?$/m)
  const readyAt = at(/^[ \t]*app\.whenReady\(\)/m)

  check('⑧ the boot call and both declarations are present', callSite >= 0 && declaration >= 0 && pendingDeclaration >= 0, JSON.stringify({ callSite, declaration, pendingDeclaration }))
  check(
    '⑧ `desktopAuthReady` is initialized BEFORE the boot call consumes argv',
    declaration >= 0 && callSite >= 0 && declaration < callSite,
    `declared@${declaration} bootCall@${callSite}`,
  )
  check(
    '⑧ the parked callback URL is initialized BEFORE the boot call',
    pendingDeclaration >= 0 && callSite >= 0 && pendingDeclaration < callSite,
    `declared@${pendingDeclaration} bootCall@${callSite}`,
  )
  check(
    '⑧ the boot call still runs at module top level, before whenReady',
    callSite >= 0 && readyAt >= 0 && callSite < readyAt,
    `bootCall@${callSite} whenReady@${readyAt}`,
  )
  // A second `let` of the same name (a shadow / a leftover old pair) would defeat the order
  // check above while the runtime keeps throwing — so the binding must be declared exactly once.
  check('⑧ `desktopAuthReady` is declared exactly once', (code.match(/\blet desktopAuthReady\b/g) ?? []).length === 1)
  check('⑧ the parked URL is declared exactly once', (code.match(/\blet pendingDesktopAuthUrl\b/g) ?? []).length === 1)

  // The three delivery routes and the strict consumer must survive the move.
  const fnStart = at(/^function registerDesktopAuthProtocol\(\)/m)
  const body = fnStart >= 0 ? code.slice(fnStart, code.indexOf('\nfunction bootstrap()', fnStart)) : ''
  check('⑧ registration still happens before whenReady (early listener)', fnStart >= 0 && fnStart < readyAt)
  check('⑧ the cold-start argv route is still consumed at registration time', /consumeDesktopAuthArgv\(process\.argv\)/.test(body))
  check('⑧ the macOS open-url route is still subscribed', /app\.on\('open-url'/.test(body) && /consumeDesktopAuthArgv\(\[url\]\)/.test(body))
  check('⑧ the second-instance route is still consumed', /app\.on\('second-instance'[\s\S]{0,400}consumeDesktopAuthArgv\(argv\)/.test(code))
  check(
    '⑧ an early callback is still parked, not dropped',
    /if \(!desktopAuthReady\) \{[\s\S]{0,120}pendingDesktopAuthUrl = url/.test(code),
  )
  check(
    '⑧ the parked URL is flushed only after `ready` is set',
    /function flushPendingDesktopAuthUrl\(\): void \{[\s\S]{0,160}desktopAuthReady = true[\s\S]{0,200}consumeDesktopAuthArgv\(\[url\]\)/.test(code),
  )
}

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
assert.ok(true)
