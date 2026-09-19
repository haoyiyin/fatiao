#!/usr/bin/env node
/**
 * steamRelaunchBypass selfcheck — run from worktree root:
 *   node apps/desktop/src/main/workshop/steamRelaunchBypass.selfcheck.mjs
 *
 * Exercises the pure `shouldSkipSteamRelaunch(env, isPackaged)` decision that
 * guards the test-only FATIAO_SKIP_STEAM_RELAUNCH=1 escape hatch. The function
 * is pure on purpose so it can be tested here with NO electron and NO Steam:
 * this file never requires('electron')/('steamworks.js') and never calls
 * maybeRelaunchViaSteam (which would lazy-require both).
 *
 * The selfcheck imports the REAL steamClient.ts via Node typeless ESM with the
 * same resolve hook as workshop.selfcheck.mjs (steamClient also imports
 * @fatiao/shared for the helper error codes).
 */
import { registerHooks } from 'node:module'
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

const { shouldSkipSteamRelaunch } = await import('./steamClient.ts')

let failed = 0

function check(cond, label) {
  if (cond) {
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label)
  }
}

const SKIP = { FATIAO_SKIP_STEAM_RELAUNCH: '1' }

// (a) exact '1' + packaged => skip
check(shouldSkipSteamRelaunch(SKIP, true) === true, "=1 + packaged => skip")
check(
  shouldSkipSteamRelaunch({ FATIAO_SKIP_STEAM_RELAUNCH: '1', OTHER: 'x' }, true) === true,
  '=1 among other vars + packaged => skip',
)

// (b) exact '1' + NOT packaged => do NOT skip (dev run unchanged)
check(shouldSkipSteamRelaunch(SKIP, false) === false, "=1 + not packaged => do NOT skip")

// (c) every other value + packaged => do NOT skip
for (const value of ['0', 'true', 'yes', '', '1 ', ' 1', '01', 'TRUE', 'True', 'skip']) {
  check(
    shouldSkipSteamRelaunch({ FATIAO_SKIP_STEAM_RELAUNCH: value }, true) === false,
    `=${JSON.stringify(value)} + packaged => do NOT skip`,
  )
}
check(shouldSkipSteamRelaunch({}, true) === false, 'unset + packaged => do NOT skip')
check(
  shouldSkipSteamRelaunch({ FATIAO_SKIP_STEAM_RELAUNCH: undefined }, true) === false,
  'explicitly undefined + packaged => do NOT skip',
)

// (d) never throws on undefined / null-ish env
let threw = false
try {
  check(shouldSkipSteamRelaunch(undefined, true) === false, 'undefined env + packaged => do NOT skip')
  check(shouldSkipSteamRelaunch(undefined, false) === false, 'undefined env + not packaged => do NOT skip')
} catch (err) {
  threw = true
  console.error('FAIL: shouldSkipSteamRelaunch threw on undefined env:', err)
}
check(threw === false, 'never throws on undefined env')

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} (${failed} failed)`)
if (failed > 0) process.exit(1)
