#!/usr/bin/env node
/**
 * depsBootstrap selfcheck — run:
 *   node apps/desktop/src/main/workspace/depsBootstrap.selfcheck.mjs
 *   (also fine under `node --import tsx <file>`; the module imports only node
 *    builtins, so plain node's type stripping is enough)
 *
 * Locks the D1 contract: an imported deck's project must be made runnable
 * BEFORE the dev server is created, and a failure must carry npm's real tail.
 *
 * Negative control (mutation leg): `FATIAO_DEPSBOOTSTRAP_NEGCTL=1` inverts the
 * "built project ⇒ zero invocations" and "install failure ⇒ no sync call"
 * assertions, so neutering the skip gate or the abort turns this file red.
 */
import {
  buildDepsCommand,
  bootstrapWorkspaceDeps,
  depsTimeoutMs,
  hasBuiltBin,
  withNodeOnPath,
} from './depsBootstrap.ts'

let failed = 0
function check(cond, label) {
  if (cond) console.log('PASS:', label)
  else {
    failed++
    console.error('FAIL:', label)
  }
}

const NEGCTL = process.env.FATIAO_DEPSBOOTSTRAP_NEGCTL === '1'
const ROOT = '/tmp/fatiao-depstest/project'

/** Fake runner: records every call, answers from a queue keyed by args[0]. */
function fakeRun(answers = {}) {
  const calls = []
  const run = async (command, args, opts) => {
    calls.push({ command, args, opts })
    const key = args[0]
    const answer = answers[key]
    if (answer instanceof Error) throw answer
    return { status: 0, output: '', timedOut: false, ...(answer ?? {}) }
  }
  return { run, calls }
}

function mkDeps(over = {}) {
  const paths = new Set()
  const started = []
  return {
    started,
    paths,
    deps: {
      exists: (p) => paths.has(p),
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      timeoutMs: 1000,
      onStarting: () => started.push('starting'),
      ...over,
    },
  }
}

// (a) no bin → install then sync, in that order, npm path + node dir on PATH.
{
  const { run, calls } = fakeRun({ install: { output: 'added 231 packages' }, run: { output: 'skills up to date' } })
  const { deps, started } = mkDeps({ run })
  const res = await bootstrapWorkspaceDeps(ROOT, { npmPath: '/opt/node/bin/npm', nodePath: '/opt/node/bin/node' }, deps)
  check(res.ok === true && res.skipped === false, 'no bin ⇒ result is a real bootstrap (skipped=false)')
  check(calls.length === 2 && calls[0].args[0] === 'install' && calls[1].args[0] === 'run', 'no bin ⇒ install THEN sync, exactly 2 calls')
  check(calls[0].args.join(' ') === 'install --no-audit --no-fund', 'install argv is `install --no-audit --no-fund`')
  check(calls[1].args.join(' ') === 'run sync:skills', 'sync argv is `run sync:skills`')
  check(calls[0].command === '/opt/node/bin/npm', 'posix: npm from the probe is the command (no shell)')
  check(calls[0].opts.cwd === ROOT, 'both steps run with the project root as cwd')
  check(calls.every((c) => c.opts.timeoutMs === 1000), 'both steps carry the bounded timeout')
  check(calls[0].opts.env.PATH.startsWith('/opt/node/bin:'), "probe's node dir is prepended to PATH")
  check(calls[0].opts.env.NO_COLOR === '1' && calls[0].opts.env.CI === '1', 'npm child env is non-interactive (NO_COLOR/CI)')
  check(started.length === 2, 'a `starting` push precedes EACH step (panel never blank)')
  check(res.syncTail === 'skills up to date', 'sync tail is kept for diagnostics')
}

// (b) built project → zero invocations (the measured 0-exit path).
{
  const { run, calls } = fakeRun()
  const { deps, paths, started } = mkDeps({ run })
  paths.add(`${ROOT}/node_modules/.bin/open-slide`)
  const res = await bootstrapWorkspaceDeps(ROOT, { npmPath: '/opt/node/bin/npm' }, deps)
  check(res.ok === true && res.skipped === true, 'built project ⇒ skipped=true')
  check((calls.length === 0) !== NEGCTL, 'built project ⇒ ZERO invocations (no npm at all)')
  check(started.length === 0, 'built project ⇒ not even a `starting` push')
}

