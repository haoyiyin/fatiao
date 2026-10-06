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

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..', '..', '..', '..', '..')
const I18N = join(REPO, 'apps/desktop/src/renderer/src/i18n/i18n.ts')
const BRIDGE = join(REPO, 'apps/desktop/src/renderer/src/hooks/useAgentBridge.ts')
const WORKER_HOST = join(HERE, 'workerHost.ts')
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

console.log(failures === 0 ? '\nPASSED' : `\n${failures} failed`)
if (failures) process.exit(1)
