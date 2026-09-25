#!/usr/bin/env node
/**
 * steamLaunchGate selfcheck — run from the worktree root:
 *   node apps/desktop/src/main/workshop/steamLaunchGate.selfcheck.mjs
 *
 * Drives every branch of the packaged Steam launch gate with injected fake
 * probe/start/relaunch functions — no electron, no Steam, no network, no
 * process restarts. Also asserts the pure decision helpers (app-id env parsing,
 * install candidates, licence/preferred app id, messages, log format).
 *
 * steamClient.ts is imported transitively for shouldSkipSteamRelaunch, so the
 * @fatiao/shared + extension-less TS resolve hooks mirror
 * steamRelaunchBypass.selfcheck.mjs.
 */
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join as joinPath } from 'node:path'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(joinPath(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier)
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})

const mod = await import('./steamLaunchGate.ts')

let failed = 0
let passed = 0
function check(cond, label) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}
function eq(actual, expected, label) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(a === e, label + ' (expected ' + e + ', got ' + a + ')')
}

// ── 1. parseSteamAppIdEnv ─────────────────────────────────────────────────
eq(mod.parseSteamAppIdEnv({ SteamAppId: '1416190' }), 1416190, 'SteamAppId parsed')
eq(mod.parseSteamAppIdEnv({ SteamGameId: '1416500' }), 1416500, 'SteamGameId parsed when SteamAppId unset')
eq(mod.parseSteamAppIdEnv({ SteamAppId: '0', SteamGameId: '1416500' }), 1416500, 'zero SteamAppId falls through')
eq(mod.parseSteamAppIdEnv({ SteamAppId: 'abc' }), null, 'non-numeric is null')
eq(mod.parseSteamAppIdEnv({ SteamAppId: '  ' }), null, 'blank is null')
eq(mod.parseSteamAppIdEnv({}), null, 'empty env is null')
eq(mod.parseSteamAppIdEnv(undefined), null, 'undefined env is null')

// ── 2. install candidates ─────────────────────────────────────────────────
const win = mod.steamInstallCandidates('win32', { 'ProgramFiles(x86)': 'C:\\PF86', ProgramFiles: 'C:\\PF', LOCALAPPDATA: 'C:\\LA' }, 'C:\\Users\\u')
eq(win, [
  joinPath('C:\\PF86', 'Steam', 'steam.exe'),
  joinPath('C:\\PF', 'Steam', 'steam.exe'),
  joinPath('C:\\LA', 'Steam', 'steam.exe'),
], 'win32 candidates ordered pf86/pf/local')
const mac = mod.steamInstallCandidates('darwin', {}, '/Users/u')
check(mac.includes('/Applications/Steam.app'), 'darwin candidates include /Applications/Steam.app')
check(mac.some((p) => p.endsWith(joinPath('Library', 'Application Support', 'Steam', 'steamapps'))), 'darwin candidates include app support')

// ── 3. licence / preferred app id ─────────────────────────────────────────
check(mod.ownsFatiao([1416190]) === true, 'owns official')
check(mod.ownsFatiao([1416500]) === true, 'owns demo')
check(mod.ownsFatiao([1416500, 1416190]) === true, 'owns both')
check(mod.ownsFatiao([]) === false, 'owns nothing')
check(mod.ownsFatiao(undefined) === false, 'undefined owned list')
check(mod.ownsFatiao([999]) === false, 'unrelated app id')
eq(mod.preferredLaunchAppId([1416190, 1416500]), 1416190, 'prefers official when owned')
eq(mod.preferredLaunchAppId([1416500]), 1416500, 'demo-only account launches demo')
eq(mod.preferredLaunchAppId([]), 1416500, 'empty list falls back to demo id')

// ── 4. messages + log format ──────────────────────────────────────────────
for (const reason of ['no-steam-install', 'not-logged-in', 'steam-unreachable', 'not-owned', 'error']) {
  const msg = mod.steamGateMessage(reason)
  check(typeof msg.title === 'string' && msg.title.length > 0, `message title for ${reason}`)
  check(msg.body.includes('\n\n'), `bilingual body for ${reason}`)
}
check(mod.steamGateMessage('not-owned').body.includes('未拥有 Fatiao'), 'not-owned body mentions the product')
const line = mod.formatGateLogLine({
  ts: '2026-09-24T00:00:00.000Z',
  outcome: 'failed',
  reason: 'not-owned',
  envAppId: null,
  platform: 'win32',
  installed: true,
  initError: null,
  steamId64: '76561198841723355',
  ownedAppIds: [1416500],
})
check(line.includes('reason=not-owned'), 'log line carries the reason')
check(line.includes('owned=[1416500]'), 'log line carries owned ids')
check(line.includes('steamId64="76561198841723355"'), 'log line quotes the steam id')

