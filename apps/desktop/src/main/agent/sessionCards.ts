// Slice 5 — top-level session-cwd files created by write become artifact
// cards via a fake `artifact.create` tool_end (mapped AgentEvent shape, so the
// agentIpc kind+sessionId+runId filter accepts it). Shared by the inproc parent
// (runPiGoal) and the sandboxed agent worker. Fail-open everywhere: card import is
// cosmetic. Only write is carded (single-path binder).
import { basename, join } from 'node:path'
import { shouldAutoCard, importSessionCwdFile } from '../artifact/tools'
import type { AgentEvent } from './types'

// Captured source-time turn marker for ONE originating tool call. Best-effort: a
// null marker means no active turn yet (the originating call fired before any
// turn started) → the card still emits, just markerless, which every consumer
// must tolerate.
//
// Deliberately turn-ONLY (no toolCallId). The synthetic `artifact.create` below
// is NOT a real pi tool call, so it must never carry the originating write
// toolCallId: that would collide with the REAL tool:result identity on the
// plugin bus. The originating call id stays a marker-map KEY here and is never
// copied into the emitted event.
type CapturedMarker = { turnId?: string; turnSeq?: number } | null

function emitFakeCreateCard(
  onEvent: (e: AgentEvent) => void,
  sessionId: string,
  runId: string,
  meta: { id: string; format: string; title: string; status?: string },
  marker: CapturedMarker,
): void {
  onEvent({
    sessionId,
    runId,
    kind: 'tool_end',
    ts: Date.now(),
    // Slice 1A fix: synthetic card — NOT a real pi tool call. It must emit an
    // id-less { name } call so it can never be attributed to (or collide with)
    // the real write tool:result identity on the plugin bus. The originating
    // call id is a marker-map key only; it is never stamped onto this event.
    call: { name: 'artifact.create' },
    ok: true,
    result: meta,
    // Carry the ORIGINATING turn marker, captured at tool_execution_start frame
    // time. The async import below may resolve after the run advanced to a later
    // turn, so we must stamp source-time, not derive at promise completion.
    ...(marker?.turnId !== undefined ? { turnId: marker.turnId } : {}),
    ...(marker?.turnSeq !== undefined ? { turnSeq: marker.turnSeq } : {}),
  })
}

export function createSessionCards(opts: {
  sessionId: string
  runId: string
  cwd: string
  onEvent: (e: AgentEvent) => void
  // Source-time turn marker resolver. In-proc parent (runPiGoal) supplies
  // currentTurnId; the sandboxed worker omits it → markerless legacy cards
  // (fail-open). Resolved at onFrame time, never at async import completion.
  getCurrentMarker?: () => CapturedMarker
}): { onFrame: (frame: unknown) => void; flush: () => Promise<void> } {
  const writeArgsByCallId = new Map<string, { path?: string }>()
  // Per originating call id → the turn marker captured when that call started.
  const markerByCallId = new Map<string, CapturedMarker>()
  const pending: Promise<void>[] = []

  function toolName(frame: { toolName?: unknown }): string {
    return typeof frame.toolName === 'string' ? frame.toolName : ''
  }

  function captureMarker(id: string): void {
    if (!id || markerByCallId.has(id)) return
    // Slice 1A fix: turn marker ONLY — no toolCallId folded in (see CapturedMarker).
    // Captured at frame time (never at async import completion) so the marker can
    // never drift to a later turn.
    markerByCallId.set(id, opts.getCurrentMarker ? opts.getCurrentMarker() : null)
  }

  function takeMarker(id: string): CapturedMarker {
    const m = markerByCallId.get(id) ?? null
    markerByCallId.delete(id)
    return m
  }

  function queueCard(n: string, marker: CapturedMarker): void {
    if (!shouldAutoCard(n)) return
    pending.push(
      importSessionCwdFile({
        absPath: join(opts.cwd, n),
        sessionCwd: opts.cwd,
        sessionId: opts.sessionId,
      }).then((meta) => {
        if (!meta) return
        emitFakeCreateCard(opts.onEvent, opts.sessionId, opts.runId, {
          id: meta.id,
          format: meta.format,
          title: meta.title,
          status: meta.status,
        }, marker)
      }).catch(() => { /* fail-open */ }),
    )
  }

  return {
    onFrame(frame: unknown) {
      const f = frame as {
        type?: unknown
        toolName?: unknown
        toolCallId?: unknown
        args?: unknown
        isError?: unknown
      } | null
      if (!f || typeof f !== 'object') return
      const id = typeof f.toolCallId === 'string' ? f.toolCallId : ''
      const name = toolName(f)
      const isWrite = name === 'write'
      if (f.type === 'tool_execution_start' && id) {
        if (isWrite) writeArgsByCallId.set(id, f.args as { path?: string })
        if (isWrite) captureMarker(id)
        return
      }
      if (f.type !== 'tool_execution_end' || !id || f.isError) return
      // Fallback capture if a start frame was missed (still source-time, safe).
      if (isWrite) captureMarker(id)
      try {
        if (isWrite) {
          const path = writeArgsByCallId.get(id)?.path
          writeArgsByCallId.delete(id)
          if (typeof path === 'string' && path) queueCard(basename(path), takeMarker(id))
        }
      } catch {
        /* fail-open */
      }
    },
    async flush() {
      if (pending.length === 0) return
      await Promise.all(pending.splice(0))
    },
  }
}
