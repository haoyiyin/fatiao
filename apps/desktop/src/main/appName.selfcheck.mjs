#!/usr/bin/env node
/**
 * appName.selfcheck — QA10 W1-B (macOS source-run identity). Run from apps/desktop:
 *   node src/main/appName.selfcheck.mjs
 *
 * WHAT IT LOCKS DOWN (source-text assertions only — NO electron import, so it
 * runs anywhere):
 *   1. index.ts calls `app.setName('Fatiao')` and does so BEFORE the
 *      `app.setPath('userData', ...)` pinning block. This ordering is load-bearing:
 *      Electron derives the DEFAULT userData path as `appData` + app.name, and
 *      apps/desktop/package.json carries `name: fatiao-desktop` with no
 *      `productName` (electron-builder's `productName: Fatiao` exists only in a
 *      packaged build). Naming first is what keeps ONE data directory
 *      (<appData>/Fatiao) instead of a second <appData>/fatiao-desktop.
 *   2. the frozen pin string `join(appData, 'Fatiao')` is still present verbatim.
 *
 * Mutation contract: move `app.setName('Fatiao')` below the `setPath('userData'`
 * call (or delete it) and assertion A1 goes RED.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const indexPath = join(here, 'index.ts')
const source = readFileSync(indexPath, 'utf8')

let failed = 0
function check(label, cond, detail) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failed++
    console.error(`FAIL  ${label}`)
    if (detail) console.error(`      ${detail}`)
  }
}

const SET_NAME_CALL = "app.setName('Fatiao')"
const USER_DATA_PIN_CALL = "app.setPath('userData'"
const FROZEN_PIN = "join(appData, 'Fatiao')"
const WHEN_READY = 'app.whenReady()'

// ── A1 — the ordering itself ─────────────────────────────────────────────────
// Deterministic string-index check: the setName call site must strictly precede
// the first setPath('userData' call site it is meant to feed.
const setNameIdx = source.indexOf(SET_NAME_CALL)
const userDataIdx = source.indexOf(USER_DATA_PIN_CALL)
check(
  'A1 W1B-setName-precedes-setPath-userData: app.setName(\'Fatiao\') appears at a strictly lower string index than the setPath(\'userData\' pin it precedes',
  setNameIdx !== -1 && userDataIdx !== -1 && setNameIdx < userDataIdx,
  `setName index=${setNameIdx} setPath('userData' index=${userDataIdx} — setName must be found and come first (Electron derives the default userData from app.name, so naming after the pin leaves a second <appData>/fatiao-desktop directory)`,
)

// ── A2 — the frozen userData pin string must not drift/reformat/quote-churn ──
check(
  'A2 W1B-frozen-userData-pin-string-present: join(appData, \'Fatiao\') still present verbatim',
  source.includes(FROZEN_PIN),
  `expected the exact substring: ${FROZEN_PIN}`,
)

// ── A3 — the name actually set is the product name, so both paths agree ──────
// Extract the literal argument of the setName call and compare it with the
// directory name the pin writes. 'Fatiao' === 'Fatiao' ⇒ one directory.
const setNameArg = setNameIdx === -1 ? null : /app\.setName\(\s*'([^']*)'\s*\)/.exec(source.slice(setNameIdx))
check(
  'A3 W1B-setName-argument-is-exactly-Fatiao',
  setNameArg !== null && setNameArg[1] === 'Fatiao',
  `parsed argument: ${setNameArg ? JSON.stringify(setNameArg[1]) : 'none'}`,
)
check(
  'A4 W1B-setName-name-matches-the-pinned-data-dir (app.name default userData == pin)',
  setNameArg !== null && FROZEN_PIN.includes(`'${setNameArg[1]}'`),
)

// ── A5 — exactly one setName call, no competing later rename ─────────────────
const setNameCount = source.split(SET_NAME_CALL).length - 1
check('A5 W1B-setName-called-exactly-once', setNameCount === 1, `found ${setNameCount}`)

// ── A6 — early bootstrap, not inside a late async handler ───────────────────
// Two textual proxies for "runs before any app.name / userData read":
//   (a) the call starts at column 0 (no indentation ⇒ module top level, not
//       nested inside a function/if block);
//   (b) it precedes app.whenReady() (no userData/name read happens before it:
//       app.getPath('appData'), the only earlier app.getPath call, does not
//       include the app name).
const NL = String.fromCharCode(10)
const setNameLineStart = source.lastIndexOf(NL, setNameIdx === -1 ? 0 : setNameIdx) + 1
const setNameLineEnd = source.indexOf(NL, setNameIdx)
const setNameLine =
  setNameIdx === -1
    ? ''
    : source.slice(setNameLineStart, setNameLineEnd === -1 ? undefined : setNameLineEnd)
const whenReadyIdx = source.indexOf(WHEN_READY)
check(
  'A6 W1B-setName-at-module-top-level (call line is unindented, no leading whitespace)',
  setNameIdx !== -1 &&
    /^[A-Za-z]/.test(setNameLine) &&
    /^[A-Za-z]/.test(source.slice(setNameLineStart, setNameLineStart + 1)),
  `call line: ${JSON.stringify(setNameLine)}`,
)
check(
  'A7 W1B-setName-before-app-whenReady',
  setNameIdx !== -1 && whenReadyIdx !== -1 && setNameIdx < whenReadyIdx,
  `setName index=${setNameIdx} whenReady index=${whenReadyIdx}`,
)

// ── A8 — setName also precedes the isolated FATIAO_DATA_ROOT userData override ─
const isolatedIdx = source.indexOf("app.setPath('userData', isolated)")
check(
  'A8 W1B-setName-before-isolated-FATIAO_DATA_ROOT-pin',
  setNameIdx !== -1 && isolatedIdx !== -1 && setNameIdx < isolatedIdx,
)

// ── A9 — the single-instance lock still keys off userData AFTER both pins ─────
const lockIdx = source.indexOf('app.requestSingleInstanceLock()')
check(
  'A9 W1B-single-instance-lock-after-userData-pins',
  lockIdx !== -1 && userDataIdx !== -1 && userDataIdx < lockIdx,
  `setPath('userData' index=${userDataIdx} requestSingleInstanceLock index=${lockIdx}`,
)

if (failed > 0) {
  console.error(`\nappName.selfcheck: ${failed} assertion(s) FAILED`)
  process.exit(1)
}
console.log('\nappName.selfcheck: all assertions passed (W1-B macOS source-run identity)')