// ── 5. orchestrator branches ──────────────────────────────────────────────
function makeDeps(overrides = {}) {
  const events = { logs: [], dialogs: [], starts: 0, relaunches: [], probes: 0 }
  let probeResults = overrides.probes ?? [{ available: true, steamId64: '1', ownedAppIds: [1416190] }]
  let clock = 0
  const deps = {
    isPackaged: true,
    env: {},
    platform: 'win32',
    home: 'C:\\Users\\u',
    probe: async () => {
      events.probes++
      const idx = Math.min(events.probes - 1, probeResults.length - 1)
      return probeResults[idx]
    },
    startSteam: () => {
      events.starts++
      return overrides.startSteamReturn ?? true
    },
    relaunchViaSteam: (appId) => {
      events.relaunches.push(appId)
      return overrides.relaunchReturn ?? true
    },
    sleep: async () => {},
    now: () => clock++,
    exists: overrides.exists ?? (() => true),
    showErrorBox: (title, body) => {
      events.dialogs.push({ title, body })
    },
    logLine: (l) => {
      events.logs.push(l)
    },
    pollMs: 1,
    timeoutMs: 3,
    quickTimeoutMs: 2,
    attemptsForSteamLaunched: 2,
  }
  return { deps, events, setProbes: (p) => { probeResults = p } }
}

