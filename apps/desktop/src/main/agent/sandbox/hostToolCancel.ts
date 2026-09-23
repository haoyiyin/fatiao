// hostToolCancel — main-process registry of in-flight bridged host tool calls.
//
// `handleHostToolCall` (hostRunner) registers one AbortController per call so
// the worker can cancel a single tool on timeout: the `tool_cancel` JSONL frame
// reaches workerHost → `cancelHostToolCall(callId)`.
//
// The SAME registry is what makes Stop / drain kill a host tool that is still
// executing here (web.search, artifact import, …): `cancelHostToolCallsForRun`
// aborts every controller of a (sessionId, runId), so the bridge settles the
// call as cancelled instead of waiting for a dead run's tool to finish.
//
// Kept dependency-light on purpose (importJobRegistry + agentDiag only): it is
// the unit-test seam the toolCancel selfcheck imports with plain node, so the
// real run-scoped cancel behavior is exercised without Electron.
import { cancelImportJob as cancelImportJobById } from './importJobRegistry'
import { appendDiag } from '../agentDiag'

type HostToolControl = {
  controller: AbortController
  sessionId: string
  runId: string
}

const hostToolControllers = new Map<string, HostToolControl>()

/** Rollback switch shared with the worker-side cancel (FATIAO_TOOL_CANCEL=0). */
export function isHostToolCancelEnabled(): boolean {
  return process.env['FATIAO_TOOL_CANCEL'] !== '0'
}

/**
 * Settles when EITHER the tool result or the abort signal wins. A bridged tool
 * whose executor ignores ctx.signal (a pack fetch, a slow python child) would
 * otherwise keep the host call pending until it finished on its own, long after
 * the run was dead — the result gets discarded either way, so settle now and
 * let the worker/running side unwind on its own timeout.
 */
export function abortable<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('tool cancelled'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error('tool cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

/** HandleHostToolCall registers here; the finally block unregisters. */
export function trackHostToolController(
  callId: string,
  sessionId: string,
  runId: string,
  controller: AbortController,
): void {
  hostToolControllers.set(callId, { controller, sessionId, runId })
}

export function untrackHostToolController(callId: string): void {
  hostToolControllers.delete(callId)
}

function diagToolCancel(entry: Record<string, unknown>): void {
  try {
    const dr = process.env['FATIAO_DATA_ROOT'] ?? ''
    if (dr) appendDiag(dr, { phase: 'sandbox.tool_cancel', ...entry })
  } catch {
    /* fail-open */
  }
}

/** Single-call cancel (worker tool_cancel frame / timeout). */
export function cancelHostToolCall(callId: string): boolean {
  try {
    if (cancelImportJobById(callId)) return true
  } catch {
    /* fail-open */
  }
  if (!isHostToolCancelEnabled()) {
    diagToolCancel({ event: 'tool_cancel', callId: callId.slice(0, 8), ok: false, reason: 'disabled' })
    return false
  }
  const c = hostToolControllers.get(callId)
  if (!c) {
    diagToolCancel({ event: 'tool_cancel', callId: callId.slice(0, 8), ok: false, reason: 'not_found' })
    return false
  }
  try {
    c.controller.abort()
  } catch {
    /* ignore */
  }
  diagToolCancel({ event: 'tool_cancel', callId: callId.slice(0, 8), ok: true })
  return true
}

/**
 * Run teardown: abort every in-flight bridged call of this (sessionId, runId).
 * Called on Stop (abort) and on forced teardown (session delete / worker
 * dispose) — the run is dead, so its tools must settle cancelled and no late
 * result may be delivered.
 */
export function cancelHostToolCallsForRun(sessionId: string, runId: string): number {
  if (!isHostToolCancelEnabled()) return 0
  let cancelled = 0
  for (const c of hostToolControllers.values()) {
    if (c.sessionId !== sessionId || c.runId !== runId) continue
    if (c.controller.signal.aborted) continue
    try {
      c.controller.abort()
      cancelled += 1
    } catch {
      /* ignore */
    }
  }
  if (cancelled > 0) {
    diagToolCancel({ event: 'tool_cancel_run', sessionId, runId, cancelled })
  }
  return cancelled
}
