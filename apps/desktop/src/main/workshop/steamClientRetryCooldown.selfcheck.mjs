#!/usr/bin/env node
/**
 * steamClient retry-cooldown selfcheck — run from worktree root:
 *   node apps/desktop/src/main/workshop/steamClientRetryCooldown.selfcheck.mjs
 *
 * Why this gate exists: when Steam is not running the renderer repeatedly
 * probes steam:profile / workshop IPC. Without a cooldown each probe cleared
 * `attempted` and synchronously called SteamAPI_Init again dozens of times per
 * minute. This verifies the 3s throttle, the force escape hatch, and that an
 * allowed retry actually resets `attempted`. No Steam/electron is loaded: the
 * state is seeded through the test-only reset hook and the clock is injected.
 */
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const {
  STEAM_RETRY_COOLDOWN_MS,
  retrySteamInitIfFailed,
  resetSteamClientForTest,
} = await import('./steamClient.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

check(STEAM_RETRY_COOLDOWN_MS === 3000, 'STEAM_RETRY_COOLDOWN_MS is 3000ms')

// A failed init at t=10_000 leaves `attempted=true` and the failure timestamp.
resetSteamClientForTest({ attempted: true, lastFailedInitAt: 10_000 })

// Within the cooldown: throttled, returns false and leaves `attempted` true.
check(
  retrySteamInitIfFailed({ now: 10_000 }) === false,
  'just-failed init: retry is throttled',
)
check(
  retrySteamInitIfFailed({ now: 11_000 }) === false,
  'within cooldown (1s): retry is throttled',
)
check(
  retrySteamInitIfFailed({ now: 12_999 }) === false,
  'one ms before cooldown ends: retry is throttled',
)
// Still throttled after several probes (attempted was not cleared).
check(
  retrySteamInitIfFailed({ now: 12_999 }) === false,
  'repeated probes within cooldown stay throttled',
)

// Exactly at the boundary the retry is allowed and resets `attempted`.
check(
  retrySteamInitIfFailed({ now: 13_000 }) === true,
  'at cooldown boundary (3s): retry allowed',
)
// Because the allowed retry reset `attempted`, a fresh probe at the same
// timestamp is not re-throttled even though lastFailedInitAt is unchanged.
check(
  retrySteamInitIfFailed({ now: 13_000 }) === true,
  'allowed retry cleared attempted',
)

// `force: true` bypasses the cooldown and resets `attempted`.
resetSteamClientForTest({ attempted: true, lastFailedInitAt: 20_000 })
check(
  retrySteamInitIfFailed({ now: 20_500, force: true }) === true,
  'force retry bypasses cooldown',
)
check(
  retrySteamInitIfFailed({ now: 20_500 }) === true,
  'force retry cleared attempted (next probe not throttled)',
)

// A live cached client is never discarded.
const fakeClient = { ok: true }
resetSteamClientForTest({ cached: fakeClient, attempted: true, lastFailedInitAt: 30_000 })
check(
  retrySteamInitIfFailed({ now: 30_000, force: true }) === false,
  'cached client: retry returns false even with force',
)

// Reset clears the failure timestamp: no stale throttle after a test reset.
resetSteamClientForTest()
check(
  retrySteamInitIfFailed({ now: 40_000 }) === true,
  'test reset clears failure cooldown state',
)

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
