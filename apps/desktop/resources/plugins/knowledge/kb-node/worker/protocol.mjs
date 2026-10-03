// kb-node/worker/protocol.mjs — JSON-Lines RPC shape for the KB worker child.
//
// The KB runtime (ONNX + parse + store) runs in a dedicated child process so a
// heavy ingest can never stall the parent's event loop (see the plan
// docs/analysis/kb-offthread-runtime-plan.md §D2/§D4). Everything on stdio is one
// JSON object per line:
//
//   parent → child  { id, method, params }
//   child  → parent { id, ok:true, value } | { id, ok:false, error:{ message, code } }
//   child  → parent { event:'ready'|'progress'|'log'|'fatal', … }   (no id)
//
// Plain node, zero dependencies. Both sides share this module so the framing can
// only drift in one place.

/** Stable code when the child is gone; every in-flight request rejects with it. */
export const WORKER_EXIT = 'E_KB_WORKER_EXIT'
/** Stable code for a malformed/unknown request inside the child. */
export const WORKER_BAD_REQUEST = 'E_KB_WORKER_BAD_REQUEST'

/** Child → parent event names. */
export const EVENTS = Object.freeze({
  READY: 'ready',
  PROGRESS: 'progress',
  LOG: 'log',
  FATAL: 'fatal',
})

/** Methods the child answers (kept next to the wire shape for the source guard). */
export const METHODS = Object.freeze([
  'list', 'get', 'create', 'rename', 'remove',
  'addFile', 'updateFile', 'removeFile', 'files', 'isIngested', 'nameMap', 'needsReimport',
  'ingest', 'cancelFile', 'cancelKb', 'getJob', 'counts',
  'ask', 'ensureReady', 'status', 'stats', 'migrate', 'dispose',
])

/** One message → one newline-terminated line. */
export function encodeMessage(message) {
  return JSON.stringify(message) + '\n'
}

/** Split a utf8 stream into whole lines. One instance per child (its buffer must
 * not survive a restart, or a half-written reply would corrupt the next child). */
export class LineDecoder {
  constructor() {
    this._buf = ''
  }

  /** @param {string} chunk @returns {string[]} whole lines, newline stripped */
  push(chunk) {
    this._buf += chunk
    const lines = []
    let idx
    while ((idx = this._buf.indexOf('\n')) >= 0) {
      const line = this._buf.slice(0, idx)
      this._buf = this._buf.slice(idx + 1)
      if (line.trim()) lines.push(line)
    }
    return lines
  }

  /** Flush an unterminated trailing line (child exited mid-write). */
  flush() {
    const rest = this._buf.trim()
    this._buf = ''
    return rest ? [rest] : []
  }
}

export function parseMessage(line) {
  return JSON.parse(line)
}

/** Build an Error from an { message, code } payload (or any throw). */
export function makeRpcError(payload, fallbackCode) {
  const message = payload && payload.message ? payload.message : String(payload ?? '知识库工作进程失败')
  const code = (payload && (payload.code || payload.fatiaoCode)) || fallbackCode || undefined
  const err = new Error(message)
  if (code) err.code = code
  return err
}

/** Serialize any throw into the wire error shape. */
export function errorPayload(err, fallbackCode) {
  const message = err && err.message ? err.message : String(err ?? '')
  const code = (err && (err.code || err.fatiaoCode)) || fallbackCode || undefined
  return code ? { message, code } : { message }
}

/** Drop the `event` discriminator so a progress payload keeps the frozen shape. */
export function stripEvent(msg) {
  const { event, ...rest } = msg
  return rest
}
