/**
 * Programmatic agent run entry (scheduler / main-side callers).
 * Wired by registerAgentIpc — same queue + execute path as agent:run IPC.
 */

import type { PermissionConfig } from '@fatiao/shared'
import type { AgentEvent } from './types'

export type RunAgentGoalOpts = {
  sessionId: string
  goal: string
  modelOverride?: { providerId: string; modelId: string }
  /** Run permission for this run; omitted = { approvals: 'auto' }. */
  permissionMode?: PermissionConfig
  /** Inbound files to stage into the session (same shape as agent:run). */
  attachments?: Array<{ name: string; relPath: string; size?: number }>
  /**
   * Per-run skill set override (absolute skill dirs inside dataRoot).
   * Omitted = the global enabled set (resolveEnabledSkillPaths); an explicit
   * empty array = this run has no skills. Validated per seat via
   * resolveRunSkillPaths (agent/skillPaths.ts) and fed into the resident-session
   * prompt-inputs fingerprint, so a change rebuilds instead of serving a stale
   * system prompt.
   */
  skillPaths?: string[]
  /**
   * Slug of the pack that started this run (host service `agentRun`), when a
   * pack did. The auto-approval gate uses it for a narrow self-config rule: a
   * run a pack started may use THAT pack's own tools without a model verdict
   * (the pack already runs arbitrary code in main, so gating its own tools
   * behind a classifier adds no safety — it only broke channel onboarding).
   */
  callerSlug?: string
  /**
   * #183 — the run's TRIGGER prompt must not appear in the chat surface (the
   * assistant's answer still does). Only automation's agent fire path and the
   * proactive pack pass this. Live: the run's `user_message` carries
   * `hidden: true`; durable: piSession writes one `ui-events.jsonl` patch keyed
   * by the run's first user ENTRY id (no text matching), so the bubble stays
   * gone after a restart. Absent ⇒ byte-identical old behaviour.
   */
  hiddenUserTurn?: boolean
  /**
   * Generic opt-in for silent-reply handling: when true the host buffers
   * assistant text/thinking and suppresses the `SILENT` sentinel and its
   * background notice.
   */
  allowSilentReply?: boolean
  /**
   * #249 — the bot this run belongs to. Omitted ⇒ resolved from the session
   * index / the session id shape (`main_<botId>`) ⇒ `default`. A pack that runs
   * work for another bot passes it explicitly; nothing else has to.
   */
  botId?: string
  /**
   * External IM channel context scoped to THIS run only (never persisted as a
   * desktop-chat routing hint). Main chat desktop runs never carry it.
   */
  channelContext?: Record<string, unknown>
}

export type RunAgentGoalResult = {
  ok: boolean
  message?: string
  value?: unknown
  fatiaoCode?: string
}

type Runner = (opts: RunAgentGoalOpts) => Promise<RunAgentGoalResult>

let runner: Runner | null = null

export function setAgentGoalRunner(fn: Runner): void {
  runner = fn
}

export async function runAgentGoal(opts: RunAgentGoalOpts): Promise<RunAgentGoalResult> {
  if (!runner) {
    return { ok: false, message: 'Agent runner not registered' }
  }
  return runner(opts)
}

// ── #183: the hidden triggering turn (live event only) ──────────────────────
//
// The DURABLE half is not here: pi's transcript user line has no id, so no
// text-derived locator can survive a wording change (plan v2 §1). The durable
// anchor is the pi session ENTRY id, written by piSession.runPiGoal (see the
// `__entryId` ui-event there) and joined by session:loadTranscript.

/** `user_message` with the #183 field; only present on a hidden trigger turn. */
export type HiddenAwareUserMessage = AgentEvent & { hidden?: true }

/**
 * #183 — the ONE place a run's triggering user turn becomes visible. Lives here
 * (not in agentIpc.ts) because agentIpc needs electron and this needs a
 * plain-node gate.
 *
 * `hiddenUserTurn !== true` ⇒ emits the event unchanged (no `hidden` key, so old
 * callers' payloads stay byte-identical).
 */
export function announceUserTurn(input: {
  event: HiddenAwareUserMessage
  hiddenUserTurn?: boolean
  emit: (event: AgentEvent) => void
}): void {
  const event = input.event
  if (input.hiddenUserTurn === true) event.hidden = true
  input.emit(event)
}
