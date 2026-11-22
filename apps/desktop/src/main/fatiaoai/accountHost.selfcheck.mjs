#!/usr/bin/env node
/**
 * accountHost.selfcheck — where the FatiaoAI account ORIGIN comes from.
 *
 * run: node --import tsx apps/desktop/src/main/fatiaoai/accountHost.selfcheck.mjs
 *
 * Why this gate exists (issue #23, client acceptance against the disposable
 * test channel): the ONLY way to point a desktop build at a non-production
 * FatiaoAI origin is `FATIAO_ACCOUNT_BASE_URL`, and that one variable feeds two
 * different things — the account API client AND the `fatiao://` sign-in start
 * URL. Nothing pinned that, so "the test-channel origin" was a convention held
 * in an operator's shell history. This gate makes it reproducible and pins the
 * three properties the acceptance depends on:
 *
 *   ① unset ⇒ the shipped production console origin, byte-identical to
 *     `DEFAULT_FATIAO_ACCOUNT_BASE_URL` (a test-channel run must never change
 *     the default for everybody else);
 *   ② set ⇒ that origin verbatim (surrounding whitespace trimmed) and the
 *     start URL built from it passes the outbound allowlist — including the
 *     `http://127.0.0.1:<port>` shape the disposable test channel uses;
 *   ③ the boot-time value is PINNED: `configureFatiaoAccountHost()` snapshots the
 *     origin, so a later env mutation cannot move a running app's sign-in URL
 *     away from the origin its credential store was pointed at.
 *
 * And the anti-leak half, which is the reason the acceptance may run against a
 * disposable stack at all: while signed out the host must report NO provider
 * base URL and hand NO gateway URL to a sandbox worker (the pack keeps its
 * shipped local proxy), and `FATIAO_ACCOUNT_GATEWAY_URL` — a value that arrives
 * from the worker side — must never be able to move the ACCOUNT origin.
 *
 * What is deliberately NOT asserted: a blank/whitespace-only value. It is an
 * operator error that produces an unusable start URL (recorded in
 * `docs/analysis/issue-23-client-acceptance.md` §4); pinning it as correct
 * behaviour here would make the trap permanent.
 *
 * No electron, no network, no keyring: `encryptedAccountPersistence()` only
 * builds closures, so this runs under plain node + tsx.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_FATIAO_ACCOUNT_BASE_URL,
} from './account.ts'
import {
  FATIAO_ACCOUNT_GATEWAY_ENV,
  configureFatiaoAccountHost,
  fatiaoAccountBaseUrl,
  fatiaoAccountGatewayEnv,
  fatiaoAccountProviderBaseUrl,
  getFatiaoAccountClient,
  tryFatiaoAccountClient,
} from './accountHost.ts'
import {
  addDesktopAuthChallenge,
  buildDesktopAuthStartUrl,
  isAllowedDesktopAuthStartUrl,
} from './desktopAuth.ts'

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

/** The origin the disposable stack in `fatiaoai` serves (compose.test-channel.yml). */
const TEST_ORIGIN = 'http://127.0.0.1:14161'
/** A real S256-shaped challenge: the allowlist rejects anything shorter. */
const CHALLENGE = 'a'.repeat(43)
const startUrlFor = (base) => addDesktopAuthChallenge(buildDesktopAuthStartUrl(base), CHALLENGE)

