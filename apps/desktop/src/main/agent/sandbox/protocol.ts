import type { AgentEvent } from '../types'

/**
 * Mirrors @fatiao/shared SandboxMode. Local alias keeps this protocol module
 * dependency-free (the @fatiao/shared path is unresolved in the node typecheck).
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export type HostToWorker =
  | {
      type: 'start'
      goal: string
      sessionId: string
      runId: string
      sessionCwd: string
      toolNames: string[]
      /** apiName → JSON Schema object for defineTool parameters (from host Zod conversion) */
      toolParameters: Record<string, unknown>
      /** optional apiName → description */
      toolDescriptions?: Record<string, string>
      provider: string
      model: string
      agentMemory: boolean
      agentSelfImprove: boolean
      piSessionDir: string
      /** Egress proxy port on localhost (0 or absent = no proxy). */
      proxyPort?: number
      /** Allowed HTTPS hosts for the sandbox network lock. */
      networkAllowlist?: string[]
      /** Workspace-write roots for the fs jail: [sessionCwd, piSessionDir, privateTmp]. */
      roots?: string[]
      /** Enable fs write-path jail (default true). */
      sandboxHardening?: boolean
      /** Re-edit the last user message (branch/reset the pi-sessions leaf). */
      editLastUser?: boolean
      /** Attached knowledge base id+name pairs for the system prompt. */
      kbs?: Array<{ id: string; name: string }>
      /** Mirror of last known TaskState so worker rehydrates after restart. */
      initialTodoState?: {
        tasks: Array<{
          id: number
          subject: string
          status: 'pending' | 'in_progress' | 'completed' | 'deleted'
          description?: string
          activeForm?: string
          blockedBy?: number[]
          owner?: string
          metadata?: Record<string, unknown>
        }>
        nextId: number
      }
    }
  | { type: 'abort' }
  | { type: 'tool_result'; callId: string; ok: boolean; value?: unknown; message?: string }
  | { type: 'escalation-grant'; grant: { argsHash: string; requestedMode: SandboxMode; expiresAt: number } }

export type WorkerToHost =
  | { type: 'event'; event: AgentEvent }
  | { type: 'tool_call'; callId: string; name: string; args: unknown }
  | { type: 'fatal'; message: string; fatiaoCode?: string }
  | { type: 'ready' }
  | { type: 'escalation-request'; argsHash: string; justification: string; requestedMode: SandboxMode }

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