// (b2) win32 shape of the same: only `open-slide.cmd` exists.
{
  const { run, calls } = fakeRun()
  const { deps, paths } = mkDeps({ run })
  paths.add(`${ROOT}/node_modules/.bin/open-slide.cmd`)
  const res = await bootstrapWorkspaceDeps(ROOT, { npmPath: 'C:\\nodejs\\npm.cmd' }, deps)
  check(res.ok === true && res.skipped === true, 'built project (.cmd only) ⇒ skipped=true')
  check(calls.length === 0, 'built project (.cmd only) ⇒ zero invocations')
}

// (c) install non-zero → failure message ENDS with the tail, and sync is NOT called.
{
  const tail = 'npm ERR! code E404\nnpm ERR! 404 Not Found - GET https://registry.npmjs.org/open-slide'
  const { run, calls } = fakeRun({ install: { status: 1, output: `> preparing…\n${tail}\n` } })
  const { deps, started } = mkDeps({ run })
  const res = await bootstrapWorkspaceDeps(ROOT, { npmPath: '/opt/node/bin/npm' }, deps)
  check(res.ok === false && res.step === 'install', 'install exit 1 ⇒ failed result on step `install`')
  check(typeof res.message === 'string' && res.message.endsWith(tail), 'install failure message ENDS with the captured tail')
  check(res.message.includes('exit 1'), 'install failure message names the exit status')
  check((calls.length === 1) !== NEGCTL, 'install failure ⇒ sync is NOT invoked (exactly 1 call)')
  check(started.length === 1, 'install failure ⇒ only the install step pushed `starting`')
}

// (c2) install timeout → failure, tail preserved, killed-not-hung semantics.
{
  const { run, calls } = fakeRun({ install: { status: null, output: 'still going…', timedOut: true } })
  const { deps } = mkDeps({ run })
  const res = await bootstrapWorkspaceDeps(ROOT, { npmPath: '/opt/node/bin/npm' }, deps)
  check(res.ok === false, 'install timeout ⇒ failed result')
  check(res.message.includes('timed out after 1000ms'), 'install timeout message names the bound')
  check(res.message.endsWith('still going…'), 'install timeout message ENDS with the captured tail')
  check(calls.length === 1, 'install timeout ⇒ sync is NOT invoked')
}

// (c3) install spawn error → failure, no sync.
{
  const { run, calls } = fakeRun({ install: { status: null, error: 'ENOENT spawn npm' } })
  const { deps } = mkDeps({ run })
  const res = await bootstrapWorkspaceDeps(ROOT, { npmPath: '/opt/node/bin/npm' }, deps)
  check(res.ok === false && res.message.includes('ENOENT spawn npm'), 'install spawn error ⇒ failure carrying the error')
  check(calls.length === 1, 'install spawn error ⇒ sync is NOT invoked')
}

// (d) sync non-zero → NON-fatal (install succeeded), tail kept + warned.
{
  const warnings = []
  const { run, calls } = fakeRun({ install: { status: 0 }, run: { status: 1, output: 'skill sync said no' } })
  const { deps } = mkDeps({ run, warn: (m) => warnings.push(m) })
  const res = await bootstrapWorkspaceDeps(ROOT, { npmPath: '/opt/node/bin/npm' }, deps)
  check(res.ok === true && res.skipped === false, 'sync exit 1 ⇒ still ok (idempotent, non-fatal)')
  check(res.syncTail === 'skill sync said no', 'sync exit 1 ⇒ tail is kept in the result')
  check(warnings.length === 1 && warnings[0].includes('sync:skills'), 'sync exit 1 ⇒ warned with the reason')
  check(calls.length === 2, 'sync exit 1 ⇒ install still ran first (2 calls)')
}

// (e) probe without an npm path → fail closed, no spawn.
{
  const { run, calls } = fakeRun()
  const { deps } = mkDeps({ run })
  const res = await bootstrapWorkspaceDeps(ROOT, {}, deps)
  check(res.ok === false && res.message.includes('no npm path'), 'missing npm path ⇒ failed result (no silent skip)')
  check(calls.length === 0, 'missing npm path ⇒ zero invocations')
}

