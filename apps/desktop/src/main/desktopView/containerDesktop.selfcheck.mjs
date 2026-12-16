#!/usr/bin/env node
// Run: node --import tsx apps/desktop/src/main/desktopView/containerDesktop.selfcheck.mjs
//
// WHY: bots:delete calls removeBotData. Real-device QA measured a 42.6s hang
// when Docker was unavailable because `docker rm -f` and `docker volume rm -f`
// each waited the full 20s runner timeout. removeBotData must use a short
// cleanup timeout and short-circuit after a non-absence failure so `bots:delete`
// never stalls on a missing/stopped daemon, while still removing both the
// container and volume when Docker is healthy (or only the container is absent).
import { installTsHooks } from '../../../scripts/selfcheckHarness.mjs'

installTsHooks()

const {
  createContainerDesktop,
  containerNameFor,
  volumeNameFor,
  REMOVE_BOT_DATA_TIMEOUT_MS,
} = await import('./containerDesktop.ts')

let passed = 0
let failed = 0
function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`PASS ${name}`)
  } else {
    failed++
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function makeRunner(handler) {
  const calls = []
  const runner = async (args, opts) => {
    calls.push({ args, timeoutMs: opts?.timeoutMs })
    return handler(args, opts)
  }
  runner.calls = calls
  return runner
}

// (a1) daemon unavailable/stopped: rm fails with daemon error → skip volume rm.
{
  const runner = makeRunner((args) => {
    if (args[0] === 'rm') {
      return { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.' }
    }
    return { code: 0, stdout: '', stderr: '' }
  })
  const vd = createContainerDesktop({ runner })
  const t0 = Date.now()
  await vd.removeBotData('bot-daemon-down')
  const elapsed = Date.now() - t0
  check('daemon error short-circuits after docker rm', runner.calls.length === 1, JSON.stringify(runner.calls))
  check('daemon error never calls docker volume rm', !runner.calls.some((c) => c.args[0] === 'volume'))
  check('rm used the short cleanup timeout', runner.calls[0].timeoutMs === REMOVE_BOT_DATA_TIMEOUT_MS, String(runner.calls[0].timeoutMs))
  check('cleanup timeout is 3s (well under 20s)', REMOVE_BOT_DATA_TIMEOUT_MS === 3000 && REMOVE_BOT_DATA_TIMEOUT_MS < 20_000)
  check('daemon-unavailable path completes quickly', elapsed < 1000, `${elapsed}ms`)
}

// (a2) docker binary missing / runner throws → short-circuit, no volume rm.
{
  const runner = makeRunner(() => {
    throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' })
  })
  const vd = createContainerDesktop({ runner })
  const t0 = Date.now()
  await vd.removeBotData('bot-no-binary')
  check('missing docker binary short-circuits without volume rm', runner.calls.length === 1, JSON.stringify(runner.calls.map((c) => c.args)))
  check('missing docker binary path completes quickly', Date.now() - t0 < 1000)
}

// (a3) timeout: runner honors opts.timeoutMs to simulate a hung daemon; only rm is attempted.
{
  const runner = makeRunner(async (args, opts) => {
    if (args[0] === 'rm') {
      await new Promise((r) => setTimeout(r, Math.min(40, opts.timeoutMs)))
      return { code: 1, stdout: '', stderr: 'docker command timed out' }
    }
    return { code: 0, stdout: '', stderr: '' }
  })
  const vd = createContainerDesktop({ runner })
  const t0 = Date.now()
  await vd.removeBotData('bot-timeout')
  check('timed-out docker rm skips volume rm', runner.calls.length === 1, JSON.stringify(runner.calls.map((c) => c.args)))
  check('timed-out path did not wait 2x20s', Date.now() - t0 < 1000)
}

// (b1) healthy Docker: both rm -f and volume rm -f run with short timeout.
{
  const runner = makeRunner(() => ({ code: 0, stdout: '', stderr: '' }))
  const vd = createContainerDesktop({ runner })
  await vd.removeBotData('bot-healthy')
  const argsList = runner.calls.map((c) => c.args)
  check('healthy Docker invokes two cleanup commands', runner.calls.length === 2, JSON.stringify(argsList))
  check('healthy Docker removes container', argsList[0]?.[0] === 'rm' && argsList[0]?.[1] === '-f' && argsList[0]?.[2] === containerNameFor('bot-healthy'), JSON.stringify(argsList[0]))
  check('healthy Docker removes bot volume', argsList[1]?.[0] === 'volume' && argsList[1]?.[1] === 'rm' && argsList[1]?.[2] === '-f' && argsList[1]?.[3] === volumeNameFor('bot-healthy'), JSON.stringify(argsList[1]))
  check('volume rm used the short cleanup timeout', runner.calls[1].timeoutMs === REMOVE_BOT_DATA_TIMEOUT_MS)
}

// (b2) container already absent (No such container) still removes lingering volume.
{
  const runner = makeRunner((args) => {
    if (args[0] === 'rm') {
      return { code: 1, stdout: '', stderr: `Error: No such container: ${args[2]}` }
    }
    return { code: 0, stdout: '', stderr: '' }
  })
  const vd = createContainerDesktop({ runner })
  await vd.removeBotData('bot-absent')
  check('No such container still proceeds to volume rm', runner.calls.length === 2 && runner.calls[1].args[0] === 'volume', JSON.stringify(runner.calls.map((c) => c.args)))
  check('absent-container volume rm uses short timeout', runner.calls[1].timeoutMs === REMOVE_BOT_DATA_TIMEOUT_MS)
}

// (c) default bot data can never be removed.
{
  const runner = makeRunner(() => ({ code: 0, stdout: '', stderr: '' }))
  const vd = createContainerDesktop({ runner })
  let threw = false
  try {
    await vd.removeBotData('default')
  } catch (err) {
    threw = err instanceof Error && err.message === 'cannot remove default bot data'
  }
  check("'default' still throws 'cannot remove default bot data'", threw)
  check("'default' never invokes docker", runner.calls.length === 0)
}

console.log(`\n${failed === 0 ? 'PASSED' : 'FAILED'} (${passed} passed, ${failed} failed)`)
if (failed > 0) process.exit(1)