const savedEnv = {
  base: process.env['FATIAO_ACCOUNT_BASE_URL'],
  gateway: process.env[FATIAO_ACCOUNT_GATEWAY_ENV],
}
process.on('exit', () => {
  for (const [key, value] of [
    ['FATIAO_ACCOUNT_BASE_URL', savedEnv.base],
    [FATIAO_ACCOUNT_GATEWAY_ENV, savedEnv.gateway],
  ]) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

delete process.env['FATIAO_ACCOUNT_BASE_URL']
delete process.env[FATIAO_ACCOUNT_GATEWAY_ENV]

// ── ① signed out, nothing configured: the shipped default, untouched ────────
{
  check('① the host starts with no account client', tryFatiaoAccountClient() === null)
  check(
    '① an unconfigured client is an error, not a silent null',
    (() => {
      try {
        getFatiaoAccountClient()
        return false
      } catch (err) {
        return err instanceof Error && /not configured/.test(err.message)
      }
    })(),
  )
  check('① the shipped default is still the production console host', DEFAULT_FATIAO_ACCOUNT_BASE_URL === 'https://console.example.com', DEFAULT_FATIAO_ACCOUNT_BASE_URL)
  check('① an unset env resolves to that default', fatiaoAccountBaseUrl() === DEFAULT_FATIAO_ACCOUNT_BASE_URL, fatiaoAccountBaseUrl())
  check(
    '① the default start URL is allowlisted',
    isAllowedDesktopAuthStartUrl(startUrlFor(DEFAULT_FATIAO_ACCOUNT_BASE_URL), DEFAULT_FATIAO_ACCOUNT_BASE_URL) === true,
  )
}

// ── ② the test-channel origin is honoured verbatim and is allowlisted ───────
{
  process.env['FATIAO_ACCOUNT_BASE_URL'] = TEST_ORIGIN
  check('② the test-channel origin is used verbatim', fatiaoAccountBaseUrl() === TEST_ORIGIN, fatiaoAccountBaseUrl())

  process.env['FATIAO_ACCOUNT_BASE_URL'] = `  ${TEST_ORIGIN}  `
  check('② surrounding whitespace is trimmed (copy-pasted export)', fatiaoAccountBaseUrl() === TEST_ORIGIN, JSON.stringify(fatiaoAccountBaseUrl()))

  const url = startUrlFor(TEST_ORIGIN)
  const parsed = new URL(url)
  check('② the sign-in start URL rides the test origin', parsed.origin === TEST_ORIGIN, url)
  check('② it hits the backend desktop start path', parsed.pathname === '/api/auth/desktop/start', parsed.pathname)
  check('② it asks for the registered fatiao:// callback', parsed.searchParams.get('redirect') === 'fatiao://auth/callback')
  check('② loopback http is allowlisted (the only non-https origin allowed)', isAllowedDesktopAuthStartUrl(url, TEST_ORIGIN) === true)
  check('② the same URL is refused against a different origin', isAllowedDesktopAuthStartUrl(url, DEFAULT_FATIAO_ACCOUNT_BASE_URL) === false)
  // The test channel is loopback by construction; a plain-http NON-loopback
  // host is still refused, so "point it at a test origin" cannot become
  // "allow plaintext anywhere".
  check(
    '② http on a non-loopback host stays refused',
    isAllowedDesktopAuthStartUrl(startUrlFor('http://test-channel.local:14161'), 'http://test-channel.local:14161') === false,
  )
}

// ── ③ the boot value is pinned; a worker-side env cannot move the origin ────
{
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-accountHost-'))
  process.on('exit', () => {
    try {
      rmSync(dataRoot, { recursive: true, force: true })
    } catch {
      /* already gone */
    }
  })

  process.env['FATIAO_ACCOUNT_BASE_URL'] = TEST_ORIGIN
  configureFatiaoAccountHost(dataRoot)
  check('③ configure() installs the one client', tryFatiaoAccountClient() !== null)

  process.env['FATIAO_ACCOUNT_BASE_URL'] = 'https://example.invalid'
  check('③ the origin is snapshotted at boot, not re-read per click', fatiaoAccountBaseUrl() === TEST_ORIGIN, fatiaoAccountBaseUrl())

  // A gateway URL reaches this module from the SANDBOX WORKER spawn path. It
  // must steer provider registration and nothing else.
  process.env[FATIAO_ACCOUNT_GATEWAY_ENV] = 'http://127.0.0.1:9/secret/v1'
  check('③ a gateway URL never becomes the account origin', fatiaoAccountBaseUrl() === TEST_ORIGIN, fatiaoAccountBaseUrl())
  check('③ signed out, the provider base URL is the worker URL and only that', fatiaoAccountProviderBaseUrl() === 'http://127.0.0.1:9/secret/v1', String(fatiaoAccountProviderBaseUrl()))

  delete process.env[FATIAO_ACCOUNT_GATEWAY_ENV]
  check('③ signed out with no worker URL: no provider override', fatiaoAccountProviderBaseUrl() === undefined, String(fatiaoAccountProviderBaseUrl()))
  check('③ signed out: no gateway URL is handed to a spawned worker', Object.keys(fatiaoAccountGatewayEnv()).length === 0, JSON.stringify(fatiaoAccountGatewayEnv()))

  // A second configure() is a no-op: one client + one gateway per main process.
  const before = fatiaoAccountBaseUrl()
  configureFatiaoAccountHost(join(dataRoot, 'other'))
  check('③ a second configure() does not re-point a live host', fatiaoAccountBaseUrl() === before, fatiaoAccountBaseUrl())
}

// ── ④ source gate: the origin has exactly one reader ────────────────────────
{
  const src = readFileSync(new URL('./accountHost.ts', import.meta.url), 'utf8')
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  check('④ the account origin is read from FATIAO_ACCOUNT_BASE_URL only', !/process\.env\[(?!'FATIAO_ACCOUNT_BASE_URL')/.test(code.replace(/\n.*FATIAO_ACCOUNT_GATEWAY_ENV.*/g, '')))
  check('④ the production default is imported, never re-typed as a literal', /DEFAULT_FATIAO_ACCOUNT_BASE_URL/.test(code) && !/console\.fatiaoai\.com/.test(code))
  check('④ no test-channel origin is hardcoded into the host', !/127\.0\.0\.1:1416|test-channel/i.test(code))
}

console.log(`\n${checks - failed}/${checks} checks passed`)
if (failed > 0) process.exit(1)
assert.ok(true)