// (f) win32 command line: cmd.exe /d /s /c, quoted npm path, verbatim argv, root NOT in the line.
{
  const plan = buildDepsCommand('win32', 'C:\\Program Files\\nodejs\\npm.cmd', ['install', '--no-audit', '--no-fund'])
  check(plan.command === 'cmd.exe', 'win32 ⇒ command is cmd.exe')
  check(plan.args[0] === '/d' && plan.args[1] === '/s' && plan.args[2] === '/c', 'win32 ⇒ /d /s /c')
  check(plan.args[3].startsWith('"C:\\Program Files\\nodejs\\npm.cmd" install'), 'win32 ⇒ npm path is quoted, args unchanged')
  check(plan.windowsVerbatimArguments === true, 'win32 ⇒ windowsVerbatimArguments (no re-quoting of the .cmd path)')
  check(!plan.args[3].includes(ROOT), 'win32 ⇒ the project root is never interpolated into the command line')
  const posix = buildDepsCommand('linux', '/opt/node/bin/npm', ['run', 'sync:skills'])
  check(posix.command === '/opt/node/bin/npm' && posix.args.join(' ') === 'run sync:skills', 'posix ⇒ argv only, no shell')
  check(posix.windowsVerbatimArguments === undefined, 'posix ⇒ no windowsVerbatimArguments')
}

// (g) timeout env: default 240 s, positive override wins, junk falls back.
{
  check(depsTimeoutMs({}) === 240_000, 'timeout default is 240 000 ms')
  check(depsTimeoutMs({ FATIAO_WORKSPACE_DEPS_TIMEOUT_MS: '1500' }) === 1500, 'timeout env override wins')
  check(depsTimeoutMs({ FATIAO_WORKSPACE_DEPS_TIMEOUT_MS: 'nope' }) === 240_000, 'junk timeout falls back to the default')
  check(depsTimeoutMs({ FATIAO_WORKSPACE_DEPS_TIMEOUT_MS: '0' }) === 240_000, 'zero timeout is not a valid bound (falls back)')
}

// (h) hasBuiltBin sees both spellings, nothing else.
{
  const hit = (p) => p === `${ROOT}/node_modules/.bin/open-slide.cmd`
  check(hasBuiltBin(ROOT, hit) === true, 'hasBuiltBin accepts the win32 .cmd shim')
  check(hasBuiltBin(ROOT, () => false) === false, 'hasBuiltBin reports false with no bin')
  check(hasBuiltBin(ROOT, () => true) === true, 'hasBuiltBin reports true when a bin exists')
}

// (i) win32 PATH casing: the real env key is `Path`; a spread would otherwise
//     add a second `PATH` (node dir only) and hide cmd.exe → spawn ENOENT.
{
  const env = withNodeOnPath(
    { Path: 'C:\\Windows\\system32;C:\\Windows', PathX: 'keep' },
    'C:\\node\\node.exe',
    'win32',
  )
  check(!('PATH' in env), 'win32: no duplicate PATH key is invented')
  check(env.Path === 'C:\\node;C:\\Windows\\system32;C:\\Windows', 'win32: node dir prepended to the EXISTING `Path`')
  check(env.PathX === 'keep', 'win32: unrelated keys survive')
  const dup = withNodeOnPath({ Path: 'C:\\Windows', PATH: 'C:\\Windows' }, 'C:\\node\\node.exe', 'win32')
  check(
    Object.keys(dup).filter((k) => k.toUpperCase() === 'PATH').length === 2 &&
      (dup.Path === 'C:\\node;C:\\Windows') !== (dup.PATH === 'C:\\node;C:\\Windows'),
    'win32: with both spellings present exactly one is extended and no third is added',
  )
  const posix = withNodeOnPath({ PATH: '/usr/bin', Path: '/wrong' }, '/opt/node/bin/node', 'linux')
  check(posix.PATH.startsWith('/opt/node/bin:') && posix.Path === '/wrong', 'posix: only the case-sensitive PATH is touched')
  const twice = withNodeOnPath({ Path: 'C:\\node;C:\\Windows' }, 'C:\\node\\node.exe', 'win32')
  check(twice.Path === 'C:\\node;C:\\Windows', 'win32: an already-present node dir is not prepended twice')
}

console.log(`\n${failed === 0 ? 'OK' : 'FAILED'} — ${NEGCTL ? 'NEGCTL ' : ''}${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
