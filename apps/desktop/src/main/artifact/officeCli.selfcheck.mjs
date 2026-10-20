#!/usr/bin/env node
// officeCli.selfcheck.mjs — P1-C3 host side: the launcher discovery, the env export the
// skills' Python depends on, and the one variable the sandbox worker is allowed to see.
//
// run: node --import tsx apps/desktop/src/main/artifact/officeCli.selfcheck.mjs
// (run-selfchecks.mjs does exactly that, then retries with plain node on failure.)
//
// Every assertion is a real call against this checkout — no mocks of the fs, except the
// explicit `exists` override used to pin the "launcher is not on disk" branch, which
// cannot be produced by a repo that ships the launcher.

import { existsSync, readFileSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as officeCli from './officeCli.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..', '..', '..')
const REPO = resolve(DESKTOP, '..', '..')
const APP_RESOURCES = join(DESKTOP, 'resources')
const LAUNCHER = join(APP_RESOURCES, 'office', 'bin', process.platform === 'win32' ? 'dsoffice.cmd' : 'dsoffice')

let passed = 0
const failures = []
function ok(cond, label) {
  if (cond) {
    passed++
    console.log('PASS', label)
  } else {
    failures.push(label)
    console.log('FAIL', label)
  }
}

// ── the launcher ships in this repo (the Python resolver's second tier) ────────────────
ok(existsSync(LAUNCHER), `the bundled launcher exists at ${LAUNCHER}`)

// ── the Windows launcher puts the staged VC++ runtime on PATH (win-arm64-FD-2) ───────────
// The engine helper imports MSVCP140/VCRUNTIME140; a box without the 2015-2022
// redistributable died with 0xC0000135 even though the kb pack stages the 9 DLLs.
// The main process only patches its own env, so the launcher has to do it for the
// cmd.exe → node → engine tree a skill shells out through.
{
  // Text-level assertion on the Windows launcher, independent of the host we run on:
  // the script is shipped as-is, so a regression is visible from Linux CI too.
  const winLauncher = join(APP_RESOURCES, 'office', 'bin', 'dsoffice.cmd')
  const launcherSrc = existsSync(winLauncher) ? readFileSync(winLauncher, 'utf8') : ''
  ok(/set "MSVC_DIR=%RESOURCES%\\plugins\\knowledge\\vendor\\msvc\\%PLATFORM%"/.test(launcherSrc),
    'dsoffice.cmd derives the staged MSVC dir from <resources> and the target platform')
  ok(/if exist "%MSVC_DIR%\\vcruntime140\.dll" set "PATH=%MSVC_DIR%;%PATH%"/.test(launcherSrc),
    'dsoffice.cmd prepends it to PATH only when the staged runtime is really there')
  ok(launcherSrc.indexOf('set "MSVC_DIR=') > launcherSrc.indexOf('set "PLATFORM='),
    'the PATH prepend runs after PLATFORM is derived (arm64 picks win32-arm64)')
}

// ── discovery ─────────────────────────────────────────────────────────────────────────
const pinned = officeCli.resolveOfficeCliLauncher({ extraResourcesDirs: [APP_RESOURCES] })
ok(pinned.cliPath === LAUNCHER, `an explicit <resources> dir resolves to the launcher (${pinned.cliPath})`)
ok(pinned.candidates[0] === APP_RESOURCES, 'extra candidates are tried first (tests can pin a temp tree)')

const discovered = officeCli.resolveOfficeCliLauncher({ cwd: REPO })
ok(discovered.resourcesDir === APP_RESOURCES,
  `the dev tree is found by walking up from cwd (${discovered.resourcesDir})`)
ok(discovered.candidates.length > 3 && discovered.candidates.includes(APP_RESOURCES),
  `candidate list is diagnostic (${discovered.candidates.length} entries)`)

const absent = officeCli.resolveOfficeCliLauncher({ exists: () => false })
ok(absent.resourcesDir === null && absent.cliPath === null && absent.launcher.endsWith('dsoffice'),
  'no launcher on disk resolves to null instead of throwing')

// ── env export ───────────────────────────────────────────────────────────────────────
const originalPath = ['/usr/local/bin', '/usr/bin'].join(delimiter)
const env = { PATH: originalPath }
ok(officeCli.applyOfficeCliEnv(env, { extraResourcesDirs: [APP_RESOURCES] }) === true,
  'applyOfficeCliEnv reports a change when it exports')
