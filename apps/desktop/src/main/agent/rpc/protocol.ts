// pi rpc-entry JSONL protocol (Phase 2b: RpcClient@0.84.2).
// Framing is now owned by RpcClient (serializeJsonLine / attachJsonlLineReader);
// this module is legacy-only (runViaRpcLegacy fallback). Keep for fallback + probe.
//
// Observed behavior on pi 0.80.10 AND 0.84.2 (probe: rpc/__probe__/rpcProbe.mjs):
// - No `ready` frame, no negotiate_protocol, no maxFrameBytes announcement.
// - Command/response JSONL only:
//     stdin:  { type: <command>, id?, ...args }
//     stdout: { id, type: 'response', command, success, data? } on success
//             { id, type: 'response', command, success: false, error } on failure
//     plus streamed AgentSessionEvent frames (any frame whose type !== 'response').
// - Liveness = { type: 'get_state', id } round-trip; response data carries
//   model / sessionFile / sessionId etc.
//
// Future pi versions may add ready / negotiate_protocol / maxFrameBytes —
// extend this file when pi upgrades; rpcHost must not assume a handshake.
//
// Framing is LF-only. Do NOT use node:readline for this stream: readline
// splits on U+2028 / U+2029, which can appear inside JSON strings and would
// corrupt frames. Scan for '\n' manually (see rpcProbe.mjs makeLineReader).

export const LF = '\n'

/**
 * pi 0.80.x announces no max frame size. Placeholder for the future
 * negotiate/maxFrameBytes handshake — DO NOT enforce in rpcHost today.
 */
export const MAX_LINE_BYTES = 0

export type RpcRequest = { type: string; id?: string; [k: string]: unknown }

export type RpcResponse = {
  id?: string
  type: 'response'
  command: string
  success: boolean
  data?: unknown
  error?: string
}

/** Streamed AgentSessionEvent — any frame whose type is not 'response'. */
export type RpcEvent = { type: string; [k: string]: unknown }

export type GetStateData = {
  model: { id: string; name: string; api: string; provider: string }
  sessionFile: string
  sessionId: string
  [k: string]: unknown
}

/** Serialize one frame as a single LF-terminated JSON line. */
export function encodeLine(obj: unknown): string {
  return JSON.stringify(obj) + LF
}

/** Parse one frame line. Returns null for blank or invalid lines. */
export function parseLine(line: string): unknown {
  const t = line.trim()
  if (!t) return null
  try {
    return JSON.parse(t) as unknown
  } catch {
    return null
  }
}

export function isResponse(obj: unknown): obj is RpcResponse {
  if (typeof obj !== 'object' || obj === null) return false
  return (obj as Record<string, unknown>).type === 'response'
}

export function isGetStateResponse(resp: RpcResponse): boolean {
  return resp.command === 'get_state' && resp.success
}
