export interface ToolCall {
  name: string
  args?: unknown
  /**
   * Slice 1A: unique pi tool-call identity. Copied VERBATIM from the pi event
   * the row was produced by (`tool_execution_start`/`tool_execution_end`
   * `toolCallId`, or the sandboxed worker's `callId`). Never synthesized,
   * never derived from name/args/order — a producer with no real ID emits NO
   * field at all (legacy markerless path stays valid).
   *
   * Optional: every consumer must tolerate absence (pre-1A events, mock/steps
   * rows, producers that never had an ID). Uniqueness is per (sessionId, runId)
   * only — a reused resident session issues fresh ids per call, but nothing in
   * the producer layer enforces global uniqueness, so consumers should key on
   * the triple, not on toolCallId alone.
   *
   * Slice 1B (renderer) is the first consumer; it must fall back to the
   * existing name+args dedupe when this field is missing.
   */
  toolCallId?: string
  /**
   * Slice 2A: which visible trace segment this row belongs to.
   *
   * 'terminal' is a CATEGORY on the existing bash tool_start/tool_end row — it
   * is never a separate event kind. Emitting both a bash tool row and a
   * terminal row would double-count, so bash stays one row carrying
   * traceCategory:'terminal'.
   *
   * Optional: pre-2A events and producers with no category guess stay valid
   * ('tool' is the safe default). Classified from the RAW pi tool name in
   * ./traceEvents, with the registry name only as a fallback.
   */
  traceCategory?: AgentTraceCategory
}

/**
 * Slice 2A: visible trace categories. Additive — 'tool' is the catch-all that
 * every unclassified row already behaves like, so the absence of this field and
 * traceCategory:'tool' render identically.
 *
 * 'terminal' | 'skill' | 'plugin' are the newly distinguishable segments: bash
 * runs, skill authoring/invocation, and plugin instance tools respectively.
 */
export type AgentTraceCategory = 'tool' | 'skill' | 'plugin' | 'terminal'

/**
 * Slice 2A: bounded, secret-redacted system prompt preview.
 *
 * Metadata ONLY — the full prompt is deliberately not in the event, because
 * AgentEvent flows to the renderer and into agent:log / run diagnostics. A
 * preview longer than PROMPT_PREVIEW_MAX_BYTES is cut on a code-point boundary
 * and flagged; an unavailable/unsafe prompt yields preview:'' truncated:true
 * rather than raw content.
 */
export type AgentPromptPreview = {
  preview: string
  truncated: boolean
  /** Narrowest safe schema: only 'system' exists today. */
  promptType: 'system'
}

export interface AgentStepResult {
  call: ToolCall
  ok: boolean
  message?: string
  value?: unknown
}

export interface AgentResult {
  ok: boolean
  goal: string
  steps: AgentStepResult[]
  message?: string
}

export type ToolRisk = 'none' | 'input' | 'mutate' | 'network' | 'secret'

/**
 * M1b — the confirmation-card view carried on an `ask_user` event of kind
 * `approval`. Everything here is DISPLAY data for the card: what the call does
 * ("做什么"), why the gate is asking ("为什么问你") and its blast radius
 * ("影响面"). The memory descriptor that a "以后别问" answer writes is kept
 * SERVER-SIDE on the pending ask, never emitted to the renderer.
 */
export type ApprovalAskRecoverability = 'recoverable' | 'irreversible' | 'unknown'

export interface ApprovalAskView {
  /** Tool + a short, capped argument preview — the "做什么" line. */
  action: string
  /** Matched Layer-0 rule id / label — the "为什么问你" line. */
  ruleId?: string
  ruleLabel?: string
  /** Rule rationale (why the shape is risky). */
  rationale?: string
  /** Optional local-model reason shown alongside the rule label. */
  modelReason?: string
  /** Paths touched (blast radius). */
  paths?: string[]
  /** Hosts / domains touched (blast radius). */
  hosts?: string[]
  /** Can this be undone locally? Drives the "这类以后别问" button. */
  recoverability: ApprovalAskRecoverability
  /** True when the call's effects stay inside the session workspace. */
  inWorkspace: boolean
  /**
   * Wave 5 — may the "这类以后别问" (project-scope) button be offered? True
   * only for a RECOVERABLE call that matched a CONCRETE Layer-0 shape id. A
   * shape-less `uncovered` call cannot be persisted to project memory
   * (`rememberApproval` refuses it), so showing the button there produced a
   * silent no-op on click; the backend now reports false and the card hides it.
   * Optional so an older/raw event without the field falls back to the
   * recoverability check.
   */
  canRemember?: boolean
}

