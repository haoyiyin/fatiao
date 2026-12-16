/**
 * Message-annotation host service — the generic write port for plugins.
 *
 * Any enabled pack backend may call `host.call('annotateMessage', …)` (see
 * HOST_SERVICE_ALLOWLIST). The host validates the request, stamps the
 * loader-bound caller slug as `annotation.plugin`, and forwards it to the
 * renderer over the `message:annotation` channel. The renderer resolves the
 * target message (explicit id, runId + role, or "auto"), merges the annotation
 * onto it and persists it as a ui-event, so the annotation survives restarts
 * and is rendered by the generic chat annotation row.
 *
 * The host never interprets `annotation.kind`/`data` — the channel is
 * plugin-agnostic. Cosmetic UI data only: no host state is read or written
 * here, and a missing renderer window simply drops the delivery.
 *
 * Electron is required lazily so the selfcheck can drive the module with an
 * injected delivery.
 */
import { createRequire } from 'node:module'
import { normalizeMessageAnnotation, type MessageAnnotation } from '@fatiao/shared'

const _require = createRequire(import.meta.url)

export const MESSAGE_ANNOTATION_CHANNEL = 'message:annotation'

export interface MessageAnnotationPayload {
  sessionId: string
  /** Explicit target message id (wins over target/runId when present + valid). */
  messageId?: string
  /** Restrict resolution to this run's rows. */
  runId?: string
  /** Which row to attach to; default 'auto' (assistant of the run, else user). */
  target: 'user' | 'assistant' | 'auto'
  annotation: MessageAnnotation
  /** Correlates the renderer's ack with this delivery (stamped by the host). */
  ackId?: string
}

export type MessageAnnotationResult =
  | { ok: true; applied: boolean; reason?: string }
  | { ok: false; message: string }

/** How long the host waits for the renderer's applied/dropped ack. */
let ackTimeoutMs = 3000
/** Selfcheck knob: shorten the ack wait (production never calls this). */
export function setMessageAnnotationAckTimeout(ms: number): void {
  ackTimeoutMs = Math.max(1, ms | 0)
}

interface PendingAck {
  resolve: (v: { applied: boolean; reason?: string }) => void
  timer: NodeJS.Timeout
}
const pendingAcks = new Map<string, PendingAck>()
let ackSeq = 0

/**
 * Renderer ack (`message:annotation:ack`) → resolve the waiting host call.
 * Unknown/duplicate ids are ignored (idempotent); returns whether one matched.
 */
export function resolveMessageAnnotationAck(id: unknown, result: unknown): boolean {
  if (typeof id !== 'string' || !id) return false
  const entry = pendingAcks.get(id)
  if (!entry) return false
  clearTimeout(entry.timer)
  pendingAcks.delete(id)
  const r = (result && typeof result === 'object' ? result : {}) as {
    applied?: unknown
    reason?: unknown
  }
  entry.resolve({
    applied: r.applied === true,
    ...(typeof r.reason === 'string' && r.reason ? { reason: r.reason } : {}),
  })
  return true
}

/** Injected delivery (selfcheck / non-Electron contexts). Returns windows hit. */
type Delivery = (payload: MessageAnnotationPayload) => number
let delivery: Delivery | null = null

export function setMessageAnnotationDelivery(fn: Delivery | null): void {
  delivery = fn
}

/** Renderer URLs that belong to THIS app (never an external browser probe). */
const APP_WINDOW_URL_SCHEMES = ['file:', 'app:']
const APP_WINDOW_URL_HTTP_PREFIXES = ['http://localhost', 'http://127.0.0.1']

/** Mirror messageReactions' app-window filter so external probe windows are skipped. */
export function isAppRendererUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw === '') return false
  if (APP_WINDOW_URL_SCHEMES.some((scheme) => raw.startsWith(scheme))) return true
  if (!APP_WINDOW_URL_HTTP_PREFIXES.some((prefix) => raw.startsWith(prefix))) return false
  try {
    const { hostname } = new URL(raw)
    return hostname === 'localhost' || hostname === '127.0.0.1'
  } catch {
    return false
  }
}

