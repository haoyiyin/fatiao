/**
 * Pure helpers for the sandbox worker's diagnostic mirror (issue #89).
 *
 * The worker forwards diag rows to `<dataRoot>/logs/agent-diag.jsonl`. Under the
 * Low-integrity sandbox token that append is DENIED (EPERM on `open`), and the
 * old `catch {}` swallowed it — the diag file then held only host rows and looked
 * like "the worker did nothing". These helpers let the worker fall back to stderr,
 * which the host relays into dev.log (`[agentWorker] …`), while degrading only
 * ONCE per process. No electron/pi deps: importable from a pure-node selfcheck.
 */

/** Prefix for a diag line mirrored to stderr (the host adds its own tag). */
export const DIAG_STDERR_PREFIX = '[agentWorker] [diag] '

/**
 * Should a FAILED file append be mirrored to stderr? Yes once — the first
 * failure arms the process-wide fallback; later calls short-circuit to stderr
 * without re-tripping this predicate, so the "write denied" transition is
 * complained about exactly once.
 */
export function shouldMirrorDiagToStderr(fileWriteFailed: boolean, alreadyMirroring: boolean): boolean {
  return fileWriteFailed && !alreadyMirroring
}

/** Format a diag entry for the stderr mirror (same JSON as the file line). */
export function mirrorDiagLine(entry: Record<string, unknown>): string {
  return `${DIAG_STDERR_PREFIX}${JSON.stringify(entry)}`
}
