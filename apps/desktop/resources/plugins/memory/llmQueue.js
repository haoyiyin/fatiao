// memory/llmQueue.js — in-pack serialisation for the host LLM port.
//
// The host caps in-flight single-shot LLM calls per pack
// (hostBridge.MAX_LLM_HOST_INFLIGHT_PER_PACK = 4) and rejects over-limit calls
// with a "[hostBridge] completeOnce busy: N LLM host call(s) already in flight
// for pack '<slug>' (limit 4); retry later" error. A run-end learn burst
// (review + flush + consolidate + the refineOnce seam) can exceed that, and the
// old code dropped each rejected call -> learning silently degraded.
//
// This module keeps the pack's own LLM calls SERIAL (concurrency 1, <= the host
// cap) so a legitimate burst is queued here instead of being rejected, and it
// retries a busy rejection once after a short delay. When the port is still busy
// after the retry the call fails with `isBusyAfterRetry(err) === true` so the
// caller can log a distinct "learn pass skipped" line instead of a generic
// failure.

const BUSY_RE = /busy/i

/** Delay before the single busy retry. Test seam via enqueueLlmCall opts. */
export const LLM_BUSY_RETRY_DELAY_MS = 500

/** Marker on the error thrown when the port was busy again after the retry. */
export const LLM_BUSY_AFTER_RETRY = 'LLM_BUSY_AFTER_RETRY'

/** True when an error is the host's per-pack "port busy" rejection. */
export function isBusyError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return BUSY_RE.test(msg)
}

/** True when enqueueLlmCall gave up after the busy retry. */
export function isBusyAfterRetry(err) {
  return !!err && (err.code === LLM_BUSY_AFTER_RETRY || err.name === 'LlmBusyAfterRetry')
}

function busyAfterRetryError(cause) {
  const err = new Error(
    `LLM host port busy after retry: ${cause instanceof Error ? cause.message : String(cause)}`,
  )
  err.code = LLM_BUSY_AFTER_RETRY
  err.name = 'LlmBusyAfterRetry'
  return err
}

function sleep(ms) {
  // Deliberately NOT unref'd: an unref'd timer lets a short-lived process exit
  // while a learn call is waiting to retry, silently dropping it.
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// One serial chain for the whole pack/module instance. `queued` is exposed for
// diagnostics/tests.
let chain = Promise.resolve()
let queued = 0

/** Calls queued behind the current one (0 when idle). */
export function llmQueueDepth() {
  return queued
}

/**
 * Queue one pack LLM call. Calls run strictly in enqueue order (concurrency 1).
 * A busy rejection is retried once after `retryDelayMs`; a second busy
 * rejection rejects with a marker error (`isBusyAfterRetry`). Any other error
 * propagates unchanged. The chain never stays rejected.
 */
export function enqueueLlmCall(fn, opts = {}) {
  const retryDelayMs = Number.isFinite(opts.retryDelayMs) ? opts.retryDelayMs : LLM_BUSY_RETRY_DELAY_MS
  const attempt = async () => {
    try {
      return await fn()
    } catch (err) {
      if (!isBusyError(err)) throw err
      await sleep(retryDelayMs)
      try {
        return await fn()
      } catch (err2) {
        if (isBusyError(err2)) throw busyAfterRetryError(err2)
        throw err2
      }
    }
  }
  queued++
  const run = chain.then(attempt, attempt)
  chain = run.then(
    () => undefined,
    () => undefined,
  )
  return run.finally(() => {
    queued--
  })
}
