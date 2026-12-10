#!/usr/bin/env node
/**
 * dataroot.selfcheck — run from the repo root:
 *   node apps/desktop/src/main/dataroot.selfcheck.mjs
 *
 * Stage 4 / plan task 1.2 — dataRoot canonicalization on macOS.
 *
 * MEASURED PROBLEM this locks down: index.ts used to compute the crash-log data
 * root a SECOND time as `homedir()/.fatiao` on non-win32, while `whenReady()`
 * resolved `app.getPath('appData')/Fatiao` (= ~/Library/Application Support/Fatiao
 * on macOS). Early crashes therefore landed somewhere the app never writes.
 *
 * The fix extracted ONE pure helper, `resolveDataRoot(env, platform, homedirValue,
 * appDataPath?)`, used by both call sites. This selfcheck imports the REAL helper
 * out of index.ts (no copy to drift) WITHOUT importing electron: it slices the
 * source between the `// BEGIN dataroot-helper` / `// END dataroot-helper` markers,
 * strips the TS type annotations with node:module's stripTypeScriptTypes, and
 * evaluates it as a data:-URL ESM module. index.ts itself value-imports electron
 * and boots the app, so importing it directly is impossible here — the markers are
 * the contract, and the "markers still present + helper is the only resolver"
 * checks below fail loudly if that contract is broken.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathToFileURL } from 'node:url'
import { stripTypeScriptTypes } from 'node:module'

const here = dirname(fileURLToPath(import.meta.url))
const indexPath = join(here, 'index.ts')
const source = readFileSync(indexPath, 'utf8')

let failed = 0
function check(label, cond) {
  if (cond) {
    console.log(`PASS  ${label}`)
  } else {
    failed++
    console.error(`FAIL  ${label}`)
  }
}

// ── extract the marker-delimited helper and load it as a standalone module ────
const BEGIN = '// BEGIN dataroot-helper'
const END = '// END dataroot-helper'
const beginAt = source.indexOf(BEGIN)
const endAt = source.indexOf(END)

check('index.ts has the BEGIN dataroot-helper marker', beginAt !== -1)
check('index.ts has the END dataroot-helper marker', endAt !== -1)

if (beginAt === -1 || endAt === -1 || endAt <= beginAt) {
  console.error('\ndataroot-helper markers missing/changed; cannot load the helper.')
  process.exit(1)
}

const block = source.slice(beginAt + BEGIN.length, endAt)
// The block is TS with the module's `join` import hoisted above it; supply both.
const tsSource = `import { join } from 'node:path'\n${block}\n`
const jsSource = stripTypeScriptTypes(tsSource, { mode: 'strip' })
const dataUrl =
  'data:text/javascript;base64,' + Buffer.from(jsSource, 'utf8').toString('base64')

const { resolveDataRoot } = await import(dataUrl)
check('resolveDataRoot is exported by the extracted helper', typeof resolveDataRoot === 'function')

const HOME = '/Users/example'
const WIN_APPDATA = 'C:\\Users\\example\\AppData\\Roaming'
const EXPLICIT = '/tmp/fatiao-isolated'

// ── (a) darwin: canonical ~/Library/Application Support/Fatiao ───────────────
if (typeof resolveDataRoot === 'function') {
  const darwinDefault = resolveDataRoot({}, 'darwin', HOME)
  check(
    'darwin default ends with Library/Application Support/Fatiao',
    darwinDefault.endsWith(join('Library', 'Application Support', 'Fatiao')),
  )
  check(
    'darwin default is the canonical absolute path',
    darwinDefault === join(HOME, 'Library', 'Application Support', 'Fatiao'),
  )
  check(
    'darwin default does NOT use the legacy ~/.fatiao',
    darwinDefault !== join(HOME, '.fatiao'),
  )

  // Electron hands us app.getPath('appData') when it is usable — same answer.
  const darwinWithAppData = resolveDataRoot(
    {},
    'darwin',
    HOME,
    join(HOME, 'Library', 'Application Support'),
  )
  check(
    'darwin with appDataPath matches the marker-3 default',
    darwinWithAppData === darwinDefault,
  )
  check(
    'darwin honours an explicit non-standard appDataPath',
    resolveDataRoot({}, 'darwin', HOME, '/Volumes/Data/appdata') ===
      join('/Volumes/Data/appdata', 'Fatiao'),
  )

  // ── (b) win32: %APPDATA%/Fatiao (unchanged behaviour) ──────────────────────
  const winDefault = resolveDataRoot({ APPDATA: WIN_APPDATA }, 'win32', HOME)
  check(
    'win32 uses APPDATA',
    winDefault.startsWith(WIN_APPDATA) && winDefault === join(WIN_APPDATA, 'Fatiao'),
  )
  check(
    'win32 without APPDATA falls back to <home>/AppData/Roaming/Fatiao',
    resolveDataRoot({}, 'win32', HOME) ===
      join(HOME, 'AppData', 'Roaming', 'Fatiao'),
  )
  check(
    'win32 with appDataPath uses the supplied appData dir',
    resolveDataRoot({ APPDATA: WIN_APPDATA }, 'win32', HOME, 'D:\\AppData') ===
      join('D:\\AppData', 'Fatiao'),
  )

  // ── (c) explicit FATIAO_DATA_ROOT always wins ──────────────────────────────
  const explicitEnv = { FATIAO_DATA_ROOT: EXPLICIT }
  check(
    'explicit FATIAO_DATA_ROOT wins on darwin',
    resolveDataRoot(explicitEnv, 'darwin', HOME) === EXPLICIT,
  )
  check(
    'explicit FATIAO_DATA_ROOT wins on win32',
    resolveDataRoot({ ...explicitEnv, APPDATA: WIN_APPDATA }, 'win32', HOME) === EXPLICIT,
  )
  check(
    'explicit FATIAO_DATA_ROOT wins over a supplied appDataPath',
    resolveDataRoot(explicitEnv, 'darwin', HOME, '/somewhere/else') === EXPLICIT,
  )
  check(
    'explicit FATIAO_DATA_ROOT is trimmed',
    resolveDataRoot({ FATIAO_DATA_ROOT: `  ${EXPLICIT}  ` }, 'darwin', HOME) === EXPLICIT,
  )

  // ── (d) empty / whitespace-only env is treated as UNSET ────────────────────
  check(
    'empty FATIAO_DATA_ROOT is treated as unset',
    resolveDataRoot({ FATIAO_DATA_ROOT: '' }, 'darwin', HOME) === darwinDefault,
  )
  check(
    'whitespace-only FATIAO_DATA_ROOT is treated as unset',
    resolveDataRoot({ FATIAO_DATA_ROOT: '   ' }, 'darwin', HOME) === darwinDefault,
  )
  check(
    'empty FATIAO_DATA_ROOT on win32 falls through to APPDATA',
    resolveDataRoot({ FATIAO_DATA_ROOT: '  ', APPDATA: WIN_APPDATA }, 'win32', HOME) ===
      join(WIN_APPDATA, 'Fatiao'),
  )
  check(
    'whitespace-only appDataPath is treated as unusable',
    resolveDataRoot({}, 'darwin', HOME, '   ') === darwinDefault,
  )

  // ── (e) ~/.fatiao survives ONLY as the unknown-platform last resort ────────
  check(
    'unknown platform is the only route to legacy ~/.fatiao',
    resolveDataRoot({}, 'linux', HOME) === join(HOME, '.fatiao'),
  )
  check(
    'explicit FATIAO_DATA_ROOT still beats the legacy fallback',
    resolveDataRoot(explicitEnv, 'linux', HOME) === EXPLICIT,
  )
}

// ── (f) static: index.ts resolves the data root exactly once, via the helper ──
check(
  'no leftover win32 `APPDATA || homedir()` Fatiao join in index.ts',
  !/APPDATA'\]\s*\|\|\s*homedir\(\)/.test(source),
)
check(
  'no leftover `join(homedir(), \'.fatiao\')` in index.ts',
  !/join\(\s*homedir\(\)\s*,\s*'\.fatiao'\s*\)/.test(source),
)
const crashFn = source.slice(source.indexOf('function crashLogPath'))
check(
  'crashLogPath delegates to resolveDataRoot',
  /function crashLogPath[\s\S]{0,400}resolveDataRoot\(/.test(crashFn),
)
const callSites = source.match(/resolveDataRoot\(/g) || []
// one definition + one crashLogPath + one whenReady call site
check(
  'resolveDataRoot is defined once and reused (not inlined twice)',
  callSites.length >= 3,
)

console.log(failed === 0 ? '\ndataroot.selfcheck: OK' : `\ndataroot.selfcheck: ${failed} failure(s)`)
process.exit(failed === 0 ? 0 : 1)
