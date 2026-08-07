/**
 * codeNodeHost — main-process side of the code-node execution boundary.
 *
 * Spawns a sandboxed child process running codeNodeWorker.js via the existing
 * spawnSandboxedWorker + resolveWorkerScriptPath machinery, sends an `exec`
 * NDJSON message on stdin, and resolves the returned `code_result`.
 *
 * Exports `execCodeNode(code, params, signal)` matching the runner's expected
 * signature: (code: string, params: unknown, signal: AbortSignal) => Promise<Observation>.
 */

import { randomUUID } from 'crypto'
import * as readline from 'readline'
import { join } from 'path'
import { homedir } from 'os'
import type { Observation } from '../../tools/types'
import { spawnSandboxedWorker, resolveWorkerScriptPath } from '../../agent/sandbox/spawnSandboxedWorker'
import { getMainSettings } from '../../settings/store'

/** Settings dataRoot may be uninitialized in e2e/legacy contexts — default locked. */
function sandboxNetworkSetting(): 'locked' | 'open' {
  try {
    return getMainSettings().sandboxNetwork ?? 'locked'
  } catch {
    return 'locked'
  }
}

/** Safe-read sandboxHardening; defaults to hardened ('1'). */
function sandboxHardeningSetting(): string {
  try {
    return getMainSettings().sandboxHardening !== false ? '1' : '0'
  } catch {
    return '1'
  }
}
import { appendDiag } from '../../agent/agentDiag'

// ── Host-side hard timeout ──────────────────────────────────────────────
// Worker has a 30 s AbortSignal timeout, but sync infinite loops block the
// worker event loop → the worker-side setTimeout never fires.  Host event
// loop is unaffected, so this 35 s kill timer guarantees the child exits.
const HOST_HARD_TIMEOUT_MS = 35_000

// ── Line / stdout caps ────────────────────────────────────────────────────
// Forged giant stdout can OOM the host process.  readline buffers the whole
// line before emitting 'line', so we also install a raw-byte watchdog that
// checks per-line and cumulative byte limits on the bare data events.
const MAX_LINE_BYTES = 1_048_576 // 1 MiB per line
const MAX_TOTAL_STDOUT_BYTES = 8_388_608 // 8 MiB cumulative

// ── resolve dataRoot ────────────────────────────────────────────────────

function resolveDataRoot(): string {
  const env = process.env['FATIAO_DATA_ROOT']
  if (env) return env
  if (process.platform === 'win32') {
    return join(process.env['APPDATA'] || join(homedir(), 'AppData', 'Roaming'), 'Fatiao')
  }
  return join(homedir(), '.fatiao')
}

// ── execCodeNode ────────────────────────────────────────────────────────

