#!/usr/bin/env node
/**
 * windowState.selfcheck — run from the repo root:
 *   node apps/desktop/src/main/windowState.selfcheck.mjs
 *
 * QA-174 follow-up §6 — "first run opens bigger, the user's size wins afterwards".
 *
 * MEASURED PROBLEM this locks down: index.ts hardcoded `width: 900, height: 670`
 * in the BrowserWindow options and nothing persisted a user-dragged size, so
 * every launch reopened the same small window and a maximized window had no
 * memory at all.
 *
 * Two halves, both required:
 *   (1) the pure decision (`computeInitialBounds`) and the JSON store are proven
 *       directly on ./windowState.ts — it is electron-free by design;
 *   (2) index.ts must actually WIRE them: compute the bounds inside
 *       whenReady (screen.* is only usable there), pass the data root into BOTH
 *       createWindow call sites, and save getNormalBounds() on resize/move/close.
 *       A perfect pure module nobody calls is not a fix.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  WINDOW_STATE_FILE,
  WINDOW_STATE_VERSION,
  WORK_AREA_MARGIN,
  computeInitialBounds,
  readWindowState,
  windowStatePath,
  writeWindowState,
} = await import('./windowState.ts')

const here = dirname(fileURLToPath(import.meta.url))
const moduleSource = readFileSync(join(here, 'windowState.ts'), 'utf8')
const indexPath = join(here, 'index.ts')
const indexSource = readFileSync(indexPath, 'utf8')

let failed = 0
function check(label, cond, detail) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failed++
    console.error(`FAIL  ${label}${detail === undefined ? '' : ` | ${detail}`}`)
  }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const boundsOf = (r) => r && r.bounds

// ── constants (spec pins them) ───────────────────────────────────────────────
check('WINDOW_STATE_FILE is window-state.json at the data root', WINDOW_STATE_FILE === 'window-state.json')
check('file path is <dataRoot>/window-state.json', windowStatePath('/data/root') === join('/data/root', 'window-state.json'))
check('DEFAULT_WINDOW_WIDTH is 1200', DEFAULT_WINDOW_WIDTH === 1200, DEFAULT_WINDOW_WIDTH)
check('DEFAULT_WINDOW_HEIGHT is 800', DEFAULT_WINDOW_HEIGHT === 800, DEFAULT_WINDOW_HEIGHT)
check('WORK_AREA_MARGIN is 24', WORK_AREA_MARGIN === 24, WORK_AREA_MARGIN)
check('MIN_WINDOW_WIDTH is 800', MIN_WINDOW_WIDTH === 800, MIN_WINDOW_WIDTH)
check('MIN_WINDOW_HEIGHT is 560', MIN_WINDOW_HEIGHT === 560, MIN_WINDOW_HEIGHT)
check('WINDOW_STATE_VERSION is 1', WINDOW_STATE_VERSION === 1, WINDOW_STATE_VERSION)
check('computeInitialBounds is exported as a function', typeof computeInitialBounds === 'function')
check('readWindowState/writeWindowState are exported', typeof readWindowState === 'function' && typeof writeWindowState === 'function')
check('the pure module does NOT import electron', !/from\s+['"]electron['"]/.test(moduleSource) && !/require\(['"]electron['"]\)/.test(moduleSource))

// ── first run: 1200×800, centred on the primary work area ───────────────────
const PRIMARY = { x: 0, y: 0, width: 1920, height: 1040 }
const MIN = { width: 800, height: 560 }
const firstRun = computeInitialBounds({ saved: null, workArea: PRIMARY, min: MIN })
check(
  'first run ⇒ 1200×800 (not the old 900×670)',
  eq(boundsOf(firstRun), { x: 360, y: 120, width: 1200, height: 800 }),
  JSON.stringify(firstRun),
)
check('first run is NOT maximized', firstRun.maximized === false)
// centred: the free space on each side is equal
check(
  'first run is centred horizontally (equal gaps)',
  boundsOf(firstRun).x - PRIMARY.x === PRIMARY.x + PRIMARY.width - (boundsOf(firstRun).x + boundsOf(firstRun).width),
  JSON.stringify(boundsOf(firstRun)),
)
check(
  'first run is centred vertically (equal gaps)',
  boundsOf(firstRun).y - PRIMARY.y === PRIMARY.y + PRIMARY.height - (boundsOf(firstRun).y + boundsOf(firstRun).height),
  JSON.stringify(boundsOf(firstRun)),
)

// ── a smaller display: clamped to fit, never below 800×560 ──────────────────
const SMALL = { x: 0, y: 0, width: 1024, height: 768 }
const smallRun = computeInitialBounds({ saved: null, workArea: SMALL, min: MIN })
check(
  '1024×768 work area ⇒ clamped into workArea - 2*24 (976×720)',
  eq(boundsOf(smallRun), { x: 24, y: 24, width: 976, height: 720 }),
  JSON.stringify(smallRun),
)
check(
  '1024×768 clamp still respects the 800×560 minimum',
  boundsOf(smallRun).width >= 800 && boundsOf(smallRun).height >= 560,
  JSON.stringify(boundsOf(smallRun)),
)
check(
  'clamped window is fully inside the small work area',
  boundsOf(smallRun).x + boundsOf(smallRun).width <= SMALL.width &&
    boundsOf(smallRun).y + boundsOf(smallRun).height <= SMALL.height,
  JSON.stringify(boundsOf(smallRun)),
)

// ── a display barely bigger than the minimum: margin yields, minimum holds ──
const TIGHT = { x: 0, y: 0, width: 820, height: 600 }
const tightRun = boundsOf(computeInitialBounds({ saved: null, workArea: TIGHT, min: MIN }))
check(
  'a work area smaller than 800×560+margins still opens at (at least) the minimum',
  tightRun.width >= 800 && tightRun.height >= 560,
  JSON.stringify(tightRun),
)

// ── a work area with a non-zero origin (secondary display / RTL desktop) ────
const OFFSET = { x: -1920, y: 0, width: 1920, height: 1040 }
const offsetRun = boundsOf(computeInitialBounds({ saved: null, workArea: OFFSET, min: MIN }))
check(
  'first run centres on a work area with a negative origin',
  eq(offsetRun, { x: -1560, y: 120, width: 1200, height: 800 }),
  JSON.stringify(offsetRun),
)

// ── saved bounds inside the work area ⇒ returned verbatim ───────────────────
const savedInside = { version: 1, bounds: { x: 100, y: 60, width: 1000, height: 700 }, maximized: false }
const insideRun = computeInitialBounds({ saved: savedInside, workArea: PRIMARY, min: MIN })
check(
  'saved bounds inside the work area ⇒ returned unchanged (size AND position)',
  eq(boundsOf(insideRun), { x: 100, y: 60, width: 1000, height: 700 }),
  JSON.stringify(insideRun),
)
check('saved not-maximized ⇒ maximized false', insideRun.maximized === false)

// saved bounds on a work area with an origin are also verbatim
const offsetSaved = { version: 1, bounds: { x: -1800, y: 40, width: 900, height: 640 }, maximized: false }
check(
  'saved bounds on an offset display are verbatim',
  eq(
    boundsOf(computeInitialBounds({ saved: offsetSaved, workArea: OFFSET, min: MIN })),
    { x: -1800, y: 40, width: 900, height: 640 },
  ),
  JSON.stringify(computeInitialBounds({ saved: offsetSaved, workArea: OFFSET, min: MIN })),
)

// ── vanished display (x = −5000) ⇒ re-centred, never off-screen ─────────────
const vanished = { version: 1, bounds: { x: -5000, y: -5000, width: 1000, height: 700 }, maximized: false }
const vanishedRun = boundsOf(computeInitialBounds({ saved: vanished, workArea: PRIMARY, min: MIN }))
check(
  'saved bounds at x = -5000 (vanished display) ⇒ re-centred on the primary work area',
  eq(vanishedRun, { x: 460, y: 170, width: 1000, height: 700 }),
  JSON.stringify(vanishedRun),
)
check(
  're-centred window is fully inside the primary work area (never off-screen)',
  vanishedRun.x >= PRIMARY.x &&
    vanishedRun.y >= PRIMARY.y &&
    vanishedRun.x + vanishedRun.width <= PRIMARY.x + PRIMARY.width &&
    vanishedRun.y + vanishedRun.height <= PRIMARY.y + PRIMARY.height,
  JSON.stringify(vanishedRun),
)
// only PARTLY off-screen ⇒ also re-centred (the whole window must be visible)
const partly = { version: 1, bounds: { x: 1500, y: 900, width: 900, height: 700 }, maximized: false }
const partlyRun = boundsOf(computeInitialBounds({ saved: partly, workArea: PRIMARY, min: MIN }))
check(
  'partly off-screen saved bounds are re-centred (not merely clamped)',
  eq(partlyRun, { x: 510, y: 170, width: 900, height: 700 }),
  JSON.stringify(partlyRun),
)

// ── maximized is remembered SEPARATELY, normal bounds kept ──────────────────
const savedMax = { version: 1, bounds: { x: 200, y: 100, width: 1000, height: 700 }, maximized: true }
const maxRun = computeInitialBounds({ saved: savedMax, workArea: PRIMARY, min: MIN })
check('saved maximized ⇒ maximized: true', maxRun.maximized === true)
check(
  'saved maximized ⇒ the NORMAL bounds are kept (not the maximized 1920×1040)',
  eq(boundsOf(maxRun), { x: 200, y: 100, width: 1000, height: 700 }),
  JSON.stringify(maxRun),
)
const maxOnSmall = boundsOf(
  computeInitialBounds({ saved: savedMax, workArea: SMALL, min: MIN }),
)
check(
  'maximized + a now-smaller display ⇒ normal bounds still clamped into the work area',
  maxOnSmall.width <= 976 && maxOnSmall.height <= 720 && maxOnSmall.width >= 800 && maxOnSmall.height >= 560,
  JSON.stringify(maxOnSmall),
)

// ── the 800×560 minimum always applies to saved sizes ──────────────────────
const tiny = { version: 1, bounds: { x: 10, y: 10, width: 300, height: 200 }, maximized: false }
const tinyRun = boundsOf(computeInitialBounds({ saved: tiny, workArea: PRIMARY, min: MIN }))
check(
  'a saved 300×200 is raised to the 800×560 minimum',
  eq(tinyRun, { x: 10, y: 10, width: 800, height: 560 }),
  JSON.stringify(tinyRun),
)
const huge = { version: 1, bounds: { x: 0, y: 0, width: 3000, height: 2000 }, maximized: false }
const hugeRun = boundsOf(computeInitialBounds({ saved: huge, workArea: PRIMARY, min: MIN }))
check(
  'a saved 3000×2000 (dragged on a bigger display) is clamped to workArea - 2*24',
  hugeRun.width === 1872 && hugeRun.height === 992,
  JSON.stringify(hugeRun),
)
check(
  'the clamped huge window is re-centred and fully visible',
  hugeRun.x >= 0 && hugeRun.y >= 0 && hugeRun.x + hugeRun.width <= 1920 && hugeRun.y + hugeRun.height <= 1040,
  JSON.stringify(hugeRun),
)
// a caller-supplied minimum is honoured
const customMin = boundsOf(
  computeInitialBounds({ saved: tiny, workArea: PRIMARY, min: { width: 900, height: 620 } }),
)
check(
  'an explicit min is honoured over the default',
  customMin.width === 900 && customMin.height === 620,
  JSON.stringify(customMin),
)

// ── TOTAL: garbage in ⇒ first-run default, never a throw ───────────────────
function safeCall(args, label) {
  try {
    const r = computeInitialBounds(args)
    const ok =
      r &&
      typeof r === 'object' &&
      r.maximized === false &&
      r.bounds &&
      Number.isFinite(r.bounds.x) &&
      Number.isFinite(r.bounds.y) &&
      Number.isFinite(r.bounds.width) &&
      Number.isFinite(r.bounds.height) &&
      r.bounds.width >= 800 &&
      r.bounds.height >= 560
    check(`garbage input (${label}) ⇒ finite first-run default, no throw`, ok, JSON.stringify(r))
    return r
  } catch (err) {
    check(`garbage input (${label}) ⇒ finite first-run default, no throw`, false, String(err))
    return null
  }
}
safeCall(undefined, 'no argument at all')
safeCall({}, 'empty object')
safeCall(null, 'null')
safeCall({ saved: 'nope', workArea: PRIMARY, min: MIN }, 'saved = string')
safeCall({ saved: 42, workArea: PRIMARY, min: MIN }, 'saved = number')
safeCall({ saved: { bounds: 'x' }, workArea: PRIMARY, min: MIN }, 'saved.bounds = string')
safeCall({ saved: { bounds: { x: 1, y: 2, width: NaN, height: 10 } }, workArea: PRIMARY, min: MIN }, 'NaN width')
safeCall({ saved: { bounds: { x: 1, y: 2, width: -5, height: -5 } }, workArea: PRIMARY, min: MIN }, 'negative size')
safeCall({ saved: null, workArea: 'display', min: MIN }, 'workArea = string')
safeCall({ saved: null, workArea: { x: 0, y: 0, width: 0, height: 0 }, min: MIN }, 'workArea = 0×0')
safeCall({ saved: null, workArea: null, min: 'min' }, 'workArea + min garbage')
check(
  'the all-garbage call still yields the 1200×800 default',
  eq(boundsOf(computeInitialBounds({ saved: 'x', workArea: 'y', min: null })), { x: 24, y: 24, width: 1200, height: 800 }),
  JSON.stringify(computeInitialBounds({ saved: 'x', workArea: 'y', min: null })),
)
// purity: the caller's object is not mutated
const callerState = { version: 1, bounds: { x: 100, y: 60, width: 1000, height: 700 }, maximized: false }
const snapshot = JSON.stringify(callerState)
computeInitialBounds({ saved: callerState, workArea: PRIMARY, min: MIN })
check('computeInitialBounds does not mutate the saved state', JSON.stringify(callerState) === snapshot)

check(
  'readWindowState swallows unreadable/corrupt JSON (catch ⇒ null, never throws)',
  /} catch \{\s*return null\s*\}/.test(moduleSource),
)
check(
  'writeWindowState is atomic-ish: unique same-dir temp file + rename',
  /const tmp = `\$\{file\}\.tmp-\$\{process\.pid\}`/.test(moduleSource) &&
    /renameSync\(tmp, file\)/.test(moduleSource),
)
check(
  'normaliseState rejects an unknown version (a future schema bump must not be mis-read)',
  /state\['version'\] !== WINDOW_STATE_VERSION\) return null/.test(moduleSource),
)

// ── the JSON store: round-trip, corrupt files, atomic-ish write ────────────
const dir = mkdtempSync(join(tmpdir(), 'fatiao-window-state-'))
try {
  const file = join(dir, WINDOW_STATE_FILE)
  check('readWindowState on a missing file ⇒ null (first run)', readWindowState(dir) === null)
  check('windowStatePath points at the temp data root', windowStatePath(dir) === file)

  const state = { version: 1, bounds: { x: 120, y: 80, width: 1000, height: 700 }, maximized: true }
  check('writeWindowState returns true on a writable root', writeWindowState(dir, state) === true)
  check(
    'the persisted file round-trips through readWindowState',
    eq(readWindowState(dir), state),
    JSON.stringify(readWindowState(dir)),
  )
  check(
    'the persisted JSON is the version-1 shape { version, bounds, maximized }',
    eq(JSON.parse(readFileSync(file, 'utf8')), state),
    readFileSync(file, 'utf8'),
  )
  const leftovers = readdirSync(dir).filter((n) => n.includes('.tmp-'))
  check('temp+rename write leaves no .tmp- file behind', leftovers.length === 0, JSON.stringify(leftovers))
  check(
    'writeWindowState(900/670 legacy size) is accepted as-is (no clamping in the store)',
    writeWindowState(dir, { version: 1, bounds: { x: 0, y: 0, width: 900, height: 670 }, maximized: false }) === true &&
      readWindowState(dir).bounds.width === 900,
  )

  // corrupt / partial / wrong-version JSON ⇒ null ⇒ first-run default
  for (const [label, body] of [
    ['truncated JSON', '{"version":1,"bounds":{"x":0,'],
    ['not JSON at all', 'not json'],
    ['an array', '[1,2,3]'],
    ['null literal', 'null'],
    ['missing bounds', '{"version":1,"maximized":false}'],
    ['partial bounds', '{"version":1,"bounds":{"x":1,"y":2},"maximized":false}'],
    ['string bounds', '{"version":1,"bounds":"oops","maximized":false}'],
    ['wrong version', '{"version":99,"bounds":{"x":1,"y":2,"width":900,"height":700},"maximized":true}'],
    ['empty file', ''],
  ]) {
    writeFileSync(file, body, 'utf8')
    // Reading a half-written file must NEVER escape as an exception (a throw here
    // is a launch-time crash on the user's machine, not a test failure).
    let read
    let readThrew = null
    try {
      read = readWindowState(dir)
    } catch (error) {
      readThrew = String(error && error.message ? error.message : error)
    }
    const run = computeInitialBounds({ saved: read, workArea: PRIMARY, min: MIN })
    check(
      `${label} ⇒ readWindowState null (no throw) ⇒ first-run 1200×800 default`,
      readThrew === null &&
        read === null &&
        eq(boundsOf(run), { x: 360, y: 120, width: 1200, height: 800 }) &&
        run.maximized === false,
      JSON.stringify({ read, readThrew, run }),
    )
  }

  // never throws on garbage input
  let threw = false
  try {
    readWindowState(undefined)
    readWindowState(null)
    readWindowState('')
    readWindowState(12345)
    writeWindowState(undefined, state)
    writeWindowState(null, state)
    writeWindowState(dir, null)
    writeWindowState(dir, 'nope')
    writeWindowState(dir, { version: 'x' })
  } catch {
    threw = true
  }
  check('read/writeWindowState never throw on garbage arguments', threw === false)

  // a nested data root is created on demand
  const nested = join(dir, 'profiles', 'alice')
  check('writeWindowState creates a missing data root', writeWindowState(nested, state) === true)
  check('and the nested file is readable', eq(readWindowState(nested), state))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

// ── index.ts wiring: a perfect pure module nobody calls is not a fix ───────
check(
  'index.ts imports computeInitialBounds/readWindowState/writeWindowState from ./windowState',
  /from\s+'\.\/windowState'/.test(indexSource) &&
    /computeInitialBounds/.test(indexSource) &&
    /writeWindowState/.test(indexSource) &&
    /readWindowState/.test(indexSource),
)
check(
  'index.ts calls computeInitialBounds(...)',
  /computeInitialBounds\s*\(/.test(indexSource),
)
check(
  'index.ts feeds it the primary display work area',
  /screen\.getPrimaryDisplay\(\)\.workArea/.test(indexSource),
)
const createWindowCalls = indexSource.match(/createWindow\(/g) || []
check(
  'createWindow is defined once and called from BOTH whenReady and activate',
  createWindowCalls.length >= 3,
  `matches=${createWindowCalls.length}`,
)
check(
  'createWindow takes (bounds, maximized, dataRoot) — no module-level dataRoot',
  /function createWindow\(\{\s*bounds,\s*maximized,\s*dataRoot\s*\}:/.test(indexSource),
  (indexSource.match(/function createWindow[^\n]*/) || [''])[0],
)
const callSites = indexSource.match(/createWindow\(\{\s*\.\.\.(?:initialWindow|reactivated),\s*dataRoot\s*\}\)/g) || []
check(
  'both createWindow call sites pass the bounds AND the resolved dataRoot',
  callSites.length === 2,
  JSON.stringify(callSites),
)
check(
  'the BrowserWindow geometry comes from the computed bounds (no hardcoded 900×670)',
  /x:\s*bounds\.x[\s\S]{0,200}width:\s*bounds\.width/.test(indexSource) && !/width:\s*900,/.test(indexSource),
)
check(
  'minWidth: 800 / minHeight: 560 are still set',
  /minWidth:\s*800/.test(indexSource) && /minHeight:\s*560/.test(indexSource),
)
check(
  'index.ts saves getNormalBounds() (never getBounds(), which is maximized)',
  /getNormalBounds\(\)/.test(indexSource) && !/writeWindowState\([\s\S]{0,160}getBounds\(\)/.test(indexSource),
)
check('index.ts saves isMaximized() alongside the normal bounds', /isMaximized\(\)/.test(indexSource))
check(
  'index.ts has a resize/move listener (debounced ~400 ms) that persists',
  /on\('resize',\s*scheduleWindowStateSave\)/.test(indexSource) &&
    /on\('move',\s*scheduleWindowStateSave\)/.test(indexSource) &&
    /WINDOW_STATE_DEBOUNCE_MS\s*=\s*400/.test(indexSource),
)
check(
  'index.ts persists on close as well',
  /on\('close'[\s\S]{0,400}persistWindowState\(mainWindow, dataRoot\)/.test(indexSource),
)
check(
  'index.ts does not save while minimized or full screen',
  /isMinimized\(\)\s*\|\|\s*win\.isFullScreen\(\)/.test(indexSource),
)
check(
  'index.ts restores maximize() after ready-to-show',
  /on\('ready-to-show'[\s\S]{0,400}maximize\(\)/.test(indexSource),
)
// My edit rewrites createWindow()/whenReady(), so keep the neighbouring contract
// whole: dataroot.selfcheck.mjs parses the marker block below and asserts that
// resolveDataRoot is the only resolver. Cheap insurance, checked from here
// because a lane may only run its own gates.
check(
  'the dataroot-helper BEGIN/END markers survive the createWindow rewrite',
  indexSource.includes('// BEGIN dataroot-helper') && indexSource.includes('// END dataroot-helper'),
)
check(
  'resolveDataRoot is still defined exactly once',
  (indexSource.match(/export function resolveDataRoot\(/g) || []).length === 1,
)
check(
  'whenReady still resolves the data root once, via resolveDataRoot(...)',
  (indexSource.match(/resolveDataRoot\(/g) || []).length >= 3 &&
    /const dataRoot = resolveDataRoot\(/.test(indexSource),
)
check(
  'the window module did not add a second module-level dataRoot',
  !/^(?:let|const|var)\s+dataRoot\b/m.test(indexSource),
)

console.log(
  failed === 0 ? '\nwindowState.selfcheck: OK' : `\nwindowState.selfcheck: ${failed} failure(s)`,
)
process.exit(failed === 0 ? 0 : 1)
