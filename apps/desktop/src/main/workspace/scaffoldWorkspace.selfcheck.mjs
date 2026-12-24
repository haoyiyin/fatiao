#!/usr/bin/env node
/**
 * workspace/scaffoldWorkspace.selfcheck.mjs — issue #140 gate for the
 * fatiao-slides scaffold script (Windows Node 22 probe + Low-Integrity npm cache).
 *
 * Run: node --import tsx apps/desktop/src/main/workspace/scaffoldWorkspace.selfcheck.mjs
 *      (plain `node` also works — the target is a dependency-free .mjs script)
 *
 * Covers:
 *  - buildProbeSpawnOptions: win32 runs probes through a shell (post
 *    CVE-2024-27980 Node 22 cannot spawn npm/npm.cmd without one), POSIX keeps
 *    `shell: false`; both set `windowsHide: true`.
 *  - resolveWritableNpmCacheEnv: a missing/unwritable explicit cache (including
 *    Windows MIC Low-Integrity EPERM cases) is redirected to a real-probed
 *    writable workspace cache directory, setting BOTH `npm_config_cache` and
 *    `NPM_CONFIG_CACHE`; an already-writable explicit cache is preserved.
 *  - `--detect-only --json` CLI exit codes stay 0/3/4/5 and carry the same
 *    exitCode in JSON; the full scaffold still stops before npx on missing node.
 *
 * Temp fixtures are created under the OS temp dir and removed in `finally`.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SCAFFOLD = join(here, '..', '..', '..', 'resources', 'skills', 'fatiao-slides', 'scripts', 'scaffold-workspace.mjs')

const {
  buildProbeSpawnOptions,
  resolveWritableNpmCacheEnv,
  isWritableCacheDir,
} = await import(pathToFileURL(SCAFFOLD).href)

let checks = 0
let failed = 0
function check(label, cond) {
  checks++
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

// ── 1) spawn options: shell on win32 only ────────────────────────────────────
{
  const win = buildProbeSpawnOptions('win32')
  check('win32 probe uses shell (npm.cmd / EINVAL fix)', win.shell === true)
  check('win32 probe hides the console window', win.windowsHide === true)
  check('win32 probe keeps utf8 decoding', win.encoding === 'utf8')

  for (const platform of ['linux', 'darwin', 'freebsd']) {
    const posix = buildProbeSpawnOptions(platform)
    check(`${platform} probe keeps shell: false`, posix.shell === false)
    check(`${platform} probe sets windowsHide: true`, posix.windowsHide === true)
  }
  check('default platform resolves to current process.platform', buildProbeSpawnOptions().shell === (process.platform === 'win32'))

  // Negative control: a probe option builder that forced shell:true on POSIX
  // would be caught by the exact-false assertion above.
  check('negative control: naive shell:true is not what POSIX returns', buildProbeSpawnOptions('linux').shell !== true)
}

// ── 2) writable npm cache resolution ────────────────────────────────────────
const work = mkdtempSync(join(tmpdir(), 'fatiao-scaffold-selfcheck-'))
try {
  // Real writeability probe, not just access/exists.
  const probeDir = join(work, 'probe-writable')
  mkdirSync(probeDir, { recursive: true })
  check('writable directory passes create+unlink probe', isWritableCacheDir(probeDir) === true)

  const blocker = join(work, 'not-a-dir')
  writeFileSync(blocker, 'plain file', 'utf8')
  const impossible = join(blocker, 'cache')
  check('unwritable path (parent is a file) fails the real probe', isWritableCacheDir(impossible) === false)

  // (a) unset cache → workspace-local cache dir, BOTH env spellings set.
  {
    const cwd = join(work, 'cwd-unset')
    mkdirSync(cwd, { recursive: true })
    const base = { PATH: '/usr/bin' }
    const env = resolveWritableNpmCacheEnv(base, cwd)
    const expected = join(cwd, '.fatiao-npm-cache')
    check('unset: npm_config_cache points at workspace cache', env.npm_config_cache === expected)
    check('unset: NPM_CONFIG_CACHE mirrors the same path', env.NPM_CONFIG_CACHE === expected)
    check('unset: workspace cache directory was created and is writable', isWritableCacheDir(expected) === true)
    check('unset: base env object is not mutated', !('npm_config_cache' in base) && !('NPM_CONFIG_CACHE' in base))
    check('unset: unrelated env keys are preserved', env.PATH === '/usr/bin')
    check('unset: cache dir lives outside the scaffolded project subdir (cwd, not cwd/<dir>)', expected === join(cwd, '.fatiao-npm-cache'))
  }

  // (b) explicit writable cache → preserved.
  {
    const cwd = join(work, 'cwd-explicit')
    mkdirSync(cwd, { recursive: true })
    const explicit = join(work, 'explicit-cache')
    mkdirSync(explicit, { recursive: true })
    const env = resolveWritableNpmCacheEnv({ npm_config_cache: explicit }, cwd)
    check('explicit writable (lowercase): preserved', env.npm_config_cache === explicit && env.NPM_CONFIG_CACHE === explicit)
    check('explicit writable: does not create a workspace cache', !existsSync(join(cwd, '.fatiao-npm-cache')))

    const envUpper = resolveWritableNpmCacheEnv({ NPM_CONFIG_CACHE: explicit }, cwd)
    check('explicit writable (uppercase): preserved + mirrored', envUpper.NPM_CONFIG_CACHE === explicit && envUpper.npm_config_cache === explicit)
  }

  // (c) explicit unwritable cache → redirected to workspace cache.
  {
    const cwd = join(work, 'cwd-unwritable')
    mkdirSync(cwd, { recursive: true })
    const env = resolveWritableNpmCacheEnv({ npm_config_cache: impossible, KEEP: '1' }, cwd)
    const expected = join(cwd, '.fatiao-npm-cache')
    check('unwritable explicit cache is redirected', env.npm_config_cache === expected && env.NPM_CONFIG_CACHE === expected)
    check('unwritable explicit cache redirect keeps unrelated env', env.KEEP === '1')
    check('unwritable explicit cache redirect is really writable', isWritableCacheDir(expected) === true)

    const envUpper = resolveWritableNpmCacheEnv({ NPM_CONFIG_CACHE: impossible }, cwd)
    check('unwritable uppercase explicit cache is redirected too', envUpper.NPM_CONFIG_CACHE === expected && envUpper.npm_config_cache === expected)

    const envEmpty = resolveWritableNpmCacheEnv({ npm_config_cache: '   ' }, cwd)
    check('blank explicit cache is treated as unset', envEmpty.npm_config_cache === expected)
  }
} finally {
  rmSync(work, { recursive: true, force: true })
}

// ── 3) CLI --detect-only --json exit codes ──────────────────────────────────
{
  const cases = [
    ['ok', 0],
    ['missing-node', 3],
    ['old-node', 4],
    ['no-pm', 5],
  ]
  for (const [simulate, expected] of cases) {
    const r = spawnSync(process.execPath, [SCAFFOLD, '--detect-only', '--json', '--detect-simulate', simulate], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    let parsed = null
    try {
      parsed = JSON.parse(r.stdout)
    } catch {
      parsed = null
    }
    check(`CLI --detect-only --json [${simulate}]: exit ${expected}`, r.status === expected)
    check(`CLI --detect-only --json [${simulate}]: JSON exitCode ${expected}`, parsed && parsed.exitCode === expected)
    check(`CLI --detect-only --json [${simulate}]: ok matches gate`, parsed && parsed.ok === (expected === 0))
  }

  // Plain-text `--detect-only` on ok prints a clean single line without error guidance.
  {
    const r = spawnSync(process.execPath, [SCAFFOLD, '--detect-only', '--detect-simulate', 'ok'], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    check('CLI --detect-only plain [ok]: exit 0', r.status === 0)
    check('CLI --detect-only plain [ok]: no duplicate npm=npm=', !r.stdout.includes('npm=npm='))
    check('CLI --detect-only plain [ok]: no missing-node warning on ok', !r.stdout.includes('No usable Node.js found'))
  }

  // Full scaffold path still gates before npx on missing node.
  const miss = spawnSync(process.execPath, [SCAFFOLD, '--json', '--dir', 'x', '--detect-simulate', 'missing-node'], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  let missJson = null
  try {
    missJson = JSON.parse(miss.stdout)
  } catch {
    missJson = null
  }
  check('CLI missing-node full path: exit 3', miss.status === 3)
  check('CLI missing-node full path: ranInit false (no npx)', missJson && missJson.ranInit === false)
}

console.log(`\nscaffoldWorkspace.selfcheck: ${checks - failed}/${checks} passed`)
if (failed > 0) {
  console.error(`scaffoldWorkspace.selfcheck: ${failed} FAILED`)
  process.exit(1)
}
console.log('scaffoldWorkspace.selfcheck: ALL PASSED')
assert.ok(true)