export async function execCodeNode(
  code: string,
  params: unknown,
  signal: AbortSignal,
): Promise<Observation> {
  const dr = resolveDataRoot()
  const runId = `cn_${Date.now()}_${randomUUID()}`

  // ── 1. Resolve worker path ───────────────────────────────────────────
  let workerPath: string
  try {
    workerPath = resolveWorkerScriptPath('codeNodeWorker.js')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, message: `codeNodeWorker not found: ${message}` }
  }

  // ── 2. Spawn sandboxed child ─────────────────────────────────────────
  const spawned = spawnSandboxedWorker({
    workerPath,
    envExtra: {
      ELECTRON_RUN_AS_NODE: '1',
      FATIAO_DATA_ROOT: dr,
      FATIAO_SANDBOX_NETWORK: sandboxNetworkSetting(),
      FATIAO_SANDBOX_HARDENING: sandboxHardeningSetting(),
    },
    runId,
  })

  if (!spawned.ok) {
    return { ok: false, message: `Failed to spawn codeNodeWorker: ${spawned.message}` }
  }

  const { child, cleanup: spawnCleanup } = spawned

  // ── 4. stderr passthrough ────────────────────────────────────────────
  if (child.stderr) {
    child.stderr.on('error', () => { /* pipe closed */ })
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(`[codeNodeWorker] ${chunk.toString('utf8')}`)
    })
  }
  child.stdout.on('error', () => { /* pipe closed */ })

  const rl = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  })
  rl.on('error', () => { /* closed during cleanup */ })

  return new Promise<Observation>((resolve) => {
    let settled = false
    let started = false
    let abortTimer: ReturnType<typeof setTimeout> | null = null

    // ── Raw-byte watchdog: intercept data BEFORE readline to enforce byte caps ──
    let currentLineBytes = 0
    let totalStdoutBytes = 0
    let watchdogFired = false

    child.stdout.on('data', (chunk: Buffer) => {
      if (watchdogFired || settled) return
      const len = chunk.length
      totalStdoutBytes += len

      if (totalStdoutBytes > MAX_TOTAL_STDOUT_BYTES) {
        watchdogFired = true
        try { child.kill() } catch { /* ignore */ }
        return
      }

      // Scan for newlines to approximate per-line byte count.
      // A single chunk without any newline grows the current line.
      let lastNewline = -1
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] === 0x0a) { // LF
          currentLineBytes = 0
          lastNewline = i
        }
      }
      currentLineBytes += (chunk.length - lastNewline - 1)

      if (currentLineBytes > MAX_LINE_BYTES) {
        watchdogFired = true
        try { child.kill() } catch { /* ignore */ }
      }
    })

    // ── Host-side hard timeout ─────────────────────────────────────────
    // Arms at spawn time; cleared on valid code_result.  The host event
    // loop is never blocked by worker sync code, so this WILL fire.
    const hostTimeout: ReturnType<typeof setTimeout> = setTimeout(() => {
      if (settled) return
      appendDiag(dr, {
        phase: 'codeNode.hostTimeout',
        runId,
      })
      try { child.kill() } catch { /* ignore */ }
      // finalize handles settled guard
      finalize({ ok: false, message: '代码执行超时' })
    }, HOST_HARD_TIMEOUT_MS)

    const cleanup = (): void => {
      if (abortTimer) {
        clearTimeout(abortTimer)
        abortTimer = null
      }
      clearTimeout(hostTimeout)
      try { rl.close() } catch { /* ignore */ }
      spawnCleanup()
    }

    const finalize = (result: Observation): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      cleanup()
      resolve(result)
    }

    const onAbort = (): void => {
      // Kill child immediately — code node has no graceful abort
      if (!child.exited()) {
        child.kill()
      }
    }

    if (signal.aborted) {
      onAbort()
      finalize({ ok: false, message: 'Code node execution aborted' })
      return
    }

    signal.addEventListener('abort', onAbort, { once: true })

    // ── 4. Child error ─────────────────────────────────────────────────
    child.onError((err) => {
      appendDiag(dr, {
        phase: 'codeNode.error',
        failRank: 6,
        message: err.message,
        settled,
      })
      if (settled) return
      finalize({ ok: false, message: `codeNodeWorker error: ${err.message}` })
    })

    // ── 5. Child exit without code_result ──────────────────────────────
    child.onExit((code, sig) => {
      appendDiag(dr, {
        phase: 'codeNode.exit',
        code,
        signal: sig ?? null,
        settled,
        aborted: signal.aborted,
      })
      if (settled) return
      if (signal.aborted) {
        finalize({ ok: false, message: 'Code node execution aborted' })
      } else if (watchdogFired) {
        finalize({
          ok: false,
          message: '代码输出超限',
        })
      } else {
        finalize({
          ok: false,
          message: `codeNodeWorker exited with code ${code}${sig ? ` (${sig})` : ''} without result`,
        })
      }
    })

    // ── 7. Line protocol ───────────────────────────────────────────────
    rl.on('line', (line: string) => {
      if (settled) return

      // ── Byte-cap line check (readline already buffered the whole line) ──
      // The watchdog above SHOULD have killed the child before this point,
      // but this is a second-chance guard in case the raw-byte scan misses.
      if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) return

      let msg: { type?: string; runId?: string; ok?: boolean; value?: unknown; message?: string }
      try {
        msg = JSON.parse(line.trim())
      } catch {
        return
      }

      if (!msg || typeof msg !== 'object' || !msg.type) return

      if (msg.type === 'ready') {
        if (started) return
        started = true
        const execMsg = JSON.stringify({ type: 'exec', runId, code, params }) + '\n'
        child.stdin.write(execMsg)
        return
      }

      if (msg.type === 'code_result') {
        // ── Validate runId: reject forged messages ─────────────────────
        if (msg.runId !== runId) return

        if (!msg.ok) {
          finalize({ ok: false, message: msg.message ?? 'Code execution failed' })
        } else {
          finalize({ ok: true, value: msg.value })
        }
        // ── Kill worker after first valid result to prevent double-result ──
        try { child.kill() } catch { /* ignore */ }
        return
      }
    })
  })
}
