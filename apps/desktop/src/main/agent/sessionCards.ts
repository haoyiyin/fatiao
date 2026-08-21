// Slice 5 — top-level session-cwd files created by write/bash become artifact
// cards via a fake `artifact.create` tool_end (mapped AgentEvent shape, so the
// agentIpc kind+sessionId+runId filter accepts it). Shared by the inproc parent
// (runPiGoal) and the sandboxed agent worker. Fail-open everywhere: card import is
// cosmetic.
import { readdirSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { AUTO_CARD_EXT, importSessionCwdFile } from '../../artifact/tools'
import type { AgentEvent } from '../types'

const SKIP = new Set(['pi-sessions', 'pi-subagents', 'node_modules', '.git'])

export function snapshotSessionCwd(cwd: string): Set<string> {
  const out = new Set<string>()
  let ents
  try { ents = readdirSync(cwd, { withFileTypes: true }) } catch { return out }
  for (const e of ents) {
    if (!e.isFile()) continue
    if (e.name.startsWith('.') || e.name.startsWith('~$') || SKIP.has(e.name)) continue
    try {
      const st = statSync(join(cwd, e.name))
      if (st.isFile()) out.add(e.name)
    } catch { /* skip */ }
  }
  return out
}

function emitFakeCreateCard(
  onEvent: (e: AgentEvent) => void,
  sessionId: string,
  runId: string,
  meta: { id: string; format: string; title: string; status?: string },
): void {
  onEvent({
    sessionId,
    runId,
    kind: 'tool_end',
    ts: Date.now(),
    call: { name: 'artifact.create' },
    ok: true,
    result: meta,
  })
}

export function createSessionCards(opts: {
  sessionId: string
  runId: string
  cwd: string
  onEvent: (e: AgentEvent) => void
}): { onFrame: (frame: unknown) => void; flush: () => Promise<void> } {
  const writeArgsByCallId = new Map<string, { path?: string }>()
  const bashSnapByCallId = new Map<string, Set<string>>()
  const pending: Promise<void>[] = []

  function toolName(frame: { toolName?: unknown }): string {
    return typeof frame.toolName === 'string' ? frame.toolName : ''
  }

  function queueCard(n: string): void {
    const ext = extname(n).toLowerCase()
    if (!AUTO_CARD_EXT.has(ext)) return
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
        })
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
      const isBash = name === 'bash'
      if (f.type === 'tool_execution_start' && id) {
        if (isWrite) writeArgsByCallId.set(id, f.args as { path?: string })
        if (isBash) bashSnapByCallId.set(id, snapshotSessionCwd(opts.cwd))
        return
      }
      if (f.type !== 'tool_execution_end' || !id || f.isError) return
      try {
        if (isWrite) {
          const path = writeArgsByCallId.get(id)?.path
          writeArgsByCallId.delete(id)
          if (typeof path === 'string' && path) queueCard(basename(path))
        } else if (isBash) {
          const before = bashSnapByCallId.get(id) ?? new Set()
          bashSnapByCallId.delete(id)
          const after = snapshotSessionCwd(opts.cwd)
          for (const n of after) if (!before.has(n)) queueCard(n)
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
