// workerPackPi — worker-side plumbing for PORT B (pack-owned pi extensions).
//
// The worker hosts pi too (it calls createAgentSession in-process), so a pack's
// extension.js runs inside the sandboxed worker as well. It needs the same
// two ports the host offers, only sourced differently:
//
//   require(id)  → makeWorkerPackRequire (bundles-relative, allowlist mirror)
//   hostCall()   → the generic JSONL `host_call` frame (agentWorker owns the
//                  stdout writer; this module only correlates replies)
//
// Replies arrive as `host_call_result` frames. The agentWorker readline loop
// feeds them to resolveWorkerHostCall; there is NO transport in this module so
// it stays testable and importable without the worker globals.

import { randomUUID } from 'node:crypto'
import { makeWorkerPackRequire } from '../../pluginHost/packPiRequire'

type Pending = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  slug: string
}

const pending = new Map<string, Pending>()

// Worker→host HITL ask frames (ask_user_raise) use their own pending table so
// they never collide with pack host_call requestIds.
type PendingAsk = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout> | null
}
const pendingAsk = new Map<string, PendingAsk>()

/** Emit a worker→host frame. Installed by agentWorker (owns stdout). */
let sendFrame: ((msg: unknown) => void) | null = null

/** Bounded wait: a dead/non-responsive host must not wedge the pack forever. */
const HOST_CALL_TIMEOUT_MS = 60_000

/**
 * HITL (the ask_question worker→host frame) awaits a HUMAN, not the host: 60 s is far below the time a
 * user takes to answer, and HEAD allowed 600 s for the ask tool. The ask call
 * opts into this budget explicitly (FIX 4) — never raise the generic default.
 */
export const HOST_CALL_ASK_TIMEOUT_MS = 600_000

/**
 * Long-horizon LLM passes a worker pack can trigger through hostCall
 * (`completeOnce` for the memory learn loop, `refineOnce` for auto-refine).
 * These are not "stuck host" cases — the host is actively running a model — so
 * they share the 600 s ask budget instead of the generic 60 s ceiling (a slow
 * model otherwise made pack-side learning silently degrade).
 */
export const HOST_CALL_LLM_TIMEOUT_MS = 600_000

/**
 * Per-service worker host-call budgets (ms). The loader hands a pack a 2-arg
 * hostCall, so a pack cannot pass a timeout itself; this table opts the
 * long-horizon services in. Everything else keeps HOST_CALL_TIMEOUT_MS.
 * Intentionally mutable: the selfcheck temporarily shrinks an entry to prove
 * that `makeWorkerHostCall` actually consults the map.
 */
export const HOST_CALL_SERVICE_TIMEOUT_MS: Record<string, number> = {
  completeOnce: HOST_CALL_LLM_TIMEOUT_MS,
  refineOnce: HOST_CALL_LLM_TIMEOUT_MS,
}

/** Explicit per-call override > per-service budget > generic default. */
export function workerHostCallBudgetMs(name: string, timeoutMs?: number): number {
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) return timeoutMs
  return HOST_CALL_SERVICE_TIMEOUT_MS[name] ?? HOST_CALL_TIMEOUT_MS
}

export function setWorkerHostCallSender(sender: ((msg: unknown) => void) | null): void {
  sendFrame = sender
}

/**
 * Rejects every in-flight host call (worker shutdown / run teardown). Called so a
 * pack awaiting a reply cannot leak a resolved-forever promise across runs.
 */
export function rejectAllWorkerHostCalls(reason: string): void {
  for (const [, p] of pending) {
    if (p.timer) clearTimeout(p.timer)
    p.reject(new Error(reason))
  }
  pending.clear()
  for (const [, p] of pendingAsk) {
    if (p.timer) clearTimeout(p.timer)
    p.reject(new Error(reason))
  }
  pendingAsk.clear()
}

/**
 * Builds the worker `hostCall(name, args, timeoutMs?)` for one pack slug. The
 * slug is baked into the frame so the host can bind it as the service caller.
 * `timeoutMs` is an OPT-IN per-call override (HITL needs minutes, not seconds);
 * it must be a positive finite number or the generic budget applies. Never
 * throws synchronously: a missing transport or a host denial resolves as a
 * rejection the caller may catch.
 */
export function makeWorkerHostCall(
  slug: string,
): (name: string, args: unknown, timeoutMs?: number) => Promise<unknown> {
  return (name: string, args: unknown, timeoutMs?: number) => {
    if (!sendFrame) return Promise.reject(new Error('[packPi] host bridge unavailable in worker'))
    const budget = workerHostCallBudgetMs(name, timeoutMs)
    const requestId = randomUUID()
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error(`[packPi ${slug}] hostCall '${name}' timed out after ${budget}ms`))
      }, budget)
      timer.unref?.()
      pending.set(requestId, { resolve, reject, timer, slug })
      try {
        sendFrame?.({ type: 'host_call', requestId, slug, name, args })
      } catch (err) {
        pending.delete(requestId)
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }
}

/** Read-only cache so the (rare) require path reuses one createRequire resolver. */
const requireCache = new Map<string, (id: string) => Promise<any>>()

export function workerPackRequire(slug: string): (id: string) => Promise<any> {
  let fn = requireCache.get(slug)
  if (!fn) {
    fn = makeWorkerPackRequire(slug)
    requireCache.set(slug, fn)
  }
  return fn
}

/**
 * Routes one `host_call_result` frame from the host to its waiting promise.
 * A stale/unknown requestId is ignored (late reply after rejectAll).
 */
export function resolveWorkerHostCall(msg: {
  requestId: string
  slug?: string
  ok: boolean
  value?: unknown
  error?: string
}): void {
  const p = pending.get(msg.requestId)
  if (!p) return
  pending.delete(msg.requestId)
  if (p.timer) clearTimeout(p.timer)
  if (msg.ok) p.resolve(msg.value)
  else p.reject(new Error(msg.error || `[packPi ${p.slug}] hostCall failed`))
}

/** Test/teardown helper: number of in-flight host calls. */
export function pendingWorkerHostCallCount(): number {
  return pending.size
}

/**
 * Sends the internal ask_user_raise HITL frame to the host and waits for the
 * host's ask_user_raise_result. The host owns the shared askUserUi pending
 * registry; the worker only forwards the payload and the long human-wait budget.
 */
export function askUserRaiseOnHost(
  payload: unknown,
  timeoutMs: number = HOST_CALL_ASK_TIMEOUT_MS,
): Promise<unknown> {
  if (!sendFrame) return Promise.reject(new Error('[sandbox.worker] ask host bridge unavailable'))
  const requestId = randomUUID()
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingAsk.delete(requestId)
      reject(new Error(`[sandbox.worker] ask_user_raise timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
    pendingAsk.set(requestId, { resolve, reject, timer })
    try {
      sendFrame?.({ type: 'ask_user_raise', requestId, payload })
    } catch (err) {
      pendingAsk.delete(requestId)
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

export function resolveWorkerAskUserRaise(msg: {
  requestId: string
  ok: boolean
  answer?: unknown
  error?: string
}): void {
  const p = pendingAsk.get(msg.requestId)
  if (!p) return
  pendingAsk.delete(msg.requestId)
  if (p.timer) clearTimeout(p.timer)
  if (msg.ok) p.resolve(msg.answer)
  else p.reject(new Error(msg.error || 'ask_user_raise failed'))
}

/** Test/teardown helper: number of in-flight ask_user_raise frames. */
export function pendingWorkerAskCount(): number {
  return pendingAsk.size
}
