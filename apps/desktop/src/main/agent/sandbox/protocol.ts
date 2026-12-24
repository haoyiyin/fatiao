import type { AgentEvent } from '../types'
import type { WorkerOAuthBridge } from '../oauth/types'

export type HostToWorker =
  | {
      type: 'start'
      goal: string
      sessionId: string
      runId: string
      sessionCwd: string
      toolNames: string[]
      /**
       * Agent-seat tools (plan §4): native specs with seat:'agent'. Their api
       * names are ALSO in `toolNames` (allowed set / active tools / row
       * suppression), but their executors live in the worker's pack backend
       * (workerAgentBackends) instead of crossing the host bridge — so the
       * worker registers them via defineTool with the rich schema/description
       * carried here, never through createWorkerToolsExtension.
       */
      agentTools?: Array<{
        apiName: string
        registryName: string
        slug: string
        tool: string
        parameters: Record<string, unknown>
        description: string
        promptSnippet?: string
        promptGuidelines?: string[]
        silent?: boolean
        backendHash?: string
      }>
      /** apiName → JSON Schema object for defineTool parameters (from host Zod conversion) */
      toolParameters: Record<string, unknown>
      /** optional apiName → description */
      toolDescriptions?: Record<string, string>
      /** per-tool bridge timeout override in ms; worker uses this via toolTimeouts[name] else 120s default. */
      toolTimeouts?: Record<string, number>
      provider: string
      model: string
      /**
       * #166: the ONE provider key this run needs, resolved by the host for the
       * requested provider. The worker is bare node (ELECTRON_RUN_AS_NODE) and
       * has no safeStorage, so it can never open credentials.enc itself; it must
       * NOT receive `credentials` either. This frame field is the entire
       * hand-off: in-memory only, JSONL pipe, never written to disk.
       *
       * Absent when the host could not resolve a key (env-only auth, a `$…`
       * env reference pi resolves itself, or a credential sealed on another
       * machine) — the worker then reports `No credentials` exactly as before.
       * Always guarded: a `plugin_*` or mismatched providerId is dropped host-side.
       */
      credential?: { providerId: string; type: 'api_key'; key: string }
      /** OAuth bridge for signed-in providers (main→worker pass-through). */
      oauthBridge?: WorkerOAuthBridge
      agentMemory?: boolean
      /**
       * #183: this run's trigger turn is hidden — the worker must report the pi
       * session ENTRY id of the run's first user message (`hiddenTurn` frame) so
       * the host can write the durable ui-event. Absent = normal visible turn.
       */
      hiddenUserTurn?: boolean
      transcriptDir: string
      /**
       * Workspace-write roots for the fs jail. Default sessions share ONE root
       * (dataRoot/sessions, via resolveSessionSandboxRoots); project sessions
       * pass their project folder + store dir. transcriptDir / privateTmp /
       * agent dirs are always added on top.
       */
      roots?: string[]
      /** Enable fs write-path jail (default true). */
      sandboxHardening?: boolean
      /** Re-edit the last user message (branch/reset the transcripts leaf). */
      editLastUser?: boolean
      /** Attached knowledge base id+name pairs for the system prompt. */
      kbs?: Array<{ id: string; name: string }>
      /**
       * Per-run skill dirs, already validated + jailed to dataRoot by the host
       * (agent-bot port). Absent → worker falls back to resolveEnabledSkillPaths.
       */
      skillPaths?: string[]
      /** #286 — owner bot this run belongs to (drives memory/skills/model resolution). */
      botId?: string
      /** External IM channel adapter's prompt appendix (omitted for desktop runs). */
      channelAppendix?: string
      /** Resolved per-bot subagent config for the host-owned subagent tools (#117). */
      subagentConfig?: {
        maxConcurrent: number
        presets: Array<{
          name: string
          prompt: string
          description?: string
          maxTurns?: number
          timeoutMs?: number
        }>
      }
      /** Fingerprint of toolParameters for session reuse freshness (slice-2). */
      toolParametersHash?: string
    }
  | { type: 'abort' }
  | { type: 'cancel_subagents'; runId?: string; reason?: string }
  | { type: 'tool_result'; callId: string; ok: boolean; value?: unknown; message?: string }
  // Slice 1b: worker branch wired here; inproc runPiGoal already handles steer in main.
  | { type: 'steer'; requestId: string; text: string; attachments?: { name: string; relPath: string; size?: number }[] }
  // Slice 3.1: resident worker queue ops (session lives across runs).
  | { type: 'followUp'; requestId: string; text: string; attachments?: { name: string; relPath: string; size?: number }[] }
  | { type: 'promote'; requestId: string; text: string }
  | { type: 'remove'; requestId: string; layer: 'steering' | 'followUp'; index: number; expectedText: string }
  | { type: 'edit'; requestId: string; layer: 'steering' | 'followUp'; index: number; expectedText: string; newText: string }
  | { type: 'clearQueue'; requestId: string }
  // C2 slice-1: import async-job done notification (host→worker informational; slice-2 may push card)
  | { type: 'import_job_done'; jobId: string; status: 'done' | 'error' | 'cancelled'; artifactId?: string; error?: string }
  // PORT B: host-side reply to a worker pack-extension hostCall. `slug` is
  // echoed back so the worker can route the value to the requesting pack.
  | { type: 'host_call_result'; requestId: string; slug: string; ok: boolean; value?: unknown; error?: string }
  | {
      type: 'resolve_bash_credentials_result'
      requestId: string
      ok: boolean
      env?: Record<string, string>
      secrets?: string[]
      error?: string
    }
  // #117: host-side reply to the worker's ask_user_raise HITL frame.
  | { type: 'ask_user_raise_result'; requestId: string; ok: boolean; answer?: unknown; error?: string }

