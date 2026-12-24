// pairbind.js — the scan-to-bind (扫码绑定) state machine.
//
// Glue between pair.js (the protocol) and the pack's bot store: it owns the
// generation counter, the abort controller and the status snapshot, and calls
// `onBound(outcome)` to actually provision+connect the bot. No fs, no gateway,
// no module-level mutable state — one instance per register() load, created by
// backend.js.
//
// Why separate: backend.js is already long, and this state machine (superseded
// starts, cancel races, error mapping) is the exact part that keeps breaking in
// the WeChat channel's login flow — it deserves a module and its own selfcheck.

import { buildConnectUrl, createBindTask, generateBindKey, waitForBind } from './pair.js'
import { qrMatrixText } from '../qr.js'

/**
 * @param {object} opts
 * @param {() => number} [opts.pollMs]  current poll cadence (test seam in backend)
 * @param {number} [opts.ttlMs]
 * @param {(outcome:{appId:string,appSecret:string,userOpenid:string}, target:{botId:string}) => (object|Promise<object>)} opts.onBound
 *   provisions and connects the bot; its return value must carry `id`.
 *   `target.botId` is the shell the caller started this scan for (empty when
 *   the caller did not name one).
 * @param {() => void} [opts.onExpired]  the QR/device code expired (platform
 *   status EXPIRED or the local TTL); the channel rings `pair-expired` from it.
 */
export function createPairer({
  pollMs,
  ttlMs = 300_000,
  onBound,
  onExpired,
  onStateChange,
  onStatus,
  log = () => {},
  warn = () => {},
} = {}) {
  const cadence = typeof pollMs === 'function' ? pollMs : () => 2000
  let gen = 0
  let state = null
  let abort = null

  function set(patch) {
    state = { ...state, ...patch }
  }

  function snapshot() {
    if (!state) return { status: 'idle' }
    return {
      status: state.status,
      qr: state.status === 'pending' ? state.qr : null,
      expiresInMs: Math.max(0, (Number(state.expiresAt) || 0) - Date.now()),
      botId: state.botId || '',
      error: state.error || '',
    }
  }

  /** Aborts the in-flight flow and forgets the task (the key dies with it). */
  function stop() {
    gen++
    state = null
    if (abort) {
      try {
        abort.abort()
      } catch {
        /* already aborted */
      }
      abort = null
    }
  }

  function notifyState(task) {
    if (typeof onStateChange !== 'function') return
    try {
      onStateChange({ status: state?.status, botId: state?.botId || task?.targetBotId })
    } catch {
      /* diagnostics only */
    }
  }

  async function flow(ownGen, task, signal) {
    try {
      const outcome = await waitForBind({
        taskId: task.taskId,
        key: task.key,
        signal,
        pollMs: cadence(),
        // Protocol statuses are NONE/PENDING/COMPLETED/EXPIRED. Keep the
        // public state at 'pending' while waiting — only a confirmed bind
        // produces 'scanned' credentials.
        onStatus: (status) => {
          if (typeof onStatus === 'function') {
            try {
              onStatus(status, { botId: task.targetBotId })
            } catch {
              /* diagnostics only */
            }
          }
        },
      })
      if (ownGen !== gen) return
      if (outcome.outcome === 'expired') {
        set({ status: 'expired' })
        notifyState(task)
        if (typeof onExpired === 'function') {
          try {
            onExpired({ botId: task.targetBotId })
          } catch {
            /* diagnostics only */
          }
        }
        return
      }
      const bot = await onBound(outcome, { botId: task.targetBotId })
      if (ownGen !== gen) return
      set({ status: 'completed', botId: String(bot?.id || ''), qr: null })
      notifyState(task)
      log(`scan binding completed: ${bot?.id || ''}`)
    } catch (e) {
      if (ownGen !== gen) return
      if (e?.name === 'AbortError') return
      const message = e instanceof Error ? e.message : String(e)
      set({ status: 'error', error: message, qr: null })
      notifyState(task)
      warn(`scan binding failed: ${message}`)
    }
  }

  /** Creates a bind task + QR. A superseded call answers with the idle snapshot. */
  async function start(opts = {}) {
    stop()
    // Capture before any await: a second start() (or a cancel) bumps gen
    // synchronously and a late capture would adopt the new generation.
    const targetBotId = typeof opts?.botId === 'string' ? opts.botId : ''
    const ownGen = gen
    const key = generateBindKey()
    const { taskId } = await createBindTask({ key })
    if (ownGen !== gen) return snapshot()
    const ctrl = new AbortController()
    abort = ctrl
    const url = buildConnectUrl(taskId)
    set({
      taskId,
      url,
      qr: qrMatrixText(url),
      status: 'pending',
      startedAt: Date.now(),
      expiresAt: Date.now() + ttlMs,
    })
    void flow(ownGen, { taskId, key, targetBotId }, ctrl.signal)
    return { taskId, qr: state.qr, expiresInMs: ttlMs }
  }

  return {
    start,
    poll: snapshot,
    cancel: () => {
      stop()
      return { ok: true }
    },
    stop,
  }
}
