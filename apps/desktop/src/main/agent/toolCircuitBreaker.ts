/**
 * P0.2: same-failure circuit breaker for workflow tools.
 *
 * Key = sessionId|runId|toolName|fingerprint(errorMessage)
 * On 3 identical failures → circuit opens for that fingerprint.
 * Success or different error resets the counter.
 * State is in-memory; cleared per run via clearRun().
 */

const CIRCUIT_THRESHOLD = 3;

const counts = new Map<string, number>();

/** Normalize error messages: strip UUIDs, hex hashes, long numbers, collapse whitespace. */
export function fingerprint(msg: string): string {
  return msg
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/[0-9a-f]{32,}/gi, '<HASH>')
    .replace(/\d{8,}/g, '<NUM>')
    .replace(/\s+/g, ' ')
    .trim();
}

function makeKey(sessionId: string, runId: string, toolName: string, fp: string): string {
  return `${sessionId}|${runId}|${toolName}|${fp}`;
}

function prefixFor(sessionId: string, runId: string, toolName: string): string {
  return `${sessionId}|${runId}|${toolName}|`;
}

/**
 * Check whether the circuit is open for any fingerprint of this tool+run.
 * Called BEFORE invoking the tool — if any fingerprint has hit threshold, block.
 */
export function checkCircuit(
  sessionId: string,
  runId: string,
  toolName: string,
): { allowed: boolean; message?: string } {
  const prefix = prefixFor(sessionId, runId, toolName);
  for (const [key, count] of counts) {
    if (key.startsWith(prefix) && count >= CIRCUIT_THRESHOLD) {
      const fp = key.slice(prefix.length);
      return {
        allowed: false,
        message:
          `CIRCUIT_OPEN: same tool error ${CIRCUIT_THRESHOLD}×. ` +
          `Do NOT call ${toolName} again. ` +
          `Explain to user in their language; use ask_user_question if a missing param would unblock; ` +
          `if capability missing, say so. (fingerprint: ${fp})`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Record a tool result.
 * - On success: clear all fingerprints for this tool+run.
 * - On failure: increment counter for the specific fingerprint.
 */
export function recordResult(
  sessionId: string,
  runId: string,
  toolName: string,
  ok: boolean,
  errMsg?: string,
): void {
  const prefix = prefixFor(sessionId, runId, toolName);

  // Success clears all fingerprints for this tool+run.
  if (ok) {
    for (const key of [...counts.keys()]) {
      if (key.startsWith(prefix)) counts.delete(key);
    }
    return;
  }

  // Failure: increment specific fingerprint.
  if (errMsg) {
    const fp = fingerprint(errMsg);
    const key = makeKey(sessionId, runId, toolName, fp);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
}

/** Clear all state for a run. Call on run end (TTL by runId). */
export function clearRun(sessionId: string, runId: string): void {
  const prefix = `${sessionId}|${runId}|`;
  for (const key of [...counts.keys()]) {
    if (key.startsWith(prefix)) counts.delete(key);
  }
}

// ── exposed for self-check only ──

export function _resetAll(): void {
  counts.clear();
}