function defaultDelivery(payload: MessageAnnotationPayload): number {
  try {
    const { BrowserWindow } = _require('electron') as typeof import('electron')
    let n = 0
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        if (w.isDestroyed()) continue
        if (!isAppRendererUrl(w.webContents.getURL())) continue
        w.webContents.send(MESSAGE_ANNOTATION_CHANNEL, payload)
        n++
      } catch {
        /* destroyed mid-flight */
      }
    }
    return n
  } catch {
    return 0
  }
}

const SESSION_ID_MAX = 128

function isSafeSessionId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= SESSION_ID_MAX &&
    !id.includes('..') &&
    !/[/\\]/.test(id)
  )
}

/**
 * Validate a raw annotateMessage request against the caller slug. Pure — the
 * selfcheck asserts every rejection path without touching Electron.
 */
export function buildMessageAnnotationPayload(
  raw: unknown,
  callerSlug: string | undefined,
):
  | { ok: true; payload: MessageAnnotationPayload }
  | { ok: false; message: string } {
  if (typeof callerSlug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(callerSlug)) {
    return { ok: false, message: 'annotateMessage requires a plugin caller' }
  }
  const a = (raw && typeof raw === 'object' ? raw : {}) as {
    sessionId?: unknown
    messageId?: unknown
    runId?: unknown
    target?: unknown
    annotation?: unknown
  }
  if (!isSafeSessionId(a.sessionId)) {
    return { ok: false, message: 'annotateMessage: invalid sessionId' }
  }
  const annotation = normalizeMessageAnnotation(a.annotation, callerSlug)
  if (!annotation) {
    return { ok: false, message: 'annotateMessage: invalid annotation' }
  }
  const target: MessageAnnotationPayload['target'] =
    a.target === 'user' || a.target === 'assistant' ? a.target : 'auto'
  const payload: MessageAnnotationPayload = { sessionId: a.sessionId, target, annotation }
  if (typeof a.messageId === 'string' && a.messageId.length > 0 && a.messageId.length <= 256) {
    payload.messageId = a.messageId
  }
  if (typeof a.runId === 'string' && a.runId.length > 0 && a.runId.length <= 256) {
    payload.runId = a.runId
  }
  return { ok: true, payload }
}

/** host.call('annotateMessage') entry point. Never throws. */
export async function annotateMessage(
  raw: unknown,
  callerSlug?: string,
): Promise<MessageAnnotationResult> {
  const built = buildMessageAnnotationPayload(raw, callerSlug)
  if (!built.ok) return built
  const ackId = `ann_${Date.now().toString(36)}_${++ackSeq}`
  built.payload.ackId = ackId
  // Wait for the renderer's ack so a pack can distinguish "applied" from a
  // silently dropped annotation (unknown session / no target row / no window).
  const waiter = new Promise<{ applied: boolean; reason?: string }>((resolve) => {
    const timer = setTimeout(() => {
      pendingAcks.delete(ackId)
      resolve({ applied: false, reason: 'timeout' })
    }, ackTimeoutMs)
    // Deliberately NOT unref'ed: the ack usually clears it within a tick, and a
    // bare selfcheck would exit (unsettled await) if the timeout handle were
    // unref'ed while it is the only pending work.
    pendingAcks.set(ackId, { resolve, timer })
  })
  let delivered = 0
  try {
    delivered = (delivery ?? defaultDelivery)(built.payload)
  } catch {
    delivered = 0
  }
  if (delivered === 0) {
    const entry = pendingAcks.get(ackId)
    if (entry) {
      clearTimeout(entry.timer)
      pendingAcks.delete(ackId)
    }
    return { ok: true, applied: false, reason: 'no-window' }
  }
  const acked = await waiter
  return { ok: true, applied: acked.applied, ...(acked.reason ? { reason: acked.reason } : {}) }
}
