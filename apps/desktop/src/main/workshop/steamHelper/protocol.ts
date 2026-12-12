/**
 * JSONL line-delimited RPC framing for the x64 Steam helper child process.
 *
 * The helper runs as a separate x64 Electron process (ELECTRON_RUN_AS_NODE=1,
 * pure Node mode) so steamworks.js (win32-x64 only) can load the native
 * steam_api64.dll. Framing is dead-simple newline-delimited JSON on
 * stdin/stdout: one frame per line, parsed independently so a single bad
 * line never wedges the stream.
 */

export interface SteamHelperRequest {
  id: number
  method: string
  params?: unknown
}

export interface SteamHelperResponseOk {
  id: number
  ok: true
  result: unknown
}

export interface SteamHelperResponseErr {
  id: number
  ok: false
  error: { code: string; message: string }
}

export interface SteamHelperReady {
  type: 'ready'
}

export interface SteamHelperFatal {
  type: 'fatal'
  code: string
  message: string
}

/**
 * Unsolicited helper → host event (never tied to a request id). MicroTxn
 * authorization responses arrive this way because Steam delivers the callback
 * asynchronously, long after the `subscribeMicroTxn` RPC returned.
 */
export interface SteamHelperEvent {
  type: 'event'
  event: string
  payload: unknown
}

export type SteamHelperFrame =
  | SteamHelperRequest
  | SteamHelperResponseOk
  | SteamHelperResponseErr
  | SteamHelperReady
  | SteamHelperFatal
  | SteamHelperEvent

/**
 * Steamworks.js returns BigInt ids (publishedFileId, itemId). JSON has no
 * BigInt, so we mark them on the wire as `{"$bigint":"<decimal>"}` and
 * revive them on read. Both directions (host→child request, child→host
 * response) flow through writeFrame/readLoop, so this keeps ids as real
 * BigInt on both ends of the RPC — no manual string conversion at call sites.
 */
export const BIGINT_TAG = '$bigint'

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? { [BIGINT_TAG]: value.toString() } : value
}

function bigintReviver(_key: string, value: unknown): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)[BIGINT_TAG] === 'string' &&
    Object.keys(value as Record<string, unknown>).length === 1
  ) {
    return BigInt((value as Record<string, unknown>)[BIGINT_TAG] as string)
  }
  return value
}

export function isRequest(frame: SteamHelperFrame): frame is SteamHelperRequest {
  return typeof (frame as SteamHelperRequest).id === 'number' &&
    typeof (frame as SteamHelperRequest).method === 'string'
}

export function isReady(frame: SteamHelperFrame): frame is SteamHelperReady {
  return (frame as SteamHelperReady).type === 'ready'
}

export function isFatal(frame: SteamHelperFrame): frame is SteamHelperFatal {
  return (frame as SteamHelperFatal).type === 'fatal'
}

export function isEvent(frame: SteamHelperFrame): frame is SteamHelperEvent {
  return (
    (frame as SteamHelperEvent).type === 'event' &&
    typeof (frame as SteamHelperEvent).event === 'string'
  )
}

/**
 * Read newline-delimited JSON frames from a readable stream, invoking onFrame
 * for each successfully parsed line. A malformed line is logged and skipped;
 * one bad line must never break the rest of the stream.
 */
export function readLoop(
  readable: NodeJS.ReadableStream,
  onFrame: (frame: SteamHelperFrame) => void
): void {
  let buffer = ''
  readable.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString()
    let nl: number
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const raw = buffer.slice(0, nl)
      buffer = buffer.slice(nl + 1)
      const trimmed = raw.trim()
      if (!trimmed) continue
      try {
        onFrame(JSON.parse(trimmed, bigintReviver) as SteamHelperFrame)
      } catch (err) {
        console.error(`[steamHelper] bad JSON line: ${trimmed} — ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  })
}

/**
 * Write one JSONL frame. JSON.stringify is wrapped in try/catch (a circular
 * or non-serializable result must not crash the stream) and the write is
 * callback-safe so callers can use it from async handlers without juggling
 * writable's write() return value.
 */
export function writeFrame(writable: NodeJS.WritableStream, obj: SteamHelperFrame): void {
  let line: string
  try {
    line = JSON.stringify(obj, bigintReplacer)
  } catch (err) {
    line = JSON.stringify({
      type: 'fatal',
      code: 'E_STEAM_HELPER_SERIALIZE',
      message: err instanceof Error ? err.message : String(err)
    })
  }
  writable.write(line + '\n', (err) => {
    if (err) console.error(`[steamHelper] write failed: ${err.message}`)
  })
}