export type AgentEventKind =
  | 'assistant_text'
  | 'assistant_thinking'
  | 'user_message'
  | 'queue_update'
  | 'ask_user_answered'
  | 'tool_start'
  | 'tool_end'
  | 'done'
  | 'error'
  | 'cancelled'
  | 'ask_user'
  /** Phase B: AI-generated card copy, pushed AFTER the card is raised (see
   *  approvalExplain.ts + askUserUi.emitAskUserExplain). */
  | 'ask_user_explain'
  | 'todo'
  | 'follow_ups'
  | 'subagent'
  /** Slice 2A: one bounded redacted system-prompt preview per run. */
  | 'prompt'
  /** Live context-window gauge for the composer (run start /每 assistant usage /
   *  compaction / run end). Repeats freely — consumers keep the last one. */
  | 'context_usage'

export type SubagentStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type SubagentAgentView = {
  id: string
  name: string
  description: string
  status: SubagentStatus
  text: string
  activeTool?: string
  activity?: string
  error?: string
  startedAt?: number
  endedAt?: number
}

/** One attachment on a user turn (mirrors the renderer's Attachment shape). */
export interface EventAttachmentView {
  id: string
  name: string
  relPath: string
  size: number
  /** Preview artifact id → ArtifactChatCard; absent when import failed. */
  artifactId?: string
}

export type AgentEvent = {
  sessionId: string
  runId: string
  kind: AgentEventKind
  ts: number
  text?: string
  call?: ToolCall
  ok?: boolean
  result?: unknown
  message?: string
  fatiaoCode?: string
  /**
   * i18n key of a USER-VISIBLE system line (assistant_text channel), resolved by
   * the renderer through `t(locale, noticeKey)` — main never knows the UI
   * language, exactly like `fatiaoCode` → `chat.err.<code>`. The event's `text`
   * is then ignored. Used by `chat.notice.modelSwitched` (a silent model
   * fallback); the key must also exist in the seven shipped `locale-*` packs.
   */
  noticeKey?: string
  /** ask_user HITL */
  requestId?: string
  askKind?: 'select' | 'input' | 'confirm' | 'approval'
  title?: string
  options?: string[]
  placeholder?: string
  /** M1b: confirmation-card view when askKind === 'approval'. */
  approval?: ApprovalAskView
  /**
   * Phase B (`kind === 'ask_user_explain'`): the model-generated Chinese copy
   * for an ALREADY-RAISED approval card. Matched to the card by `requestId`;
   * absent means the generation failed/timed out and the card keeps the static
   * rule view above. `what` = 要做什么, `why` = 为什么问你.
   */
  what?: string
  why?: string
  /** todo snapshot */
  tasks?: Array<{
    id: number
    subject: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm?: string
    blockedBy?: number[]
  }>
  nextId?: number
  /** subagent panel snapshot (parent sessionId+runId) */
  agents?: SubagentAgentView[]
  /** queue_update: current steering + follow-up prompts (Phase 2 / Slice 2.1) */
  steering?: string[]
  followUp?: string[]
  /**
   * Turn identity (Slice 1): stable, ordered marker within (sessionId, runId) so
   * the same runId can distinguish ordered user/assistant turns WITHOUT text/hash
   * dedupe. Optional — old consumers (and legacy events) tolerate absence.
   * Format: `${sessionId}:${runId}#${seq}`. Two logical turns with identical text
   * get distinct turnId; the resident forwarder's echo of the host's initial
   * user_message reuses turn #1 so it collapses into one logical turn.
   */
  turnId?: string
  /** 1-based turn sequence within the run (ordering). Optional. */
  turnSeq?: number
  /**
   * user_message: files belonging to this user turn. Plugin/automation runs
   * carry attachments the renderer never saw (no composer row), so the host
   * materializes a preview artifact per file and ships the list here — the chat
   * row then renders the same file CARD a composer upload gets. Optional.
   */
  attachments?: EventAttachmentView[]
  /**
   * Slice 2A: prompt row payload. Absent on every other kind — emitted exactly
   * once per run at setup, before the prompt is used, and NOT re-emitted on
   * model retries (retry is internal to session.prompt, so it cannot fire
   * twice for one runId). Mutually exclusive with `call`.
   */
  prompt?: AgentPromptPreview
  /**
   * Assistant delta identity (Slice 1b): 1-based monotonic sequence of assistant
   * text/thinking deltas WITHIN one logical turn (sessionId, runId, turnId). Lets
   * the renderer replay/live-dedupe distinguish *legitimate* repeated deltas
   * (e.g. a model re-emitting identical tokens, or an "a,b,b" stream) that share
   * the same turnId + text — the text-overlap reconcile can no longer collapse
   * them. The counter is per-turn and common across thinking/text events (not
   * derived from text), reset on each turn_start. Optional — old events and
   * consumers without deltaSeq remain valid.
   */
  deltaSeq?: number
  /**
   * context_usage payload: how much of the session model's context window is
   * consumed. `tokens: null` = not knowable yet (no provider usage this branch);
   * `estimated` marks a chars/4 fallback; `compacting` marks an in-flight
   * compaction (tokens still describe the pre-compaction context).
   */
  contextUsage?: {
    tokens: number | null
    contextWindow: number
    percent: number | null
    estimated?: boolean
    compacting?: boolean
  }
}
