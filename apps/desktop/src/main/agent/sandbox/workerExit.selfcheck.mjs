#!/usr/bin/env node
/**
 * workerExit.selfcheck.mjs — issue #89: a sandboxed worker that dies before its
 * first run frame must (a) leave evidence and (b) be reported as
 * E_SANDBOX_UNAVAILABLE, never the generic E_MODEL_ERROR.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/sandbox/workerExit.selfcheck.mjs
 *
 * Locks:
 *   1. evidence ⇒ E_SANDBOX_UNAVAILABLE  (not E_MODEL_ERROR)
 *   2. a real model timeout, with NO sandbox evidence, still E_MODEL_ERROR
 *   3. FRIENDLY_ZH copy exists, names 沙箱, never 密钥; i18n.ts carries the key
 *      for BOTH zh and en; the renderer error-code list includes it
 *   4. the sandbox.exit diag shape survives the Windows status code
 *      (0xC0000142 = 3221225794), a null signal and a stderr tail
 *   5. wiring: workerHost records the exit on BOTH the process-exit and the
 *      stdout-close path, and classifies the early death from evidence
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import {
  classifyAgentError,
  buildSandboxExitDiag,
  SANDBOX_EXIT_DIAG_PHASE,
  SANDBOX_STDERR_TAIL_LINES,
} from '../agentErrors.ts'
import { mirrorDiagLine, shouldMirrorDiagToStderr } from './workerDiag.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..', '..', '..', '..')
const I18N = join(REPO, 'apps/desktop/src/renderer/src/i18n/i18n.ts')
const BRIDGE = join(REPO, 'apps/desktop/src/renderer/src/hooks/useAgentBridge.ts')
const WORKER_HOST = join(HERE, 'workerHost.ts')
const WORKER = join(HERE, 'agentWorker.ts')
const ERRORS_SRC = join(HERE, '..', 'agentErrors.ts')

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (e) {
    failures++
    console.log(`FAIL  ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── 1. early death (evidence) → E_SANDBOX_UNAVAILABLE ────────────────────────
check('worker died before first frame classifies as E_SANDBOX_UNAVAILABLE', () => {
  const got = classifyAgentError('agentWorker exited with code 3221225794', {
    sandboxDiedBeforeFirstFrame: true,
    sandboxExit: { pid: 5328, code: 3221225794, signal: null, stderrTail: [] },
  })
  assert.equal(got.code, 'E_SANDBOX_UNAVAILABLE')
  assert.notEqual(got.code, 'E_MODEL_ERROR')
})

// ── 2. reverse guard: real model timeout without evidence stays model error ──
check('real model timeout (no evidence) still classifies as E_MODEL_ERROR', () => {
  assert.equal(classifyAgentError('request timed out').code, 'E_MODEL_ERROR')
  assert.equal(classifyAgentError('terminated').code, 'E_MODEL_ERROR')
  assert.equal(classifyAgentError('模型调用失败').code, 'E_MODEL_ERROR')
  // Explicitly-false evidence must not re-route a model failure either.
  assert.equal(
    classifyAgentError('request timed out', { sandboxDiedBeforeFirstFrame: false }).code,
    'E_MODEL_ERROR',
  )
})

// ── 3. user copy + i18n + renderer whitelist ────────────────────────────────
check('E_SANDBOX_UNAVAILABLE copy names 沙箱 and never 密钥', () => {
  const src = readFileSync(ERRORS_SRC, 'utf8')
  const m = src.match(/E_SANDBOX_UNAVAILABLE:\s*\n?\s*'([^']+)'/)
  assert.ok(m, 'FRIENDLY_ZH.E_SANDBOX_UNAVAILABLE entry not found in agentErrors.ts')
  const copy = m[1]
  assert.match(copy, /沙箱/)
  assert.doesNotMatch(copy, /密钥/)
})

check('i18n.ts carries chat.err.E_SANDBOX_UNAVAILABLE for zh AND en', () => {
  const src = readFileSync(I18N, 'utf8')
  const zhStart = src.indexOf('const zh: Record<MessageKey, string> = {')
  const enStart = src.indexOf('const en: Record<MessageKey, string> = {')
  assert.ok(zhStart >= 0 && enStart > zhStart, 'zh/en dict markers missing')
  const zhBlock = src.slice(zhStart, enStart)
  const enBlock = src.slice(enStart)
  assert.match(zhBlock, /'chat\.err\.E_SANDBOX_UNAVAILABLE'\s*:/)
  assert.match(enBlock, /'chat\.err\.E_SANDBOX_UNAVAILABLE'\s*:/)
  assert.match(src, /\|\s*'chat\.err\.E_SANDBOX_UNAVAILABLE'/)
})

check('renderer error-code list includes E_SANDBOX_UNAVAILABLE', () => {
  const src = readFileSync(BRIDGE, 'utf8')
  assert.match(src, /'E_SANDBOX_UNAVAILABLE'/)
})

// ── 4. diag shape (Windows 0xC0000142 status code) ──────────────────────────
check('sandbox.exit diag shape keeps phase + code + pid + stderr tail', () => {
  const rec = buildSandboxExitDiag({
    pid: 5328,
    code: 3221225794 /* 0xC0000142 */,
    signal: null,
    stderrTail: ['line-a\n', 'line-b\n'],
  })
  assert.equal(rec.phase, SANDBOX_EXIT_DIAG_PHASE)
  assert.equal(rec.phase, 'sandbox.exit')
  assert.equal(rec.code, 3221225794)
  assert.equal(rec.pid, 5328)
  assert.equal(rec.signal, null)
  assert.deepEqual(rec.stderrTail, ['line-a\n', 'line-b\n'])
})