// (a) dev build → continue, nothing touched
{
  const { deps, events } = makeDeps()
  const r = await mod.runSteamLaunchGate({ ...deps, isPackaged: false })
  eq(r, 'continue', 'dev build continues')
  eq(events.probes, 0, 'dev build never probes')
}
// (b) bypass env → continue, logs a skip line
{
  const { deps, events } = makeDeps()
  const r = await mod.runSteamLaunchGate({ ...deps, env: { FATIAO_SKIP_STEAM_RELAUNCH: '1' } })
  eq(r, 'continue', 'bypass continues')
  eq(events.probes, 0, 'bypass never probes')
  check(events.logs.some((l) => l.includes('outcome=skip')), 'bypass logs skip')
}
// (b2) unsupported platform (packaged linux target) → continue, nothing touched
{
  const { deps, events } = makeDeps()
  const r = await mod.runSteamLaunchGate({ ...deps, platform: 'linux' })
  eq(r, 'continue', 'unsupported platform continues (no brick)')
  eq(events.probes, 0, 'unsupported platform never probes')
  eq(events.dialogs.length, 0, 'unsupported platform shows no dialog')
  check(events.logs.some((l) => l.includes('unsupported platform')), 'unsupported platform logged')
}
// (b3) app-id order: launch id first, then official, then demo, deduped
{
  eq(mod.steamGateAppIdOrder(null), [1416190, 1416500], 'no env id → official then demo')
  eq(mod.steamGateAppIdOrder(1416500), [1416500, 1416190], 'demo launch id first')
  eq(mod.steamGateAppIdOrder(1416190), [1416190, 1416500], 'official launch id first')
  eq(mod.steamGateAppIdOrder(999), [1416190, 1416500], 'unrelated env id ignored')
}
// (c) Steam launched us + owned → continue
{
  const { deps, events } = makeDeps()
  const r = await mod.runSteamLaunchGate({ ...deps, env: { SteamAppId: '1416190' } })
  eq(r, 'continue', 'steam-launched + owned continues')
  eq(events.starts, 0, 'steam-launched never starts Steam')
  eq(events.relaunches, [], 'steam-launched never re-relaunches')
  check(events.logs.some((l) => l.includes('outcome=continue')), 'steam-launched logs continue')
}
// (d) Steam launched us + probe unavailable → not-logged-in + dialog + log
{
  const { deps, events } = makeDeps({ probes: [{ available: false, initError: 'boom' }] })
  const r = await mod.runSteamLaunchGate({ ...deps, env: { SteamAppId: '1416190' } })
  eq(r, 'failed', 'steam-launched + unavailable fails')
  eq(events.dialogs.length, 1, 'failure shows exactly one dialog')
  check(events.logs.some((l) => l.includes('reason=not-logged-in')), 'reason is not-logged-in')
  check(events.logs.some((l) => l.includes('initError="boom"')), 'init error is logged')
}
// (e) Steam launched us + not owned → not-owned
{
  const { deps, events } = makeDeps({ probes: [{ available: true, steamId64: '7', ownedAppIds: [] }] })
  const r = await mod.runSteamLaunchGate({ ...deps, env: { SteamAppId: '1416190' } })
  eq(r, 'failed', 'steam-launched + unowned fails')
  check(events.logs.some((l) => l.includes('reason=not-owned')), 'reason is not-owned')
  check(events.dialogs[0].body.includes('未拥有'), 'dialog explains missing licence')
}
// (f) direct launch, even when Steam is installed and a licence exists → continue, never start/handoff
{
  const { deps, events } = makeDeps({
    startSteamReturn: true,
    probes: [
      { available: false, initError: 'not running' },
      { available: true, steamId64: '9', ownedAppIds: [1416190] },
    ],
  })
  const r = await mod.runSteamLaunchGate({ ...deps })
  eq(r, 'continue', 'direct launch continues without Steam')
  eq(events.probes, 0, 'direct launch never probes')
  eq(events.starts, 0, 'direct launch never starts Steam')
  eq(events.relaunches, [], 'direct launch never hands off')
  eq(events.dialogs.length, 0, 'direct launch shows no dialog')
  check(events.logs.some((l) => l.includes('direct launch, steam client not required')), 'direct launch logged')
}
// (g) direct launch, demo-only account still just boots (no relaunch)
{
  const { deps, events } = makeDeps({
    probes: [{ available: true, steamId64: '9', ownedAppIds: [1416500] }],
  })
  const r = await mod.runSteamLaunchGate({ ...deps })
  eq(r, 'continue', 'demo-only direct launch continues')
  eq(events.relaunches, [], 'demo direct launch does not relaunch')
}
// (h) direct launch, Steam unreachable / not running → still continue
{
  const { deps, events } = makeDeps({ probes: [{ available: false, initError: 'timeout' }] })
  const r = await mod.runSteamLaunchGate({ ...deps, env: { ProgramFiles: 'C:\\PF' }, timeoutMs: 3 })
  eq(r, 'continue', 'unreachable steam does not block a direct launch')
  eq(events.probes, 0, 'unreachable path never probes')
  eq(events.dialogs.length, 0, 'unreachable path shows no dialog')
}
// (i) direct launch, no Steam install at all → continue (copied binary)
{
  const { deps, events } = makeDeps({ exists: () => false, probes: [{ available: false }] })
  const r = await mod.runSteamLaunchGate({ ...deps, quickTimeoutMs: 2 })
  eq(r, 'continue', 'missing steam install still boots')
  eq(events.starts, 0, 'missing install never starts Steam')
  eq(events.dialogs.length, 0, 'missing install shows no dialog')
}
// (i2) relaunchViaSteam=false is irrelevant: direct launch never calls it
{
  const { deps, events } = makeDeps({ relaunchReturn: false })
  const r = await mod.runSteamLaunchGate({ ...deps })
  eq(r, 'continue', 'failed handoff fn does not fail a direct launch')
  eq(events.relaunches, [], 'handoff fn never called')
  eq(events.dialogs.length, 0, 'no dialog on a direct launch')
}
// (i3) a failed probe does not log owned ids as if the account had none
{
  const { deps, events } = makeDeps({ probes: [{ available: false, initError: 'no steam' }] })
  await mod.runSteamLaunchGate({ ...deps, env: { SteamAppId: '1416190' } })
  const line = events.logs.find((l) => l.includes('outcome=failed')) || ''
  check(!line.includes('owned=['), 'failed probe omits owned=[]')
}
// (j) direct launch, signed in but no licence → still continue (licence only matters under Steam)
{
  const { deps, events } = makeDeps({ probes: [{ available: true, steamId64: '3', ownedAppIds: [] }] })
  const r = await mod.runSteamLaunchGate({ ...deps })
  eq(r, 'continue', 'direct launch + unowned continues')
  eq(events.probes, 0, 'unowned direct launch never probes')
}
// (k) probe throws on a Steam launch → treated as unavailable, never crashes the gate
{
  const { deps, events } = makeDeps()
  deps.probe = async () => { throw new Error('kaboom') }
  const r = await mod.runSteamLaunchGate({ ...deps, env: { SteamAppId: '1416190' }, timeoutMs: 2 })
  eq(r, 'failed', 'throwing probe fails closed')
  check(events.logs.some((l) => l.includes('kaboom')), 'thrown message is logged')
}
// (k2) probe throws on a direct launch → still continue, throw never reached
{
  const { deps, events } = makeDeps()
  deps.probe = async () => { throw new Error('kaboom') }
  const r = await mod.runSteamLaunchGate({ ...deps, timeoutMs: 2 })
  eq(r, 'continue', 'throwing probe cannot block a direct launch')
  eq(events.probes, 0, 'direct launch does not call the throwing probe')
}

// ── 6. index.ts wiring guard ──────────────────────────────────────────────
{
  const indexSrc = readFileSync(joinPath(process.cwd(), 'apps/desktop/src/main/index.ts'), 'utf-8')
  check(indexSrc.includes('runSteamLaunchGateForAppStartup'), 'index.ts runs the launch gate')
  const gateIdx = indexSrc.indexOf('runSteamLaunchGateForAppStartup')
  const lockIdx = indexSrc.indexOf('requestSingleInstanceLock')
  check(gateIdx > 0 && lockIdx > gateIdx, 'gate runs before the single-instance lock')
  // A neutered gate (result ignored / quit removed) must fail this guard: the
  // packaged app would boot without Steam otherwise.
  check(
    /if \(gate !== 'continue'\) \{\s*app\.quit\(\)/.test(indexSrc),
    'non-continue gate result quits the process',
  )
  check(
    indexSrc.indexOf('bootstrap()') > lockIdx,
    'bootstrap runs only after a continue + lock',
  )
}

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
