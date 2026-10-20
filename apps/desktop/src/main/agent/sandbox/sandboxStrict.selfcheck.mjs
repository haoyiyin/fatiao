// sandboxStrict.selfcheck — sandbox mode must NEVER run the agent in an unsandboxed process.
//
// Product rule: "sandbox on" means "only inside the sandbox". When the OS refuses to give the
// worker a Low-integrity-writable root, the run STOPS with E_SANDBOX_UNAVAILABLE — it does not
// silently execute in-process (that was the old fail-open behaviour).
//
// Also pins the label oracle: a child of an already-labelled parent inherits `(OI)(CI)L`, so a
// denied re-label is NOT a failure when the read-back already shows the Low mandatory label.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const workerHost = readFileSync(join(here, 'workerHost.ts'), 'utf8')
const hostRunner = readFileSync(join(here, 'hostRunner.ts'), 'utf8')

const { sandboxUsable } = await import('./workerHost.ts')
const { hasLowMandatoryLabel } = await import('./hostRunner.ts')

assert.equal(sandboxUsable([]), true, 'non-Windows run has no labels to check')
assert.equal(sandboxUsable([{ ok: true }, { ok: true }]), true)
assert.equal(sandboxUsable([{ ok: true }, { ok: false }]), false, 'any unusable root stops the run')

// Label oracle: real icacls read-backs from the ARM box.
assert.equal(
  hasLowMandatoryLabel('Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'),
  true,
  'en read-back with the Low label is recognised',
)
assert.equal(
  hasLowMandatoryLabel('Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)'),
  false,
  'a Medium label is not Low',
)
assert.equal(
  hasLowMandatoryLabel('强制标签\\低强制级别:(OI)(CI)(NW)'),
  true,
  'zh read-back with the Low label is recognised',
)
assert.equal(hasLowMandatoryLabel('Access is denied.'), false, 'denial text alone proves nothing')

// Strictness in the run path: no in-process fallback, an error event, and a coded failure.
const run = workerHost.slice(workerHost.indexOf('export async function runSandboxedWorker('))
assert.match(run, /ensureLowLabel\(dr, dir\)/, 'per-run roots are judged by the effective label')
assert.match(run, /sandboxUsable\(labels\)/, 'the decision uses per-run results')
assert.ok(
  !/runPiGoal\(goal, \{ \.\.\.opts, dataRoot: dr \}\)/.test(run),
  'sandbox mode must never fall back to the in-process (unsandboxed) seat',
)
assert.ok(!/noticeKey: 'sandbox\.fallbackNotice'/.test(run), 'the old fallback notice is gone')
assert.match(run, /kind: 'error'[\s\S]{0,200}E_SANDBOX_UNAVAILABLE/, 'a failed setup emits a coded error event')
assert.match(run, /return \{ ok: false, message, fatiaoCode: 'E_SANDBOX_UNAVAILABLE' \}/, 'and returns a coded failure')

// The strict path must not depend on the pay-once stamp: a cached global stamp says nothing
// about this run's session root.
assert.match(hostRunner, /if \(markerValid\(markerPath, hash\)\)[\s\S]*?return/, 'global stamp fast path still exists')
assert.match(hostRunner, /export async function ensureLowLabel/, 'ensureLowLabel is the single label oracle')
assert.match(
  hostRunner,
  /applyLowIntegrityLabel\(dr, dir, opts\)[\s\S]{0,200}readLowIntegrityLabel\(dir\)/,
  'ensureLowLabel reads the effective label back after a denied apply',
)

console.log('sandboxStrict.selfcheck: PASSED')
