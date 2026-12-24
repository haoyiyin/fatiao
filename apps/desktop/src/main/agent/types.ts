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

export interface AskUserOptionItem {
  label: string
  description?: string
  preview?: string
}

export type ToolRisk = 'none' | 'input' | 'mutate' | 'network' | 'secret'

export type ApprovalChoice = 'once' | 'session' | 'always' | 'deny'

export type ApprovalResolveOutcome =
  | 'approved_once'
  | 'approved_session'
  | 'approved_always'
  | 'denied'
  | 'timeout'
  | 'cancelled'

export interface ApprovalRequestView {
  requestId: string
  toolName: string
  title: string
  command?: string
  target?: string
  description: string
  ruleId?: string
  guardianVerdict?: 'escalate' | 'deny' | 'skipped'
  guardianReason?: string
  allowSession: boolean
  allowPermanent: boolean
  oneShotReason?: string
  expiresAt: number
}

export interface ApprovalResolvedView {
  requestId: string
  toolName: string
  outcome: ApprovalResolveOutcome
  choice?: ApprovalChoice
  reason?: string
}

/** In-chat HITL credential add/update request (zero secret fields). */
export interface VaultPromptRequestView {
  requestId: string
  botId: string
  mode: 'create' | 'update'
  kind: 'login' | 'api_key'
  credentialId?: string
  existingLabel?: string
  label?: string
  domains?: string[]
  allowedDomains?: string[]
  username?: string
  authScheme?: 'bearer' | 'header' | 'basic'
  headerName?: string
  envVarName?: string
  allowBashEnv?: boolean
  notes?: string
  reason?: string
}

/** Resolution of an in-chat vault prompt (zero secret bytes). */
export interface VaultPromptResolvedView {
  requestId: string
  outcome: 'saved' | 'cancelled'
  action?: 'created' | 'updated'
  credentialId?: string
  label?: string
  kind?: 'login' | 'api_key'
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
  | 'todo'
  | 'follow_ups'
  | 'subagent'
  /** Slice 2A: one bounded redacted system-prompt preview per run. */
  | 'prompt'
  /** Live context-window gauge for the composer (run start /每 assistant usage /
   *  compaction / run end). Repeats freely — consumers keep the last one. */
  | 'context_usage'
  /** Mid-stream auto-retry: partial assistant text of the failed attempt is discarded; renderer must drop it and reset deltaSeq counting. */
  | 'retry_reset'
  | 'approval_request'
  | 'approval_resolved'
  | 'vault_prompt'
  | 'vault_prompt_resolved'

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
  /** Non-fatal upload conversion/degradation warnings for user_message events. */
  warnings?: string[]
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
  askKind?: 'select' | 'multi_select' | 'input' | 'confirm'
  title?: string
  options?: string[]
  askOptions?: AskUserOptionItem[]
  allowCustom?: boolean
  placeholder?: string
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
   * `estimated` marks a chars/4 fallback.
   *
   * No `compacting` field: removed on purpose, issue #202 — the UI must show no
   * compacting state (the gauge just reflects new numbers after a pass).
   */
  contextUsage?: {
    tokens: number | null
    contextWindow: number
    percent: number | null
    estimated?: boolean
  }
  /** Blocking host approval card request / resolution payloads. */
  approvalRequest?: ApprovalRequestView
  approvalResolved?: ApprovalResolvedView
  /** In-chat HITL credential prompt request / resolution payloads. */
  vaultPrompt?: VaultPromptRequestView
  vaultPromptResolved?: VaultPromptResolvedView
}
