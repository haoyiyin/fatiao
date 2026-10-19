// ponytail: unit-test label decisions and guard that per-run checks bypass the cached global stamp; add real Win32 icacls integration only when Windows CI is available.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const workerHost = readFileSync(join(here, 'workerHost.ts'), 'utf8')
const hostRunner = readFileSync(join(here, 'hostRunner.ts'), 'utf8')

assert.equal((await import('./workerHost.ts')).sandboxUsable([]), true, 'non-Windows run has no labels to check')
assert.equal((await import('./workerHost.ts')).sandboxUsable([{ ok: true }, { ok: true }]), true)
assert.equal((await import('./workerHost.ts')).sandboxUsable([{ ok: true }, { ok: false }]), false, 'any failed writable root requires fallback')

const run = workerHost.slice(workerHost.indexOf('export async function runSandboxedWorker('))
assert.match(run, /await applyLowIntegrityLabel\(dr, dir\)/, 'per-run roots must be checked with actual icacls results')
assert.match(run, /sandboxUsable\(labels\)/, 'fallback decision must use per-run results')
assert.match(run, /runPiGoal\(goal, \{ \.\.\.opts, dataRoot: dr \}\)/, 'failed setup must execute unsandboxed')
assert.match(run, /phase: 'sandbox\.fallback', reason: 'low-il-label-denied', runId, failed/, 'fallback must emit one structured diagnostic')
assert.match(run, /noticeKey: 'sandbox\.fallbackNotice'/, 'fallback must emit user-visible notice')
assert.match(run, /if \(!lowIlFallbackNoticeSent\)/, 'notice must be once per app process')
assert.match(run, /applyLowIntegrityLabel\(dr, sessionsRoot, \{ recursive: false \}\)/, 'sessions inheritance label must be checked per run')
assert.match(hostRunner, /if \(markerValid\(markerPath, hash\)\)[\s\S]*?return/, 'global stamp fast path remains separate from per-run root check')
assert.match(workerHost, /const labels = await Promise\.all\([\s\S]*?applyLowIntegrityLabel\(dr, sessionsRoot, \{ recursive: false \}\)/, 'cached global stamp cannot replace actual per-run root results')

console.log('sandboxFallback.selfcheck: PASSED')
