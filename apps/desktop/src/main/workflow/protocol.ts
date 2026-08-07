import type { WorkflowDocument } from './schema'
import type { WorkflowEvent } from './events'
import type { Observation } from '../tools/types'

// ── Host → Worker ──

export type HostToWorker =
  | { type: 'start'; runId: string; doc: WorkflowDocument; mode: 'sandbox' | 'real'; initialVars?: Record<string, unknown> }
  | { type: 'abort' }
  | { type: 'tool_result'; callId: string } & Observation
  | { type: 'code_result'; callId: string } & Observation

// ── Worker → Host ──

export type WorkerToHost =
  | { type: 'ready' }
  | { type: 'workflow_event'; event: WorkflowEvent }
  | { type: 'tool_call'; id: string; toolId: string; args: unknown }
  | { type: 'code_call'; id: string; code: string; params: unknown }
  | { type: 'fatal'; message: string }

// ── NDJSON codec ──

export function encode(msg: HostToWorker | WorkerToHost): string {
  return JSON.stringify(msg) + '\n'
}

export function parseLine(line: string): HostToWorker | WorkerToHost | null {
  const t = line.trim()
  if (!t) return null
  try {
    const o = JSON.parse(t)
    if (!o || typeof o !== 'object' || typeof o.type !== 'string') return null
    return o as HostToWorker | WorkerToHost
  } catch {
    return null
  }
}