ok(env[officeCli.OFFICE_CLI_ENV] === LAUNCHER, `${officeCli.OFFICE_CLI_ENV} is the absolute launcher path`)
ok(env.PATH.startsWith(join(APP_RESOURCES, 'office', 'bin') + delimiter) && env.PATH.endsWith(originalPath),
  'the office bin dir is PREPENDED and the existing PATH entries are kept in order')
ok(!('Path' in env), 'a POSIX process does not grow an invented `Path` spelling')

const afterFirst = { ...env }
ok(officeCli.applyOfficeCliEnv(env, { extraResourcesDirs: [APP_RESOURCES] }) === false,
  'a second call is a no-op (idempotent)')
ok(env.PATH === afterFirst.PATH && env[officeCli.OFFICE_CLI_ENV] === afterFirst[officeCli.OFFICE_CLI_ENV],
  'the PATH entry is not duplicated by the second call')

const untouched = { PATH: originalPath, [officeCli.OFFICE_CLI_ENV]: 'pre-existing' }
ok(officeCli.applyOfficeCliEnv(untouched, { exists: () => false }) === false,
  'with no launcher on disk nothing is exported')
ok(untouched.PATH === originalPath && untouched[officeCli.OFFICE_CLI_ENV] === 'pre-existing',
  'a fail-closed run leaves PATH and a pre-existing override exactly as they were')

// A path with a space stays one token, because the Python side runs it through shlex.
const spacedResources = join(REPO, 'a resources dir with spaces')
const spacedEnv = { PATH: originalPath }
officeCli.applyOfficeCliEnv(spacedEnv, {
  extraResourcesDirs: [spacedResources],
  exists: (p) => p.endsWith('dsoffice') || p.endsWith('dsoffice.cmd'),
})
ok(spacedEnv[officeCli.OFFICE_CLI_ENV]?.startsWith('"') && spacedEnv[officeCli.OFFICE_CLI_ENV]?.endsWith('"'),
  `a path with a space is exported quoted (${spacedEnv[officeCli.OFFICE_CLI_ENV]})`)

// ── the sandbox worker's allowlist ───────────────────────────────────────────────────
ok(JSON.stringify(officeCli.officeCliWorkerEnv({ [officeCli.OFFICE_CLI_ENV]: '/x/dsoffice' }))
  === JSON.stringify({ [officeCli.OFFICE_CLI_ENV]: '/x/dsoffice' }),
  'officeCliWorkerEnv forwards exactly the one variable')
ok(Object.keys(officeCli.officeCliWorkerEnv({})).length === 0,
  'officeCliWorkerEnv forwards nothing when nothing was exported')

const spawnSource = readFileSync(join(HERE, '..', 'agent', 'sandbox', 'spawnSandboxedWorker.ts'), 'utf8')
const allowlist = spawnSource.slice(spawnSource.indexOf('FATIAO_TOKEN_DENY_ADMIN'))
ok(allowlist.includes(`'${officeCli.OFFICE_CLI_ENV}'`),
  `buildWorkerEnv's allowlist forwards ${officeCli.OFFICE_CLI_ENV}`)
ok(allowlist.slice(0, allowlist.indexOf(']')).split('\n').filter((l) => /^\s*'/.test(l)).length <= 24,
  'the allowlist did not grow beyond the one entry this change needs (no env leak)')

// ── boot wiring ──────────────────────────────────────────────────────────────────────
const indexSource = readFileSync(join(HERE, '..', 'index.ts'), 'utf8')
const officeCall = indexSource.indexOf('applyOfficeCliEnv(process.env')
ok(officeCall > 0 && officeCall > indexSource.indexOf('function bootstrap(): void {'),
  'bootstrap() applies the office CLI env to process.env')
ok(/(^|\n)\s*bootstrap\(\)/.test(indexSource),
  'bootstrap() really is invoked at startup (the export is not dead wiring)')
ok(officeCall < indexSource.indexOf('applyDarwinPathAugmentation(process.env'),
  'the office bin dir is prepended before darwin appends Homebrew dirs (engine outranks a brew soffice)')

console.log(`\nofficeCli.selfcheck: ${passed}/${passed + failures.length} assertions passed`)
process.exit(failures.length ? 1 : 0)
