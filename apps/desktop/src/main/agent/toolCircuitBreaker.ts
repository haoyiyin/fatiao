/**
 * P0.2: same-failure circuit breaker for tools.
 *
 * Two rails, both scoped to sessionId|runId|toolName:
 *   exact  sessionId|runId|tool|a=<argsKey>|<fingerprint>  → 3 strikes: the SAME call failing the same way
 *   broad  sessionId|runId|tool|a=*|<fingerprint>          → 6 strikes: any args (loop / argument-fishing rail)
 *
 * Why args-aware: the rail used to ignore arguments, so once it opened a CORRECTED retry was refused too.
 * Measured: a deck wrote its three previews outside the session jail (3 × jail miss), and the breaker then
 * also blocked `preview/style-a.html` and `deck.html` — both valid — so the deck never reached the chat.
 * Changing the arguments is a new attempt; hammering the same arguments is still stopped.
 * Success (or a different error) leaves the counter alone; clearRun() drops it at run end.
 */
import { createHash } from 'node:crypto'

const CIRCUIT_THRESHOLD = 3
const BROAD_THRESHOLD = 6

const counts = new Map<string, number>()

/** Normalize error messages: strip UUIDs, hex hashes, long numbers, collapse whitespace. */
export function fingerprint(msg: string): string {
  return msg
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/[0-9a-f]{32,}/gi, '<HASH>')
    .replace(/\d{8,}/g, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Stable identity for one call's arguments (order-insensitive at the top level).
 * Absent/undefined args (or a payload too big to inline) collapse to a hash / '*'.
 */
export function argsKeyOf(args: unknown): string {
  if (args == null || typeof args !== 'object') return '*'
  try {
    const entries = Object.entries(args as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => {
        let s: string
        try {
          s = JSON.stringify(v)
        } catch {
          s = String(v)
        }
        return `${k}=${s}`
      })
      .join('&')
    return entries.length > 300 ? createHash('sha1').update(entries).digest('hex').slice(0, 16) : entries
  } catch {
    return '*'
  }
}

function makeKey(sessionId: string, runId: string, toolName: string, argsKey: string, fp: string): string {
  return `${sessionId}|${runId}|${toolName}|a=${argsKey}|${fp}`
}

function broadKey(sessionId: string, runId: string, toolName: string, fp: string): string {
  return `${sessionId}|${runId}|${toolName}|a=*|${fp}`
}

function prefixFor(sessionId: string, runId: string, toolName: string): string {
  return `${sessionId}|${runId}|${toolName}|`
}

/**
 * Check whether the circuit is open for this tool+run+args.
 * Called BEFORE invoking the tool.
 */
export function checkCircuit(
  sessionId: string,
  runId: string,
  toolName: string,
  argsKey: string = '*',
): { allowed: boolean; message?: string } {
  const prefix = prefixFor(sessionId, runId, toolName)
  const exactPrefix = `${prefix}a=${argsKey}|`
  for (const [key, count] of counts) {
    if (!key.startsWith(prefix)) continue
    const isBroad = key.includes('|a=*|')
    const isExactSameArgs = argsKey !== '*' && !isBroad && key.startsWith(exactPrefix)
    if (!isBroad && !isExactSameArgs) continue
    // Legacy path: a caller that cannot describe its arguments (argsKey '*') keeps the original
    // 3-strike behaviour; with real args the broad rail is the wider safety net (6).
    const limit = isBroad ? (argsKey === '*' ? CIRCUIT_THRESHOLD : BROAD_THRESHOLD) : CIRCUIT_THRESHOLD
    if (count >= limit) {
      const fp = key.slice(key.lastIndexOf('|') + 1)
      return {
        allowed: false,
        message:
          (isBroad
            ? `CIRCUIT_OPEN: ${toolName} failed ${BROAD_THRESHOLD}x with the same error across different arguments. `
            : `CIRCUIT_OPEN: ${toolName} failed ${CIRCUIT_THRESHOLD}x with the SAME arguments. `) +
          `Do NOT retry that call. A retry with different arguments is allowed, and so is fixing the cause first ` +
          `(the error text names it: copy the file into the session cwd, create the missing dir, ...). ` +
          `Explain to user in their language; use plugin_ask_question if a missing param would unblock; ` +
          `if capability missing, say so. (fingerprint: ${fp})`,
      }
    }
  }
  return { allowed: true }
}

/**
 * Record a tool result.
 * - On success: clear all fingerprints for this tool+run.
 * - On failure: increment the args-scoped counter and the args-blind rail for that fingerprint.
 */
export function recordResult(
  sessionId: string,
  runId: string,
  toolName: string,
  ok: boolean,
  errMsg?: string,
  argsKey: string = '*',
): void {
  const prefix = prefixFor(sessionId, runId, toolName)

  // Success clears all fingerprints for this tool+run.
  if (ok) {
    for (const key of [...counts.keys()]) {
      if (key.startsWith(prefix)) counts.delete(key)
    }
    return
  }

  // Failure: increment the specific fingerprints.
  if (errMsg) {
    const fp = fingerprint(errMsg)
    const keys = [broadKey(sessionId, runId, toolName, fp)]
    if (argsKey !== '*') keys.unshift(makeKey(sessionId, runId, toolName, argsKey, fp))
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1)
  }
}

/** Clear all state for a run. Call on run end (TTL by runId). */
export function clearRun(sessionId: string, runId: string): void {
  const prefix = `${sessionId}|${runId}|`
  for (const key of [...counts.keys()]) {
    if (key.startsWith(prefix)) counts.delete(key)
  }
}

// ── exposed for self-check only ──

export function _resetAll(): void {
  counts.clear()
}