check('sandbox.exit diag caps the stderr tail (last N lines, per-line cap)', () => {
  const many = Array.from({ length: SANDBOX_STDERR_TAIL_LINES + 5 }, (_, i) => `l${i}`)
  const rec = buildSandboxExitDiag({ code: 1, signal: null, stderrTail: many })
  assert.equal(rec.stderrTail.length, SANDBOX_STDERR_TAIL_LINES)
  assert.equal(rec.stderrTail.at(-1), `l${SANDBOX_STDERR_TAIL_LINES + 4}`)
  const long = buildSandboxExitDiag({ code: 1, signal: null, stderrTail: ['x'.repeat(2000)] })
  assert.equal(long.stderrTail[0].length, 500)
})

// ── 5. wiring: both paths record; early death is evidence-classified ────────
check('workerHost records sandbox.exit on exit AND stdout close', () => {
  const src = readFileSync(WORKER_HOST, 'utf8')
  const uses = src.match(/buildSandboxExitDiag\(/g) ?? []
  assert.ok(uses.length >= 2, `expected >=2 buildSandboxExitDiag call sites, got ${uses.length}`)
  assert.match(src, /source:\s*'stdout-close'/)
  assert.match(src, /source:\s*'exit'/)
})

check('workerHost classifies the early death from evidence, not message text', () => {
  const src = readFileSync(WORKER_HOST, 'utf8')
  assert.match(src, /sandboxDiedBeforeFirstFrame/)
  assert.match(src, /gotFirstFrame/)
  assert.match(src, /classifyAgentError\(\s*raw,\s*earlyDeath/s)
})

// ── 6. worker diag: a DENIED append must not vanish (issue #89) ─────────────
// Under the Low-integrity sandbox token the worker's `<dataRoot>/logs/agent-diag.jsonl`
// append is denied (EPERM on `open`); the old `catch {}` swallowed it, so the diag
// held only host rows. It now falls back to stderr (host relays worker stderr into
// dev.log) and degrades only ONCE per process.
check('denied diag append mirrors to stderr exactly once (transition only)', () => {
  assert.equal(shouldMirrorDiagToStderr(true, false), true) // first failure → arm + mirror
  assert.equal(shouldMirrorDiagToStderr(true, true), false) // already armed → no repeat
  assert.equal(shouldMirrorDiagToStderr(false, false), false) // success → silent
})

check('mirrorDiagLine uses the [agentWorker] [diag] prefix with the same JSON', () => {
  const line = mirrorDiagLine({ phase: 'end', kind: 'done' })
  assert.ok(line.startsWith('[agentWorker] [diag] '), `bad prefix: ${line}`)
  assert.ok(line.includes('"phase":"end"') && line.includes('"kind":"done"'))
})

check('agentWorker.ts wires the stderr fallback (no silent swallow)', () => {
  const src = readFileSync(WORKER, 'utf8')
  assert.match(src, /shouldMirrorDiagToStderr/)
  assert.match(src, /mirrorDiagLine/)
  assert.match(src, /diagStderrMirrorActive/)
})

// ── 7. H28a: stdout-close must SETTLE the run, not just record evidence ────
// Recording the close left the run in flight forever when the process-exit event
// never arrived (the #89 Windows shape): the `agent:run` promise hung, so the
// renderer stuck on `running` + a dead Stop button. A one-shot fallback timer,
// cleared by finalize, closes that hole without touching the exit path.
const hostSrc = readFileSync(WORKER_HOST, 'utf8')
const closeIdx = hostSrc.indexOf("entry.rl.on('close'")
const exitIdx = hostSrc.indexOf('child.onExit(')
const finIdx = hostSrc.indexOf('const origFinalize')

check('STDOUT_CLOSE_SETTLE_MS is exported and finite', () => {
  const m = hostSrc.match(/export const STDOUT_CLOSE_SETTLE_MS = (\d+)/)
  assert.ok(m, 'export const STDOUT_CLOSE_SETTLE_MS not found in workerHost.ts')
  const ms = Number(m[1])
  assert.ok(Number.isFinite(ms) && ms > 0, `bad grace value: ${m[1]}`)
})

check('fallback is armed ONLY in the close handler and ONLY while the run is unsettled', () => {
  assert.ok(closeIdx >= 0, "entry.rl.on('close' handler not found")
  // the close handler body (up to the next handler registration)
  const closeBody = hostSrc.slice(closeIdx, hostSrc.indexOf("child.stdout.on('error'", closeIdx))
  assert.match(closeBody, /if \(entry\.run && !entry\.run\.settled\)/, 'close handler does not gate on an unsettled run')
  assert.match(closeBody, /setTimeout\(/, 'no timer armed in the close handler')
  assert.match(closeBody, /STDOUT_CLOSE_SETTLE_MS\)/, 'timer does not use STDOUT_CLOSE_SETTLE_MS')
  assert.match(closeBody, /if \(!closingRun\.stdoutCloseTimer\)/, 'fallback is not one-shot (no already-armed guard)')
  // NOT armed anywhere else: exactly one setTimeout for this mechanism, and the
  // exit handler must stay as it was (no new timer there).
  const exitBody = hostSrc.slice(exitIdx, hostSrc.indexOf("entry.rl.on('line'", exitIdx))
  assert.ok(!/stdoutCloseTimer/.test(exitBody), 'exit path must not arm the stdout-close fallback')
  const arms = (hostSrc.match(/stdoutCloseTimer = setTimeout/g) || []).length
  assert.equal(arms, 1, `expected exactly 1 arming site, got ${arms}`)
})

check('timer is cleared in origFinalize (settled run can never be re-terminalised)', () => {
  assert.ok(finIdx >= 0, 'origFinalize not found')
  const finBody = hostSrc.slice(finIdx, hostSrc.indexOf('const finalize = (ok: boolean', finIdx))
  assert.match(finBody, /if \(ctx\.stdoutCloseTimer\)/, 'origFinalize does not check stdoutCloseTimer')
  assert.match(finBody, /clearTimeout\(ctx\.stdoutCloseTimer\)/, 'origFinalize does not clearTimeout the fallback')
  assert.match(finBody, /ctx\.stdoutCloseTimer = null/, 'origFinalize does not null the handle')
  // guard also re-checks settled at fire time (double-safe)
  assert.match(hostSrc, /stdoutCloseTimer = setTimeout\(\(\) => \{\s*\n?\s*closingRun\.stdoutCloseTimer = null\s*\n?\s*if \(closingRun\.settled\) return/)
})

check('fallback emits a terminal event + finalizes + disposes the entry', () => {
  const closeBody = hostSrc.slice(closeIdx, hostSrc.indexOf("child.stdout.on('error'", closeIdx))
  assert.match(closeBody, /kind: 'cancelled'/, 'no cancelled terminal emitted')
  assert.match(closeBody, /kind: 'error'/, 'no error terminal emitted')
  const emits = (closeBody.match(/closingRun\.onEvent\(/g) || []).length
  assert.ok(emits >= 2, `expected >=2 onEvent emits (cancelled + error paths), got ${emits}`)
  const finals = (closeBody.match(/closingRun\.finalize\(/g) || []).length
  assert.ok(finals >= 2, `expected >=2 finalize calls, got ${finals}`)
  assert.match(closeBody, /disposeEntry\(sessionId, true, 'stdout-close-fallback', entry\)/, 'fallback does not dispose the entry')
})

check('fallback mirrors the exit classification (aborted→cancelled; evidence-based early death)', () => {
  const closeBody = hostSrc.slice(closeIdx, hostSrc.indexOf("child.stdout.on('error'", closeIdx))
  assert.match(closeBody, /if \(closingRun\.signal\.aborted\)/, 'aborted branch missing')
  assert.match(closeBody, /finalize\(false, 'cancelled'\)/, 'aborted branch does not settle as cancelled')
  assert.match(closeBody, /const earlyDeath = !closingRun\.gotFirstFrame/, 'early-death evidence not derived from gotFirstFrame')
  assert.match(closeBody, /sandboxDiedBeforeFirstFrame: true/, 'early death not classified with sandbox evidence')
  assert.match(closeBody, /classifyAgentError\(\s*raw,\s*earlyDeath/, 'fallback does not classify via classifyAgentError(raw, earlyDeath)')
  assert.match(closeBody, /mapSandboxError\(raw\)/, 'non-early-death branch not mapped through the sandbox copy')
  // existing exit behavior untouched: the exit path still settles aborted runs
  const exitBody = hostSrc.slice(exitIdx, hostSrc.indexOf("entry.rl.on('line'", exitIdx))
  assert.match(exitBody, /if \(c\.signal\.aborted\)/, 'exit path aborted branch changed')
  assert.match(exitBody, /disposeEntry\(sessionId, true, 'child-exit', entry\)/, 'exit path dispose changed')
})

console.log(failures === 0 ? '\nPASSED' : `\n${failures} failed`)
if (failures) process.exit(1)