export type WorkerToHost =
  | { type: 'event'; event: AgentEvent }
  // Slice 2: optional turnId/turnSeq so host-synthesized tool_start/tool_end
  // stay distinct across same-runId multi-turn follow-ups. Backward-compatible:
  // old frames omit the marker (host emits markerless rows, as before).
  | { type: 'tool_call'; callId: string; name: string; args: unknown; turnId?: string; turnSeq?: number }
  | { type: 'tool_cancel'; callId: string; reason: 'timeout' | 'abort' }
  | { type: 'fatal'; message: string; fatiaoCode?: string }
  | { type: 'ready' }
  | { type: 'subagents_cancelled'; runId?: string }
  // Slice 1b: worker branch wired here; inproc runPiGoal already handles steer in main.
  | { type: 'steer_result'; requestId: string; ok: boolean; reason?: string }
  // Slice 3.1: acks for the resident worker queue ops (session lives across runs).
  | { type: 'followUp_ack'; requestId: string; ok: boolean; reason?: 'idle' | 'full' | 'no-session'; pending?: number; message?: string }
  | { type: 'promote_ack'; requestId: string; ok: boolean; reason?: 'no-session' | 'not-found' | 'idle' | 'steer-failed'; message?: string }
  | { type: 'remove_ack'; requestId: string; ok: boolean; reason?: 'no-session' | 'not-found' }
  | { type: 'edit_ack'; requestId: string; ok: boolean; reason?: 'no-session' | 'not-found' | 'empty' }
  | { type: 'clearQueue_ack'; requestId: string; steering: string[]; followUp: string[] }
  // Slice 3.1: resident forwarder frames — mirror residentSessions.setResidentEventSink.
  | { type: 'queueUpdate'; steering: string[]; followUp: string[] }
  // Slice 2: optional turn identity (mirrors AgentEvent.turnId/turnSeq); old
  // text-only frames remain parseable. Identity is NOT added to queueUpdate.
  | { type: 'userMessage'; text: string; turnId?: string; turnSeq?: number }
  // #183: the ENTRY id of a hidden run's trigger turn. The worker only reports
  // the id — the host owns the ui-events writer (jail + seq).
  | { type: 'hiddenTurn'; entryId: string }
  // PORT B: a worker-side pack pi extension calls a host service. `slug` names
  // the pack so the host can bind it as the caller (and enforce its own
  // allowlist); the reply is host_call_result above. Fail-closed host side.
  | { type: 'host_call'; requestId: string; slug: string; name: string; args?: unknown }
  | { type: 'resolve_bash_credentials'; requestId: string; credentialIds: string[] }
  // #117: native worker-side ask_question raises HITL through the host.
  | { type: 'ask_user_raise'; requestId: string; payload: unknown }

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
