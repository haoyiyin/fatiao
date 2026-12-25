import { useCallback, useEffect, useRef, useState } from 'react'
import { mergeMessageAnnotation, pickAnnotationTarget, sanitizeAnnotationList, type MessageAnnotation } from '@fatiao/shared'
import { applyReactionChange, buildReactionUiPatch, pickReactionTarget, type MessageReactions } from '@fatiao/shared'
import { kbAnnotationFrom, mentionAnnotationFrom } from '../chat/messageAnnotations'
import type { BotMentionToken } from '../bots/mentions'
import {
  addOptimistic,
  createOptimisticQueue,
  dropOptimistic,
  dropSessionOptimistic,
  gcOptimistic,
  isOptimisticId,
  mergeQueueView,
  reconcileOptimistic,
} from '../chat/optimisticQueue'
import {
  RECONCILE_INTERVAL_MS,
  RECONCILE_MAX_TICKS,
  shouldClearRunning,
} from './runningReconcile'
import { useSession } from '../state/SessionContext'
import { DEFAULT_BOT_ID } from '../state/mainChat'
import { shouldBindProjectPath } from '../state/sessionAdopt'
import { dropCachedPage } from '../state/storage'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import type { AppLocale, MessageKey } from '../i18n/i18n'
import { transientErrorText } from '../chat/errorRetry'
import { setThinkingActiveReader, isThinkingActiveReader, clearThinkingActiveReader } from '../chat/thinkingDisplay'
import type { AgentEvent, ApprovalChoice, ApprovalRequestView, SubagentAgentView } from '../../../main/agent/types'
import {
  artifactEditable,
  getKbIds,
  type SessionAction,
  type Message,
  QueuedMessage,
  Artifact,
  Attachment,
  KBTextSegment,
  // Slice 2B: local RENDERER trace taxonomy (types/session.ts). Never imported
  // from main — the renderer owns its own copy, so a main refactor cannot break
  // the UI's type surface.
  type TraceCategory,
  type SessionPermissionMode,
} from '../types/session'
/** #318 — a coalesced delta must carry EVERY seq it swallowed, not only the
 * last one. `applyAssistantDelta` advances a CONTIGUOUS watermark
 * (`deltaBase`), so a merged event that reports only `deltaSeq: 3` leaves
 * `deltaBase` at 0 (seqs 1/2 were never marked) and a later reattach/rehydrate
 * replays 1..3 into text that is already on screen. The span list is the only
 * place the merged seqs survive; it is consumed (and dropped) by the stream
 * applier, never dispatched or persisted. */
export type CoalescedDeltaEvent = AgentEvent & { deltaSeqSpans?: number[] }

/** Coalesce back-to-back live assistant_text deltas within the same animation frame. */
export function coalesceAssistantDelta(prev: AgentEvent | undefined, next: AgentEvent): AgentEvent {
  if (!prev) return next
  const prevSpans =
    (prev as CoalescedDeltaEvent).deltaSeqSpans ??
    (typeof prev.deltaSeq === 'number' ? [prev.deltaSeq] : [])
  const nextSpans = typeof next.deltaSeq === 'number' ? [next.deltaSeq] : []
  const spans = Array.from(new Set([...prevSpans, ...nextSpans]))
  const merged: CoalescedDeltaEvent = {
    ...prev,
    ...next,
    text: (prev.text ?? '') + (next.text ?? ''),
    ts: next.ts ?? prev.ts,
  }
  if (spans.length > 0) merged.deltaSeqSpans = spans
  return merged
}

/** Mark every seq a coalesced delta carried, in arrival order, so the persisted
 * contiguous watermark reaches the merged event's latest seq. The plain event
 * path (no spans) keeps its single-seq behavior. */
function markDeltaSpans(entry: StreamEntry, seq: number | undefined, spans: number[] | undefined): void {
  if (spans && spans.length > 0) {
    for (const s of spans) markDelta(entry, s)
    return
  }
  if (seq != null) markDelta(entry, seq)
}

/** Snapshot of a session's todo list. */
export type TodoSnapshot = {
  tasks: Array<{
    id: number
    subject: string
    status: 'pending' | 'in_progress' | 'completed'
    activeForm?: string
    blockedBy?: number[]
  }>
  nextId: number
  ts?: number
}

/** Snapshot of active subagents for a session. */
export type SubagentSnapshot = {
  agents: SubagentAgentView[]
  ts?: number
}

/** Inline ask-user prompt shape shared with the host ask-card renderer. */
type AskUserPrompt = {
  requestId: string
  sessionId: string
  runId: string
  askKind: 'select' | 'multi_select' | 'input' | 'confirm'
  title: string
  options?: string[]
  placeholder?: string
  message?: string
}

const ERR_KEYS = new Set([
  'E_NO_CREDENTIALS',
  'E_MODEL_NOT_FOUND',
  'E_NO_RESPONSE',
  'E_MODEL_AUTH',
  'E_MODEL_RATE',
  'E_MODEL_BALANCE',
  'E_MODEL_DAILY_LIMIT',
  'E_MODEL_UNAVAILABLE',
  'E_CHATGPT_DOWNGRADED',
  'E_MODEL_NETWORK',
  'E_MODEL_ERROR',
  'E_SANDBOX_UNAVAILABLE',
  'E_SANDBOX_WRITE_DENIED',
  'E_CONTEXT_OVERFLOW',
  'E_SESSION_RUNNING',
  'E_SANDBOX_DENIED_RO',
  'E_SANDBOX_DENIED',
  'E_COMPOSER_DISABLED',
  'E_BAD_ARG',
  'E_ACCESS_DENIED',
  'E_DENIED',
  'SESSION_BUSY',
  'E_SESSION_IDLE',
  'E_QUEUE_FULL',
  'E_IPC_SENDER',
  'E_MOUNT_UNKNOWN',
])

function friendlyAgentError(locale: AppLocale, event: { message?: string; fatiaoCode?: string }): string {
  const code = event.fatiaoCode?.trim()
  if (code && ERR_KEYS.has(code)) {
    return t(locale, `chat.err.${code}` as MessageKey)
  }
  // A transient network failure whose code is missing or unknown must still
  // render localized copy: the raw upstream string measured in this row was
  // `TypeError: fetch failed` followed by a stack, which tells the user nothing
  // and cannot be translated. chat/errorRetry.ts owns that decision; it returns
  // null for a message that is already a friendly sentence (main's own copy),
  // so the pass-through below still covers every non-transient failure.
  const transient = transientErrorText(locale, event, t)
  if (transient) return transient
  // Prefer already-friendly main message; never show empty
  const msg = event.message?.trim()
  if (msg) return msg
  return t(locale, 'chat.failed')
}

const uuid = (): string => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID()
  return `${Date.now()}-${Math.random()}`
}

type StreamEntry = {
  messageId: string
  text: string
  thinking: string
  firstTextTs: number
  thinkingStartedAt?: number
  thinkingEndedAt?: number
  runId?: string
  /** Persisted contiguous-prefix watermark (seeded from Message.deltaSeq at
   * reattach). A delta seq <= this is already durable → skip on replay. Bounded:
   * we never loop/seek on the raw number — it is only a watermark, not an index. */
  deltaBase?: number
  /** Runtime-delivered delta seqs for this turn (shared by live + replay; the set
   * spans BOTH thinking and text because the producer counter is common within a
   * turn). Same seq seen twice (replay+live race) is a single applied delta. */
  deltaSeqs?: Set<number>
  /** Highest `deltaSeq` applied in the CURRENT producer sub-stream (#196).
   * `deltaSeq` is documented as "1-based monotonic within one logical turn", but
   * the producer (`piSession` / `agentWorker`) resets the counter on pi's
   * `turn_start`, and pi emits a `turn_start` for EVERY assistant response —
   * including the response that follows a tool round-trip, which does NOT bump
   * the turn marker (only a consumed user `message_end` does). So one logical
   * turn can carry two sub-streams whose seqs both start at 1. This is the only
   * place that knows the difference; see `applyAssistantDelta`. */
  segMax?: number
  /** A tool row for this turn arrived since the last applied delta, so the next
   * delta legitimately begins a NEW sub-stream (its seq may even be one already
   * applied). Latched by `latchSegmentBoundary` from BOTH delivery paths — each
   * walks its events in emission order — and cleared by the next applied delta. */
  segmentBoundary?: boolean
}
type StreamMap = Map<string, StreamEntry>

/** Send-time UI metadata merged onto a user row delivered by a later event. */
type PendingSendMeta = {
  knowledgeBases?: { id: string; name: string }[]
  kbSegments?: KBTextSegment[]
  annotations?: MessageAnnotation[]
}

/** Track tool start times keyed by toolCallId or fallback `${sid}:${toolName}`. */
type ToolStartMap = Map<string, number>
const toolStartTimes = new WeakMap<StreamMap, ToolStartMap>()
function toolStartMapFor(m: StreamMap): ToolStartMap {
  let x = toolStartTimes.get(m)
  if (!x) { x = new Map(); toolStartTimes.set(m, x) }
  return x
}

const finalizedByStream = new WeakMap<StreamMap, Map<string, { messageId: string }>>()
function finalizedOf(m: StreamMap): Map<string, { messageId: string }> {
  let x = finalizedByStream.get(m)
  if (!x) { x = new Map(); finalizedByStream.set(m, x) }
  return x
}
function finalizedSet(m: StreamMap, key: string, messageId: string): void {
  const mp = finalizedOf(m)
  mp.set(key, { messageId })
  // Clean up active reader latch on finalization
  clearThinkingActiveReader(messageId)
  if (mp.size > 32) {
    const oldest = mp.keys().next().value as string | undefined
    if (oldest !== undefined) mp.delete(oldest)
  }
}

/** Turn-aware stream key: producer turnId wins so same runId splits into separate rows per turn. Legacy (no turnId) falls back to runId. */
function streamKeyFor(event: AgentEvent): string {
  const sid = event.sessionId
  if (event.turnId) return `${sid}:${event.turnId}`
  return `${sid}:${event.runId}`
}

/** Slice 1B: exact pi tool-call identity copied verbatim from the event.
 * Empty string when the producer supplied none (pre-1A events, mock/steps rows)
 * — never synthesized from name/args/order, so the legacy path stays reachable.
 *
 * The id is OPAQUE: the exact source string is returned as-is — never trimmed,
 * normalized, hashed or otherwise rewritten. Rewriting an opaque id can fold
 * two distinct producer ids onto one identity, so only a genuinely empty
 * string (or a missing / non-string value) counts as ID-less and falls back to
 * the legacy name + run/turn matching path. */
function toolCallIdOf(call: { toolCallId?: unknown } | undefined): string {
  const id = call?.toolCallId
  return typeof id === 'string' && id.length > 0 ? id : ''
}

/**
 * Slice 2B: which visible trace segment a tool row belongs to.
 *
 * The producer (main) ships `call.traceCategory` computed from the RAW pi tool
 * name; the renderer trusts it whenever it is a known category. When the field
 * is absent (pre-2A events, bridged/legacy producers, mocks) we classify HERE
 * from the raw `call.name` instead of dropping the metadata — otherwise every
 * row from an older producer would lose its segment forever.
 *
 * Precedence, mirroring main/agent/traceEvents.classifyToolName (raw name only —
 * the registry name is a producer-side detail and is NOT available here):
 *   bash → terminal, skill.* / skill_* / skill_author → skill,
 *   plugin.* / plugin_* → plugin, everything else → tool.
 * The raw name is matched as-is: never trimmed/normalized, because the name is
 * an opaque identity just like toolCallId.
 */
function traceCategoryOf(call: { name?: unknown; traceCategory?: unknown } | undefined): TraceCategory {
  const shipped = call?.traceCategory
  if (
    shipped === 'terminal' ||
    shipped === 'skill' ||
    shipped === 'plugin' ||
    shipped === 'tool'
  ) {
    return shipped
  }
  const name = typeof call?.name === 'string' ? call.name : ''
  if (name === 'bash') return 'terminal'
  if (name === 'skill_author') return 'skill'
  if (name.startsWith('skill.') || name.startsWith('skill_')) return 'skill'
  if (name.startsWith('plugin.') || name.startsWith('plugin_')) return 'plugin'
  return 'tool'
}

/**
 * Slice 2B: prompt trace rows are NOT tool calls, but every trace row renders
 * through the same ToolCallRow component, which displays `Message.toolName`.
 * A prompt row with no name would render as an unnamed/empty row, so it carries
 * a stable, locale-neutral placeholder name instead — safe with the existing
 * renderer and never confusable with a real pi tool name (no i18n key needed,
 * no dependency on the message locale).
 */
const PROMPT_ROW_TOOL_NAME = 'system_prompt'

/** Display cap for a prompt row headline (chars). Purely presentational — the
 * producer-side redaction + 4096-byte cap is untouched, and the full bounded
 * preview is still stored verbatim in `traceText`/`toolValue`. */
const PROMPT_LABEL_MAX = 160

/** Bounded growth: one dedupe key per run, and the set is renderer-local (never
 * persisted). A pathological long-lived session cannot grow it without bound. */
const PROMPT_SEEN_MAX = 1024

/** Slice 2B: stable identity for one `prompt` AgentEvent within a run.
 *
 * The producer emits exactly one prompt event per run (at setup, before any
 * session.prompt call — model retries are internal so it cannot fire twice),
 * but the SAME event can reach the renderer twice via the live `onAgentLog`
 * stream AND the reattach ring replay. Keying on (sessionId, runId, turnId) is
 * therefore enough to make that double delivery collapse into ONE row, while a
 * genuinely new run (new runId) still gets its own prompt row.
 *
 * Turn marker is forwarded EXACTLY: an undefined turnId stays undefined and
 * never collapses onto ''. */
function promptEventKey(event: AgentEvent): string {
  return `${event.sessionId}:${event.runId}:${event.turnId ?? ''}`
}

/** Slice 2B: build the ONE prompt trace row for a run.
 *
 * Pure (no dispatch, no React) so both the live and the replay path construct a
 * byte-identical row — the selfcheck can also exercise it directly.
 *
 * Bounded by construction: ONLY the producer's already-redacted, already-
 * byte-capped `prompt.preview` is copied. The full composed system prompt never
 * reaches the renderer (it is not in the event at all), and nothing is fetched,
 * reconstructed or logged here. `traceTruncated` is forwarded verbatim so the UI
 * can show that the preview is a CLIP of the real prompt — never the whole.
 *
 * Renderer compatibility: `role:'tool-call'` rows render through ToolCallRow,
 * which prints `Message.toolName`. A nameless row would render blank/invisible,
 * so the row carries a stable placeholder name (never a real pi tool name) and
 * `toolOk:true` so it is not styled as a failure and never shows a summary line.
 */
function promptMessageFrom(event: AgentEvent): Message {
  const preview = event.prompt
  const text = typeof preview?.preview === 'string' ? preview.preview : ''
  const truncated = preview?.truncated === true
  const promptType = typeof preview?.promptType === 'string' ? preview.promptType : undefined
  // Headline = first line, length-capped (presentational only; the bounded
  // preview itself is stored verbatim below). Empty preview (withheld) falls
  // back to the prompt subtype so the row still has a visible name.
  const nl = text.indexOf('\n')
  const head = nl === -1 ? text : text.slice(0, nl)
  const clipped = head.length > PROMPT_LABEL_MAX ? `${head.slice(0, PROMPT_LABEL_MAX)}…` : head
  const label = clipped.length > 0 ? clipped : (promptType ?? PROMPT_ROW_TOOL_NAME)
  return {
    id: uuid(),
    role: 'tool-call',
    content: '',
    createdAt: event.ts || Date.now(),
    runId: event.runId,
    toolName: PROMPT_ROW_TOOL_NAME,
    toolOk: true,
    toolRunning: false,
    toolValue: text,
    traceCategory: 'prompt',
    traceLabel: label,
    traceText: text,
    traceTruncated: truncated,
    ...(promptType !== undefined ? { promptType } : {}),
    ...(event.turnId ? { turnId: event.turnId } : {}),
  }
}

/** True when `m` is the persisted prompt row for the SAME identity as `event`.
 *
 * Identity is the stable key ONLY (runId + turnId) plus the row actually being a
 * prompt row (`role:'tool-call'` + `traceCategory:'prompt'` — the category is
 * what separates a prompt row from every other trace row sharing the run/turn).
 * Text is NEVER part of the identity: a re-composed or re-clipped preview must
 * still collapse onto the persisted row, while two runs that happen to share
 * preview text stay two rows.
 *
 * Turn marker is forwarded EXACTLY (same contract as `promptEventKey`): an
 * undefined turnId never matches an empty-string marker and never collapses
 * onto a turn-marked row.
 */
function isPromptRowFor(event: AgentEvent, m: Message): boolean {
  return (
    m.role === 'tool-call' &&
    m.traceCategory === 'prompt' &&
    m.runId === event.runId &&
    (m.turnId ? m.turnId === event.turnId : event.turnId === undefined)
  )
}

/** Resolve the active stream entry for a run (turn-aware keys may share a runId). Used by terminal/tool events whose own turnId is absent. */
function activeStreamKey(map: Map<string, StreamEntry>, sid: string, runId?: string): string | undefined {
  if (!runId) return undefined
  let found: string | undefined
  for (const [k, v] of map) {
    if (k.startsWith(sid + ':') && v.runId === runId) found = k
  }
  return found
}

/** Close every active assistant stream entry for a run EXCEPT the next-turn key.
 * A same-run multi-turn LIVE run emits turn #1 deltas, then turn #2 with one
 * terminal `done` that only finalizes the current turn — leaving turn #1
 * permanently running if we only delete the not-yet-open turn #2 key. Finalize
 * each prior row with its captured text/thinking + durationMs via existing
 * message/update fields; fabricate nothing. Deterministic (insertion order).
 * `guard` keys (live-delivered turns, replay only) are never closed. */
function closePriorTurnStreams(
  map: Map<string, StreamEntry>,
  dispatch: (a: SessionAction) => void,
  sid: string,
  runId: string | undefined,
  exceptKey: string,
  ts: number,
  guard?: Set<string>,
): void {
  if (!runId) return
  for (const [k, v] of map) {
    if (k === exceptKey) continue
    if (!k.startsWith(sid + ':')) continue
    if (v.runId !== runId) continue
    if (guard && guard.has(k)) continue
    const patch: Record<string, unknown> = {
      content: v.text,
      durationMs: Math.max(0, ts - v.firstTextTs),
    }
    if (v.thinking.length > 0) {
      const keepExpanded = isThinkingActiveReader(v.messageId)
      if (!keepExpanded) {
        patch.thinkingCollapsed = true
      }
      patch.thinking = v.thinking
    }
    dispatch({ type: 'message/update', sessionId: sid, messageId: v.messageId, silent: true, ...patch } as SessionAction)
    map.delete(k)
  }
}

/** Identity-based user_message dedupe shared by live + replay.
 * - turnId present: same turnId adjacent → ignore; legacy local bubble (no turnId, matching content) → backfill turnId; else append a new marker row (never drop same-text rows whose marker differs).
 * - legacy (no turnId): keep original content-match skip. */
type UserMsgDecision =
  | { action: 'ignore' }
  | {
      action: 'backfill'
      messageId: string
      /** Exact producer turn marker, or undefined for marker-less events — never
       * rewritten or defaulted, so a missing marker stays missing. */
      turnId: string | undefined
      /** Exact runId backfill (undefined leaves the existing value untouched). */
      runId?: string
      /** Clear the ephemeral optimistic marker: the row is now real. */
      clearPending?: boolean
      /** Event consumed before optimistic append became visible to React. */
      consumedBeforeRender?: boolean
    }
  | { action: 'append'; message: Message }

/** Upgrade an optimistic promote row into the real one.
 * Returns the patch (never mutates) when `m` is a renderer-owned pending row for
 * this session whose text matches the event. The caller then clears
 * `steeringPending` via message/update, which:
 * - backfills the EXACT turnId/runId the producer shipped (no synthesized id),
 * - removes the ephemeral pending marker so a later failed promote ack can no
 *   longer delete the now-real row,
 * - keeps the SAME row identity (id/createdAt/attachments) so the bubble does
 *   not flicker or re-mount.
 * Text is matched FIRST so two distinct same-text turns stay distinct: the row
 * is only reusable while it is still pending. `m.turnId` is copied verbatim, so
 * an event carrying a marker upgrades to that marker and a marker-less event
 * leaves the row marker-less — never rewritten. */
function pendingUpgradePatch(
  m: Message,
  event: AgentEvent,
): { turnId?: string; runId?: string } | undefined {
  if (m.role !== 'user') return undefined
  if (m.steeringPending !== true) return undefined
  if (m.content !== event.text) return undefined
  const patch: { turnId?: string; runId?: string } = {}
  if (event.turnId !== undefined) patch.turnId = event.turnId
  if (event.runId !== undefined) patch.runId = event.runId
  return patch
}

/** Renderer-local promote reservations. Native `user_message` carries no pending
 * id, so records stay FIFO per session and resolve oldest exact-text record.
 * `acked` means IPC succeeded; record still waits for real consumption. */
type PendingPromote = {
  messageId: string
  text: string
  /** Exact queue occurrence clicked before native text-only IPC. */
  queueId: string
  state: 'pending' | 'acked'
  /** Keep exact reservation until reducer-visible row closes event-before-render race. */
  eventConsumed?: boolean
}

type PendingPromoteRecords = Map<string, PendingPromote[]>

/** Hide one queue occurrence per renderer reservation. Native snapshots may move
 * text between layers, so reservations match text by count after IPC. */
function hideReservedQueueItems(items: QueuedMessage[], records: PendingPromote[] | undefined): QueuedMessage[] {
  const hidden = new Map<string, number>()
  for (const record of records ?? []) hidden.set(record.text, (hidden.get(record.text) ?? 0) + 1)
  return items.filter((item) => {
    const count = hidden.get(item.text) ?? 0
    if (count === 0) return true
    hidden.set(item.text, count - 1)
    return false
  })
}

/** Find oldest still-reserved promote for exact text. Native cannot disambiguate
 * identical queue entries; renderer never scans historical rows or cross-assigns
 * outside its own FIFO records. */
function findPendingUpgrade(
  userMessages: Message[] | undefined,
  event: AgentEvent,
  reserved: PendingPromote[] | undefined,
): { message: Message; visible: boolean } | undefined {
  if (event.text === undefined) return undefined
  const record = reserved?.find((r) => r.text === event.text)
  if (!record) return undefined
  const m = (userMessages ?? []).find((x) => x.id === record.messageId)
  if (record.eventConsumed && (!m || m.steeringPending === true)) {
    const target = m ?? {
      id: record.messageId,
      role: 'user' as const,
      content: record.text,
      createdAt: 0,
      steeringPending: true,
    }
    return { message: target, visible: !!m }
  }
  // React may not have rendered optimistic append yet. Reservation still owns
  // row identity; reducer receives append before this update, so update lands
  // on reserved row without duplicate append.
  const target = m ?? {
    id: record.messageId,
    role: 'user' as const,
    content: record.text,
    createdAt: 0,
    steeringPending: true,
  }
  return pendingUpgradePatch(target, event) ? { message: target, visible: !!m } : undefined
}

/** Remove exactly one record by row id. */
function releasePendingPromote(
  pending: PendingPromoteRecords,
  sessionId: string,
  messageId: string,
): void {
  const records = pending.get(sessionId)
  if (!records) return
  const next = records.filter((r) => r.messageId !== messageId)
  if (next.length > 0) pending.set(sessionId, next)
  else pending.delete(sessionId)
}

function markPendingPromoteAcked(
  pending: PendingPromoteRecords,
  sessionId: string,
  messageId: string,
): void {
  const record = pending.get(sessionId)?.find((r) => r.messageId === messageId)
  if (record && !record.eventConsumed) record.state = 'acked'
}

function markPendingPromoteEvent(
  pending: PendingPromoteRecords,
  sessionId: string,
  messageId: string,
): void {
  const record = pending.get(sessionId)?.find((r) => r.messageId === messageId)
  if (record) record.eventConsumed = true
}

/** Release cancelled promotes only after queue mirror proves each text is gone.
 * Duplicate text remains reserved while any matching queue entry remains. */
function releaseAbortedPendingPromote(
  pending: PendingPromoteRecords,
  queue: Map<string, { steering: string[]; followUp: string[] }>,
  dispatch: (a: SessionAction) => void,
  sessionId: string,
): boolean {
  const records = pending.get(sessionId)
  if (!records) return true
  const snapshot = queue.get(sessionId)
  if (!snapshot) return false
  const queued = [...snapshot.steering, ...snapshot.followUp]
  const keep = records.filter((r) => queued.includes(r.text))
  for (const record of records) {
    if (!keep.includes(record)) {
      dispatch({ type: 'message/removePending', sessionId, messageId: record.messageId })
    }
  }
  if (keep.length > 0) {
    pending.set(sessionId, keep)
    return false
  }
  pending.delete(sessionId)
  return true
}

/** Seed every pending row in message order. Persistence normally strips marker;
 * this keeps reload handling correct without historical text matching. */
function pendingPromoteReserved(
  pending: PendingPromoteRecords,
  sessionId: string,
  userMessages: Message[] | undefined,
): PendingPromote[] | undefined {
  const existing = pending.get(sessionId)
  if (existing) return existing
  const seeded = (userMessages ?? [])
    .filter((m) => m.role === 'user' && m.steeringPending === true)
    // Reload-seeded rows predate queueId reservation; their queue occurrence is
    // already consumed by pi (the row exists), so the id stays empty.
    .map((m) => ({ messageId: m.id, text: m.content, queueId: '', state: 'pending' as const }))
  if (seeded.length > 0) pending.set(sessionId, seeded)
  return seeded.length > 0 ? seeded : undefined
}

function resolveUserMessageAction(
  event: AgentEvent,
  last: Message | undefined,
  userMessages?: Message[],
  reserved?: PendingPromote[],
): UserMsgDecision {
  // Optimistic promote upgrade runs BEFORE the ordinary turn/echo fallbacks so the
  // pending row is reused (never duplicated) and keeps its identity. Runs in BOTH
  // the turnId and legacy branches: the event-before-ack race can deliver the real
  // user_message before the promote IPC promise settles, and producers without a
  // turn marker must still upgrade rather than append a second bubble.
  //
  // Pure with respect to the reservation: the slot is released by the CALLER (live
  // or replay) once `clearPending` is applied, so the same promote can never be
  // upgraded twice — release is ownership-guarded and shared by both paths.
  const pending = findPendingUpgrade(userMessages, event, reserved)
  if (pending) {
    const patch = pendingUpgradePatch(pending.message, event)
    // turnId/runId are forwarded EXACTLY as the producer shipped them: an
    // undefined marker stays undefined (never coerced to '' or synthesized),
    // so the reducer leaves that field untouched. clearPending marks the row
    // real so a later failed promote ack can no longer delete it.
    if (patch) {
      return {
        action: 'backfill',
        messageId: pending.message.id,
        turnId: patch.turnId,
        runId: patch.runId,
        clearPending: true,
        ...(pending.visible ? {} : { consumedBeforeRender: true }),
      }
    }
  }
  // A genuine steering interjection lands on turn #2+ or a run that already has
  // a user message. An initial turn (channel inbound, programmatic agentRun, or
  // turn #1) must NOT carry `steering` — otherwise its bubble is mis-styled as a
  // mid-run interjection and anchors at the wrong horizontal edge.
  const isSteeringTurn = Boolean(
    (typeof event.turnSeq === 'number' && event.turnSeq > 1) ||
      (event.turnId && /#([2-9]|[1-9]\d+)$/.test(event.turnId)) ||
      (event.runId && userMessages?.some((m) => m.runId === event.runId)),
  )
  if (event.turnId) {
    // Scan ALL user rows, not just the reverse-most — a duplicate user_message
    // arriving AFTER assistant/tool rows (live+replay race) must still be ignored.
    // Same turnId must never append twice.
    if (
      (userMessages && userMessages.some((m) => m.role === 'user' && m.turnId === event.turnId)) ||
      (last && last.role === 'user' && last.turnId === event.turnId)
    ) {
      return { action: 'ignore' }
    }
    if (last && last.role === 'user' && last.content === event.text) {
      return { action: 'backfill', messageId: last.id, turnId: event.turnId, runId: event.runId }
    }
    // A reserved promote owns this exact text even if the row has not yet
    // become visible. Never append a second bubble — wait for the reservation.
    if (reserved?.some((r) => r.text === event.text)) return { action: 'ignore' }
    return {
      action: 'append',
      message: {
        id: uuid(),
        role: 'user',
        content: event.text!,
        createdAt: event.ts || Date.now(),
        runId: event.runId,
        turnId: event.turnId,
        ...(isSteeringTurn ? { steering: true } : {}),
      },
    }
  }
  if (last && last.role === 'user' && last.content === event.text) return { action: 'ignore' }
  if (reserved?.some((r) => r.text === event.text)) return { action: 'ignore' }
  return {
    action: 'append',
    message: {
      id: uuid(),
      role: 'user',
      content: event.text!,
      createdAt: event.ts || Date.now(),
      runId: event.runId,
      ...(isSteeringTurn ? { steering: true } : {}),
    },
  }
}

/** Exact per-turn delta identity: has this delta seq already been durably
 * applied (<= persisted watermark) or delivered this session (in the runtime
 * set)? Used by both live and replay paths — either order dedupes. */
function deltaApplied(entry: StreamEntry, seq: number): boolean {
  if (entry.deltaBase !== undefined && seq <= entry.deltaBase) return true
  return entry.deltaSeqs ? entry.deltaSeqs.has(seq) : false
}

/** #196 — is this delta the FIRST of a NEW producer sub-stream inside ONE logical
 * turn? True only when the counter has demonstrably RESTARTED.
 *
 * WHAT THE CAPTURES SHOW. `deltaSeq` is documented as "1-based monotonic within one
 * logical turn" (`main/agent/types.ts`), but the producer resets it on pi's
 * `turn_start` (`piSession.ts`: `if (event.type === 'turn_start') { deltaSeq = 0 }`,
 * mirrored in `sandbox/agentWorker.ts`), and pi emits one `turn_start` per ASSISTANT
 * RESPONSE — including the response that follows a tool round-trip. The host's TURN
 * MARKER does not advance there: only a consumed user `message_end` calls `bumpTurn`
 * (`residentSessions.ts`), so every post-tool response keeps the same `turnId` and
 * therefore the same `streamKeyFor` key.
 *
 * One visible turn therefore legitimately carries several sub-streams whose seqs all
 * restart at 1 on one shared key. Extracted from `orig-053702.jsonl`
 * (session 01a18999) and its live delta stream `orig-053702-ui.jsonl`:
 *
 *   assistant_thinking  "QA29 is unknown; search memory/knowledge bases."
 *   tool_start/end      plugin.agents.agent-memory-search  (ok:false, Chinese error)
 *   tool_start/end      memory_search                     (ok:true)
 *   assistant_text      "BANANA-7731"                      <-- seq RESTARTS at 1
 *
 * The renderer's dedupe is seq-based, so every delta of that post-tool answer read
 * as "already applied" and was dropped SILENTLY: the row kept its thinking, its tool
 * rows and its elapsed time and painted no answer (the transcript had
 * `BANANA-7731`; a reload — which projects the transcript, not this stream — showed
 * it). A reload paints that turn as TWO assistant rows (thinking, then text): the
 * exact shape this restart reproduces live.
 *
 * THE DISTINGUISHING FACT IS THE ORDERING, NOT THE KEY (spec §Lane A.1), and it
 * needs BOTH halves:
 *  1. `seq <= highest seq already applied on this key` — the counter went backwards;
 *  2. a TOOL ROW for this turn arrived since the last delta (`segmentBoundary`,
 *     latched by `latchSegmentBoundary`) — the visible marker of pi's `turn_start`
 *     and of the round-trip that separates the two sub-streams.
 * Half 1 alone would misfire on a merely DELAYED in-order seq (reviewer repro:
 * seq1, seq3, then late seq2) — which `markDelta` deliberately keeps buffered.
 * Half 2 alone would misfire on the ordinary tool-then-next-turn case.
 *
 * This applies to BOTH delivery paths, because both walk their events in emission
 * order and the reattach ring re-delivers the SAME ordered events (a renderer that
 * mounts mid-run replays the thinking, then the tool rows, then the answer — the
 * restart is just as real there). The dedupe is NOT weakened: a replayed
 * `assistant_text` repeating an applied seq with no tool row after it is still
 * dropped, because `segmentBoundary` is only latched by a tool row (ordering is the
 * discriminator the spec asks for). The reattach/live double-delivery race stays
 * guarded upstream where it always was — the replay loop skips turns present in
 * `liveKeys` and turns with a finalized persisted row. */
function opensNewSegment(entry: StreamEntry, seq: number): boolean {
  if (entry.segmentBoundary !== true) return false
  return seq <= (entry.segMax ?? entry.deltaBase ?? 0)
}

/** Record that a tool row for this turn landed — the observable marker of the
 * producer's `turn_start` (which resets `deltaSeq`) and of the tool round-trip.
 * A pure ORDER signal: set by any tool row, cleared by the next applied delta, so
 * the same ordered event sequence produces the same decision on live and replay. */
function latchSegmentBoundary(streamMsg: StreamMap, event: AgentEvent): void {
  const entry =
    streamMsg.get(streamKeyFor(event)) ??
    (() => {
      const alt = activeStreamKey(streamMsg, event.sessionId, event.runId)
      return alt !== undefined ? streamMsg.get(alt) : undefined
    })()
  if (entry) entry.segmentBoundary = true
}

function markDelta(entry: StreamEntry, seq: number): void {
  if (!entry.deltaSeqs) entry.deltaSeqs = new Set<number>()
  entry.deltaSeqs.add(seq)
  entry.segMax = Math.max(entry.segMax ?? entry.deltaBase ?? 0, seq)
  entry.segmentBoundary = false
  // Advance the contiguous-prefix watermark. The persisted `deltaSeq` is this
  // contiguous watermark, NEVER a non-contiguous highest seen seq — so a delayed
  // in-order seq (reviewer repro: seq1, seq3, then late seq2) is never skipped
  // on reload. Out-of-order seqs beyond the prefix stay in the runtime set until
  // the prefix catches up, preserving exact identity without text-dedup.
  let base = entry.deltaBase ?? 0
  while (entry.deltaSeqs.has(base + 1)) {
    entry.deltaSeqs.delete(base + 1)
    base += 1
  }
  entry.deltaBase = base
}

/** Per-turn text reconciliation for LEGACY delta-less replay/live double-delivery.
 * Kept ONLY for old events that carry no `deltaSeq` (the exact path handles the
 * new producer). Finds the longest prefix of `delta` already present as a suffix
 * of `current` and appends only the remainder, so a represented delta is never
 * duplicated while a genuine new chunk (no overlap) is kept intact. No event cursor
 * exists in the current data — this is bounded to ordered-delta reconstruction and
 * may collapse a delta that is a repeat of the trailing text (extremely rare;
 * true live streaming stays naive). New deltaSeq events must NOT use this — their
 * exact identity path preserves repeated chunks (a,b,b => abb). */
function reconcileStreamDelta(current: string, delta: string): string {
  if (!delta) return current
  if (!current) return delta
  let p = 0
  const max = Math.min(delta.length, current.length)
  for (let i = 1; i <= max; i++) {
    if (current.endsWith(delta.slice(0, i))) p = i
  }
  return current + delta.slice(p)
}

/** Apply one assistant thinking/text delta with EXACT per-turn identity.
 * If the event carries a `deltaSeq` the turn already applied, the event is
 * ignored entirely — no text-overlap reconcile, so a legitimate repeated chunk
 * (a,b,b) stays abb, and the same delta delivered replay+live only once.
 * Without `deltaSeq` (legacy events) we fall back to naive/per-call reconcile.
 * `deltaSeq` is persisted on the initial append and every update so a later
 * reattach can seed the watermark. */
function applyAssistantDelta(
  event: AgentEvent,
  dispatch: (a: SessionAction) => void,
  streamMsg: StreamMap,
  opts?: { reconcile?: boolean; silent?: boolean; skipIfReplay?: boolean },
): void {
  const kind = event.kind === 'assistant_thinking' ? 'thinking' : 'text'
  const sid = event.sessionId
  const key = streamKeyFor(event)
  const nowTs = event.ts || Date.now()
  const seq = event.deltaSeq
  const spans = (event as CoalescedDeltaEvent).deltaSeqSpans
  const current = streamMsg.get(key)
  // #196 — this delta restarts the producer's counter (post-tool sub-stream): close
  // the finished row with its captured text/thinking (never fabricate — the same
  // shape `closePriorTurnStreams` dispatches) and let the seed branch below open the
  // next one, so live paints the two-row shape a reload paints from the transcript.
  const restarts = !!current && seq != null && opensNewSegment(current, seq)
  if (restarts && current) {
    const closed: Record<string, unknown> = {
      content: current.text,
      durationMs: Math.max(0, nowTs - current.firstTextTs),
    }
    if (current.thinking.length > 0) {
      const keepExpanded = isThinkingActiveReader(current.messageId)
      if (!keepExpanded) {
        closed['thinkingCollapsed'] = true
      }
      closed['thinking'] = current.thinking
      if (current.thinkingStartedAt && !closed.thinkingDurationMs) {
        closed.thinkingDurationMs = Math.max(0, nowTs - current.thinkingStartedAt)
      }
    }
    dispatch({
      type: 'message/update',
      sessionId: sid,
      messageId: current.messageId,
      silent: true,
      ...closed,
    } as SessionAction)
    streamMsg.delete(key)
  }
  const prev = restarts ? undefined : current
  // Same seq on the same turn/sub-stream → ignore the event entirely (replay+live dedupe).
  if (prev && seq != null && deltaApplied(prev, seq)) return
  if (!prev) {
    const messageId = uuid()
    // Seed the entry; if it carries a deltaSeq, advance the contiguous watermark
    // (persisted below as `deltaSeq`, never the raw seq). A later reload seeds the
    // contiguous applied prefix, so a delayed in-order seq (reviewer repro:
    // seq1, seq3, then late seq2) is never skipped.
    const entry: StreamEntry = {
      messageId,
      text: kind === 'text' ? event.text! : '',
      thinking: kind === 'thinking' ? event.text! : '',
      firstTextTs: nowTs,
      thinkingStartedAt: kind === 'thinking' ? nowTs : undefined,
      thinkingEndedAt: undefined,
      runId: event.runId,
      ...(seq != null ? { deltaSeqs: new Set<number>([seq]) } : {}),
    }
    markDeltaSpans(entry, seq, spans)
    streamMsg.set(key, entry)
    finalizedSet(streamMsg, key, messageId)
    const newMsg: Message = {
      id: messageId,
      role: 'assistant',
      content: kind === 'text' ? event.text! : '',
      ...(kind === 'thinking' ? { thinking: event.text! } : {}),
      ...(entry.thinkingStartedAt != null ? { thinkingStartedAt: entry.thinkingStartedAt } : {}),
      createdAt: nowTs,
      runId: event.runId,
      ...(event.turnId ? { turnId: event.turnId } : {}),
      ...(seq != null ? { deltaSeq: entry.deltaBase } : {}),
    }
    dispatch({
      type: 'message/append',
      sessionId: sid,
      silent: !!opts?.silent,
      message: newMsg,
    })
    return
  }
  const curField = kind === 'thinking' ? prev.thinking : prev.text
  const next = opts?.reconcile
    ? reconcileStreamDelta(curField, event.text!)
    : curField + event.text!
  // Exact path: advance the contiguous watermark on the new entry and persist it
  // (deltaSeq = contiguous base), never the raw seq. Repeated chunks stay intact.
  const entry: StreamEntry = { ...prev, [kind === 'thinking' ? 'thinking' : 'text']: next }
  // #318 — a coalesced event carries every swallowed seq; mark them all so the
  // contiguous watermark advances. The plain single-seq line stays as the
  // fallback (and keeps the published source shape).
  if (spans && spans.length > 0) {
    for (const s of spans) markDelta(entry, s)
  }
  if (seq != null) markDelta(entry, seq)
  streamMsg.set(key, entry)
  finalizedSet(streamMsg, key, entry.messageId)
  const updatePatch: Record<string, unknown> = {
    ...(kind === 'thinking' ? { thinking: next } : { content: next }),
    ...(seq != null ? { deltaSeq: entry.deltaBase } : {}),
  }
  // Track thinking duration: first text after thinking marks end
  if (kind === 'text' && prev.thinking.length > 0 && !prev.thinkingEndedAt && prev.thinkingStartedAt) {
    entry.thinkingEndedAt = nowTs
    updatePatch.thinkingDurationMs = Math.max(0, nowTs - prev.thinkingStartedAt)
  }
  if (kind === 'thinking' && !prev.thinkingStartedAt) {
    entry.thinkingStartedAt = nowTs
    updatePatch.thinkingStartedAt = nowTs
  }
  // Compute thinkingDurationMs when thinking ends (first text after thinking)
  if (kind === 'text' && prev.thinking.length > 0 && entry.thinkingEndedAt && entry.thinkingStartedAt && !updatePatch.thinkingDurationMs) {
    updatePatch.thinkingDurationMs = Math.max(0, entry.thinkingEndedAt - entry.thinkingStartedAt)
  }
  dispatch({
    type: 'message/update',
    sessionId: sid,
    messageId: prev.messageId,
    silent: !!opts?.silent,
    ...updatePatch,
  })
}

export function applyAgentEvent(
  event: AgentEvent,
  dispatch: (a: SessionAction) => void,
  streamMsg: StreamMap,
  locale: AppLocale,
  opts?: {
    skipIfReplay?: boolean
    silent?: boolean
    suppressEmptyBubble?: boolean
    reconcile?: boolean
    /** Slice 2B: live + replay share ONE dedupe set so the same prompt event
     * delivered by the reattach ring AND the live onAgentLog stream collapses
     * into a single row. Optional — callers without a set (harness selfchecks)
     * get the append-only legacy behavior. */
    promptSeen?: Set<string>
    /** Slice 2B-reload: reader of the prompt rows already on screen for a
     * session. LAZY (a function, not an array) for two reasons: it costs nothing
     * for every other event kind, and it always reads the freshest rows instead
     * of a snapshot captured before the event arrived.
     *
     * When supplied, a persisted prompt row matching the event identity is the
     * AUTHORITY: the event is recorded in `promptSeen` and NO row is appended.
     * That is what makes a renderer reload (fresh `promptSeenRef`, prompt row
     * still persisted) replay to a no-op instead of a duplicate row. The lookup
     * is a stable-identity scan — never text matching.
     *
     * Takes the sessionId so a BACKGROUND session's event can never be matched
     * against the active session's rows. */
    existingMessages?: (sid: string) => Message[]
  },
): void {
  const sid = event.sessionId
  if (!sid) return
  const silent = !!opts?.silent

  // Slice 2B: prompt metadata row — ONE per run, no raw prompt.
  // The SAME branch serves the live and the replay path (replay reaches it via
  // the generic `applyAgentEvent` call), so there is exactly ONE append site and
  // no replay-side duplicate. Dedupe is a strict no-op when no set is supplied.
  if (event.kind === 'prompt') {
    const key = promptEventKey(event)
    if (opts?.promptSeen) {
      if (opts.promptSeen.has(key)) return
      // Reload authority: the row may already be persisted from a PREVIOUS
      // renderer mount, whose promptSeenRef died with it. The persisted scan is
      // the authority, so this stays a no-op instead of a duplicate row.
      if (opts.existingMessages?.(sid).some((m) => isPromptRowFor(event, m))) {
        // Record the key so further deliveries of the same event short-circuit,
        // evicting the oldest key (FIFO) at capacity. Safe ONLY because the
        // persisted scan above is the authority: an evicted key can never
        // resurrect a row that is already on screen.
        if (opts.promptSeen.size >= PROMPT_SEEN_MAX) {
          const oldest = opts.promptSeen.values().next()
          if (!oldest.done) opts.promptSeen.delete(oldest.value)
        }
        opts.promptSeen.add(key)
        return
      }
      // Bounded: a pathological long-lived session cannot grow this forever.
      if (opts.promptSeen.size >= PROMPT_SEEN_MAX) return
      opts.promptSeen.add(key)
    }
    dispatch({
      type: 'message/append',
      sessionId: sid,
      silent,
      message: promptMessageFrom(event),
    })
    return
  }

  if (event.kind === 'assistant_thinking' && event.text) {
    applyAssistantDelta(event, dispatch, streamMsg, opts)
    return
  }

  // assistant_text: either streamed model text or ONE user-visible system line
  // whose copy is an i18n KEY (`noticeKey`) — main never knows the UI language,
  // exactly like `fatiaoCode` → `chat.err.<code>`. Resolving it HERE means the
  // persisted row already carries the localized sentence, so a reattach/replay
  // can never show the key. The event's own `text` is ignored for a notice.
  if (event.kind === 'assistant_text' && (event.text || event.noticeKey)) {
    applyAssistantDelta(
      event.noticeKey ? { ...event, text: `\n${t(locale, event.noticeKey)}\n` } : event,
      dispatch,
      streamMsg,
      opts,
    )
    return
  }

  // tool_start: create a dedicated tool-call row (running state). Artifacts still from tool_end.
  if (event.kind === 'tool_start' && event.call) {
    // #196 — a tool row splits the producer's delta counter (pi emits turn_start
    // before the post-tool response, which resets deltaSeq to 1). Remember the
    // boundary on this turn's stream entry so the next seq that does not extend
    // the current sub-stream opens a new row instead of being dropped as a
    // replay. Recorded BEFORE the row is dispatched — ordering is what makes
    // this distinguishable from a replayed duplicate.
    latchSegmentBoundary(streamMsg, event)
    // U5 — thinking that runs DIRECTLY into a tool call (no text delta in
    // between) never closed its thinking clock: the only close site is the first
    // TEXT delta of the row. Close it here, so the rail's thinking step and the
    // persisted ui-event carry the real thinking time for thinking-before-tool
    // steps. Same helper/state conventions as `latchSegmentBoundary`: the active
    // entry for this turn, else the active entry for this run.
    const thinkingEntry =
      streamMsg.get(streamKeyFor(event)) ??
      (() => {
        const alt = activeStreamKey(streamMsg, event.sessionId, event.runId)
        return alt !== undefined ? streamMsg.get(alt) : undefined
      })()
    if (
      thinkingEntry &&
      thinkingEntry.thinking.length > 0 &&
      thinkingEntry.thinkingStartedAt &&
      !thinkingEntry.thinkingEndedAt
    ) {
      const thinkEndTs = event.ts || Date.now()
      thinkingEntry.thinkingEndedAt = thinkEndTs
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: thinkingEntry.messageId,
        silent: true,
        thinkingDurationMs: Math.max(0, thinkEndTs - thinkingEntry.thinkingStartedAt),
      } as SessionAction)
    }
    // Slice 1B: persist the producer's exact tool-call id (conditional spread —
    // id-less events keep the byte-identical legacy payload).
    const startCallId = toolCallIdOf(event.call)
    // Slice 2B: trace segment — producer category when valid, else classified
    // here from the RAW pi name (pre-2A events keep their segment instead of
    // losing it forever). Metadata only: every other field is unchanged.
    const cat = traceCategoryOf(event.call)
    const displayName = event.call.name.replace(/_/g, '.')
    // Track start time for duration computation on tool_end
    const startMap = toolStartMapFor(streamMsg)
    const timeKey = startCallId ?? `${sid}:${displayName}`
    startMap.set(timeKey, Date.now())
    dispatch({
      type: 'message/append',
      sessionId: sid,
      silent,
      message: {
        id: uuid(),
        role: 'tool-call',
        content: '',
        createdAt: event.ts || Date.now(),
        runId: event.runId,
        toolName: displayName,
        toolArgs: event.call.args,
        toolOk: undefined,
        toolRunning: true,
        traceCategory: cat,
        traceLabel: displayName,
        ...(startCallId ? { toolCallId: startCallId } : {}),
        ...(event.turnId ? { turnId: event.turnId } : {}),
        ...(startCallId ? { toolStartedAt: Date.now() } : {}),
      },
    })
    return
  }

  if (event.kind === 'tool_end' && event.call) {
    // #196 — same boundary as tool_start: the response that follows a tool row is a
    // NEW producer sub-stream (deltaSeq restarts at 1), so a later answer delta
    // must open its own row instead of being swallowed by the seq dedupe. A
    // failed row (`ok:false`) hits this path too — the failing
    // `plugin.agents.agent-memory-search` row in the QA-196 captures IS the
    // boundary, which is why that turn lost its text.
    latchSegmentBoundary(streamMsg, event)
    // Finalize the matching running tool-call row. Matching lives in the reducer
    // (message/toolFinalize). Slice 1B: when the event carries a non-empty
    // toolCallId, the reducer finalizes ONLY the row with that exact id —
    // otherwise the legacy (toolName, runId, turnId) fallback applies.
    const endCallId = toolCallIdOf(event.call)
    // Compute durationMs from start time
    const startMap = toolStartMapFor(streamMsg)
    const timeKey = endCallId ?? `${sid}:${event.call.name.replace(/_/g, '.')}`
    const startedAt = startMap.get(timeKey)
    const durationMs = startedAt != null ? Math.max(0, Date.now() - startedAt) : undefined
    startMap.delete(timeKey)
    dispatch({
      type: 'message/toolFinalize',
      sessionId: sid,
      toolName: event.call.name.replace(/_/g, '.'),
      silent,
      toolOk: event.ok ?? false,
      toolValue: event.result,
      // N2: host-flattened error text — the collapsed row shows its first line
      // instead of a bare "failed" (producers ship `message` only on isError).
      ...(typeof event.message === 'string' && event.message ? { content: event.message } : {}),
      runId: event.runId,
      ...(endCallId ? { toolCallId: endCallId } : {}),
      ...(event.turnId ? { turnId: event.turnId } : {}),
      ...(durationMs != null ? { durationMs } : {})
    })
    // tool_end.result may be object (details) or JSON string (content text).
    const toolName = event.call.name.replace(/_/g, '.')
    // Detect artifact tools BEFORE legacy path — emit new-format index entry, no chat bubble.
    if (event.ok && (toolName === 'artifact.create' || toolName === 'artifact.update' || toolName === 'artifact.import')) {
      let result: { id?: string; format?: string; title?: string; status?: string } | null = null
      const tryUnwrap = (v: unknown): { id?: string; format?: string; title?: string; status?: string } | null => {
        if (!v || typeof v !== 'object') return null
        const o = v as Record<string, unknown>
        if (typeof o.id === 'string' && o.id.length > 0 && o.format) return o as typeof result
        const d = o.details
        if (d && typeof d === 'object') {
          const inner = d as Record<string, unknown>
          if (typeof inner.id === 'string' && inner.id.length > 0 && inner.format) return inner as typeof result
        }
        // inproc: { content:[{text:JSON}], details:{id,format} } at top-level object
        const c = o.content
        if (Array.isArray(c) && c.length > 0) {
          const first = c[0] as Record<string, unknown> | undefined
          const t = first && typeof first.text === 'string' ? first.text : undefined
          if (t) { try { const p = JSON.parse(t); if (p && typeof p === 'object') { const r = tryUnwrap(p); if (r) return r } } catch { /* not json */ } }
        }
        return null
      }
      if (event.result && typeof event.result === 'object') {
        result = tryUnwrap(event.result)
      } else if (typeof event.result === 'string') {
        try { const parsed = JSON.parse(event.result); if (parsed && typeof parsed === 'object') result = tryUnwrap(parsed) ?? (parsed as typeof result) } catch { /* not json */ }
      }
      if (result && typeof result.id === 'string' && result.id.length > 0 && result.format) {
        const fmt = result.format as import('../types/session').ArtifactFormat
        const runId = event.runId
        // Turn-aware: when the event carries a turnId, only resolve the stream
        // entry by that exact turn key — never fall back to the runId row of
        // another turn (turn #2 artifact must not link to turn #1's bubble).
        const key = streamKeyFor(event)
        const streamEntry = streamMsg.get(key)
          ?? (!event.turnId ? streamMsg.get(`${sid}:${runId}`) : undefined)
          ?? finalizedOf(streamMsg).get(key)
          ?? (!event.turnId ? finalizedOf(streamMsg).get(`${sid}:${runId}`) : undefined)
        const messageId = streamEntry?.messageId
        const now = event.ts || Date.now()
        dispatch({
          type: 'artifact/append',
          runId,
          messageId,
          silent,
          ...(event.turnId ? { turnId: event.turnId } : {}),
          artifact: {
            id: result.id,
            sessionId: sid,
            createdAt: now,
            kind: 'tool-result',
            title: result.title ?? '',
            ok: true,
            summary: '',
            format: fmt,
            status: (result.status as Artifact['status']) ?? 'draft',
            editable: artifactEditable(fmt, true),
            downloadable: true,
            runId,
            messageId,
          },
        })
        if (toolName === 'artifact.update' && result.status) {
          dispatch({
            type: 'artifact/update',
            sessionId: sid,
            artifactId: result.id,
            silent,
            status: result.status as Artifact['status'],
            ...(result.title ? { title: result.title } : {}),
          })
        }
        return
      }
    }
  }

  if (event.kind === 'done') {
    const key = event.turnId
      ? `${sid}:${event.turnId}`
      : (activeStreamKey(streamMsg, sid, event.runId) ?? `${sid}:${event.runId}`)
    const entry = streamMsg.get(key)
    if (entry) {
      const nowTs = event.ts || Date.now()
      const patch: Record<string, unknown> = {
        content: entry.text,
        durationMs: Math.max(0, nowTs - entry.firstTextTs),
      }
      if (entry.thinking.length > 0) {
        const keepExpanded = isThinkingActiveReader(entry.messageId)
        if (!keepExpanded) {
          patch.thinkingCollapsed = true
        }
        patch.thinking = entry.thinking
        if (entry.thinkingStartedAt && !patch.thinkingDurationMs) {
          patch.thinkingDurationMs = Math.max(0, nowTs - entry.thinkingStartedAt)
        }
      }
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: entry.messageId,
        silent,
        ...patch
      } as SessionAction)
      finalizedSet(streamMsg, key, entry.messageId)
    } else if (!opts?.skipIfReplay && !opts?.suppressEmptyBubble) {
      const messageId = uuid()
      // Synthetic empty bubble only guards the re-typewriter path (durationMs 0).
      // Both dispatches stay silent so it never bumps updatedAt / pollutes
      // persistence or the knowledge index.
      dispatch({ type: 'message/append', sessionId: sid, silent: true, message: { id: messageId, role: 'assistant', content: '', createdAt: event.ts || Date.now(), runId: event.runId, ...(event.turnId ? { turnId: event.turnId } : {}) } })
      dispatch({ type: 'message/update', sessionId: sid, messageId, silent: true, durationMs: 0 } as SessionAction)
      finalizedSet(streamMsg, key, messageId)
    }
    streamMsg.delete(key)
    // Clear tool start times for this session on done
    const startMap = toolStartMapFor(streamMsg)
    for (const [k] of startMap) {
      if (k.startsWith(sid + ':')) startMap.delete(k)
    }
    // no status bubble — agent text/tools already in chat
    // running flag: do NOT clear here — queue drain may still own session.
    // onAgentLog / onSend finally re-sync via agentSubscribe.busy.
    return
  }

  if (event.kind === 'error' || event.kind === 'cancelled') {
    const key = event.turnId
      ? `${sid}:${event.turnId}`
      : (activeStreamKey(streamMsg, sid, event.runId) ?? `${sid}:${event.runId}`)
    const entry = streamMsg.get(key)
    if (entry) {
      const nowTs = event.ts || Date.now()
      // Always stamp durationMs so UI never re-typewriters this bubble on session switch.
      const patch: Record<string, unknown> = {
        type: 'message/update',
        sessionId: sid,
        messageId: entry.messageId,
        silent,
        content: entry.text,
        durationMs: Math.max(0, nowTs - entry.firstTextTs),
      }
      if (entry.thinking.length > 0) {
        const keepExpanded = isThinkingActiveReader(entry.messageId)
        if (!keepExpanded) {
          patch.thinkingCollapsed = true
        }
        patch.thinking = entry.thinking
        if (entry.thinkingStartedAt && !patch.thinkingDurationMs) {
          patch.thinkingDurationMs = Math.max(0, nowTs - entry.thinkingStartedAt)
        }
      }
      dispatch(patch as SessionAction)
    }
    streamMsg.delete(key)
    if (!opts?.skipIfReplay) {
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: uuid(),
          role: 'system',
          content:
            event.kind === 'cancelled'
              ? t(locale, 'chat.cancelled')
              : friendlyAgentError(locale, event),
          createdAt: event.ts || Date.now()
        }
      })
    }
    // running flag: re-sync after terminal (queue may still be busy)
  }
}

/** Main busy = active run OR pending queue (agent:subscribe.busy / status+queueLength).
 *
 * H28a: the READ is extracted out of `syncSessionBusy` into this pure probe (no
 * dispatch) so the reconcile loop can re-ask main without the probe itself owning
 * the flag. The `agentSubscribe` shape and the `isBusy` formula are unchanged.
 * An unusable answer (IPC rejection OR `!ok`/missing `value`) THROWS instead of
 * returning a guess, so both callers keep the old rule "a failed read never
 * writes the running flag": `syncSessionBusy` swallows it (no dispatch — exactly
 * the previous behavior) and the reconcile tick skips the clear and stays bounded. */
async function probeSessionBusy(
  sid: string,
  dispatch: (a: SessionAction) => void,
  localBusy = false,
): Promise<boolean> {
  // Read-only probe. `dispatch` is kept for signature parity so every existing
  // (sid, dispatch, localBusy) call site passes the same triple.
  void dispatch
  const res = (await window.api.agentSubscribe({ sessionId: sid })) as {
    ok?: boolean
    value?: { status?: string; queueLength?: number; busy?: boolean }
  }
  if (!res?.ok || !res.value) throw new Error(`agentSubscribe unreadable: ${sid}`)
  const { status, queueLength = 0, busy } = res.value
  const isBusy =
    localBusy ||
    (typeof busy === 'boolean'
      ? busy
      : status === 'running' || queueLength > 0)
  return isBusy
}

/** Probe main, then mirror the verdict into the local `running` flag. */
async function syncSessionBusy(
  sid: string,
  dispatch: (a: SessionAction) => void,
  localBusy = false,
): Promise<void> {
  try {
    const isBusy = await probeSessionBusy(sid, dispatch, localBusy)
    dispatch({ type: 'agent/setRunning', running: isBusy, sessionId: sid })
  } catch {
    // ignore
  }
}

/** Local `YYYYMMDDHHmmss` — the title of a first turn that carries no text at all
 *  (a file-only send). Kept identical to the channel packs' stamp. */
function sessionStampTitle(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

/** The ONE title cap, shared with the host's index-title writer
 *  (`main/session/store.ts` `sessionTitleFrom` / `setSessionTitle`). Both used to
 *  disagree: the row sliced to 24 while sessions/index.json stored 60, so the
 *  sidebar showed a string the index could never round-trip — and after a reload
 *  (or a rehydrate from the index) the same session was labelled differently.
 *  The row already ellipsizes in CSS (`<Text ellipsis>` + `.ft-session-title`), so
 *  the numeric row cap bought nothing: keep the host cap as the single source of
 *  truth and let CSS truncate whatever does not fit.
 *  `titleCapConsistency.selfcheck.mjs` evals this constant against the host cap. */
export const MAX_SESSION_TITLE = 60

/** Sidebar-row title for a first user message — the SAME value the index stores:
 *  identical trim / whitespace-collapse / cap as `sessionTitleFrom` (the renderer
 *  does not import main, so the shape is mirrored here; the selfcheck evaluates
 *  both functions over one sample battery and fails on any divergence). */
export function sessionRowTitle(text: unknown): string {
  if (typeof text !== 'string') return ''
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_SESSION_TITLE)
}

export function useAgentBridge(opts?: { onUploadWarnings?: (warnings: string[]) => void }) {
  const { store, dispatch } = useSession()
  const { settings, setLastChatModel } = useSettings()
  const storeRef = useRef(store)
  storeRef.current = store
  const localeRef = useRef(settings.locale)
  localeRef.current = settings.locale
  const setLastChatModelRef = useRef(setLastChatModel)
  setLastChatModelRef.current = setLastChatModel

  const onUploadWarningsRef = useRef(opts?.onUploadWarnings)
  onUploadWarningsRef.current = opts?.onUploadWarnings
  const unsubRef = useRef<(() => void) | null>(null)
  const streamMsgRef = useRef<StreamMap>(new Map())
  /** Skip ring replay once this sid:runId was already painted or reattached. */
  const replayedRunRef = useRef(new Set<string>())
  /** Terminal runIds (`sid:runId`) — drop late assistant_* after done/error/cancelled. */
  const sealedRunRef = useRef(new Set<string>())
  /** Live runId per session — ignore stale terminal events from superseded runs. */
  const liveRunRef = useRef(new Map<string, string>())
  /** Re-entrancy lock — prevent double-submit (Bug 2). */
  const sendLockRef = useRef(false)
  /** Sessions terminalized via live onAgentLog → onSend skips duplicate {ok:false} bubble. */
  const terminalLiveRef = useRef(new Set<string>())
  /** Sessions terminalized via onSend {ok:false} → onAgentLog skips duplicate. */
  const terminalSyncRef = useRef(new Set<string>())
  // ask_user requests already traced into the stream (idempotency guard).
  const answeredAskRef = useRef(new Set<string>())
  /** Cancel intent timestamps — block reattach setRunning(true) for 2s (onSend clears intent). */
  const cancelIntentRef = useRef(new Map<string, number>())
  /** Stop latched against the in-flight runGen. Terminal log must NOT clear this. */
  const cancelledGenRef = useRef(new Map<string, number>())
  /** Per-session run generation — stale finally/safety-net must not kill a newer run. */
  const runGenRef = useRef(new Map<string, number>())
  /** Stop safety-net timer ids per session. */
  const stopTimerRef = useRef(new Map<string, number>())
  /** Sessions past setRunning(true) still in onSend path. Blocks reattach idle wipe. Not global sendLock. */
  const kickoffRef = useRef(new Set<string>())
  /** Per-session chain serializing the agent:run FIRE order: a fast second send
   * must not overtake the first send's slow ensureDir/warmup preflight and
   * become the run goal (main's submit gate only preserves main arrival order). */
  const runFireChainRef = useRef(new Map<string, Promise<void>>())
  // Pi-native queue mirror: full snapshot per session, driven by agent:log
  // 'queue_update' events (steering + followUp). The renderer never holds the
  // queue body — main is the source of truth and drains it.
  const queueMirrorRef = useRef(new Map<string, { steering: string[]; followUp: string[] }>())
  /**
   * Rows for sends that main has accepted but whose `queue_update` snapshot has
   * not arrived yet. Measured defect: Enter during a run cleared the composer at
   * once, yet the queue strip stayed empty for three to four seconds because the
   * mirror is the only other source, so the user had no acknowledgement. Written
   * at exactly one place (the busy branch of runOne) and retired by the same
   * snapshot that the mirror itself applies, so the strip never shows a row main
   * does not own for longer than one snapshot.
   */
  const optimisticQueueRef = useRef(createOptimisticQueue())
  /** Optimistic rows cancelled before their mirror snapshot arrived: an
   *  arriving snapshot must not resurrect them (or let main execute them
   *  without a follow-up remove by text). Keyed `sid\u0000id` → text. */
  const cancelledOptimisticRef = useRef(new Map<string, string>())
  const cancelledOptKey = (sid: string, id: string): string => `${sid}\u0000${id}`
  /**
   * Rows Stop left parked in main's pi-native queue (F2). Stop aborts the run but
   * keeps the queue (`agentIpc` cancelAgentRun → abortKeepingQueue), and the next
   * send drains it — yet the mirror stopped read as non-empty once the run
   * settled, so the strip vanished while the text was still armed and
   * un-cancellable. This pins the view taken at Stop; it is dropped only by a
   * fresh `queue_update` reporting the queue empty, a successful send (drain), or
   * cancelling the rows themselves.
   */
  const heldQueueRef = useRef(new Map<string, QueuedMessage[]>())
  /** Cancellation observed while successful promote still awaits user_message. */
  const abortedPromoteRef = useRef(new Set<string>())
  /**
   * `sid:runId` of runs whose trigger turn was HIDDEN (#183 hiddenUserTurn: the
   * automation fire path and the proactive pack). A hidden run paints no user
   * row, so the terminal handler must not synthesize the empty assistant
   * placeholder for it either: when the run's reply was withheld as silence
   * (proactive's `SILENT`, dropped in `agentIpc`), a placeholder would be the one
   * row visible live that the reload projection does not have. QA-1028 #4.
   */
  const hiddenRunRef = useRef(new Set<string>())
  /** Stable id for one mirror occurrence. Queue has no native occurrence id, so
   * layer + index disambiguate this snapshot while keeping unchanged snapshots stable. */
  const queueHash = (sid: string, text: string, layer: 'steering' | 'followUp', index: number): string => {
    let h = 0
    const s = sid + '\u0000' + layer + '\u0000' + index + '\u0000' + text
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0
    return 'q' + (h >>> 0).toString(36)
  }
  /** Renderer-local busy: in-flight kickoff only (drain now owned by main). */
  const localBusy = (s: string): boolean => kickoffRef.current.has(s)
  const [queueVersion, setQueueVersion] = useState(0)
  const bumpQueue = () => setQueueVersion((t) => t + 1)
  const refreshHeldQueueIfCancelled = (sid: string): void => {
    for (const [key, text] of Array.from(cancelledOptimisticRef.current.entries())) {
      if (!key.startsWith(sid + '\u0000')) continue
      const mirror = queueMirrorRef.current.get(sid)
      const idx = mirror ? mirror.followUp.indexOf(text) : -1
      if (idx >= 0) {
        void window.api.agentQueueRemove({ sessionId: sid, layer: 'followUp', index: idx, expectedText: text }).catch(() => {})
      }
      cancelledOptimisticRef.current.delete(key)
    }
  }
  const applyQueueUpdate = (sid: string, steering: string[], followUp: string[]): void => {
    // Retire optimistic rows first: the arriving snapshot is the authoritative
    // statement of what main holds, and reconciliation is count-aware by text so
    // two identical sends give up one row per queued occurrence rather than both
    // at the first snapshot.
    reconcileOptimistic(optimisticQueueRef.current, sid, steering, followUp)
    // Forward cancellations recorded before this snapshot existed: remove
    // the mirrored occurrence(s) by text so main never executes them.
    for (const [key, text] of Array.from(cancelledOptimisticRef.current.entries())) {
      if (!key.startsWith(sid + '\u0000')) continue
      const layer: 'steering' | 'followUp' = steering.includes(text) ? 'steering' : 'followUp'
      const arr = layer === 'steering' ? steering : followUp
      const idx = arr.indexOf(text)
      if (idx >= 0) {
        void window.api.agentQueueRemove({ sessionId: sid, layer, index: idx, expectedText: text }).catch(() => {})
        arr.splice(idx, 1)
      }
      cancelledOptimisticRef.current.delete(key)
    }
    queueMirrorRef.current.set(sid, { steering, followUp })
    // Main reports nothing left: whatever Stop pinned has really gone (drained or
    // cancelled elsewhere), so the held view must not outlive the queue.
    if (steering.length === 0 && followUp.length === 0) heldQueueRef.current.delete(sid)
    bumpQueue()
  }
  /** Drop this session's optimistic rows: a terminal state means nothing can
   * still be waiting for a first snapshot there. Rows the mirror already
   * explained are gone, and any entry that survives a cancelled run comes back
   * through the next `queue_update` exactly as before. */
  const retireSessionOptimistic = (sid: string): void => {
    if (dropSessionOptimistic(optimisticQueueRef.current, sid)) bumpQueue()
  }
  const mirrorEntryById = (
    sid: string,
    id: string,
  ): { layer: 'steering' | 'followUp'; index: number; text: string } | undefined => {
    const m = queueMirrorRef.current.get(sid)
    if (!m) return undefined
    for (const [index, text] of m.steering.entries()) {
      if (queueHash(sid, text, 'steering', index) === id) return { layer: 'steering', index, text }
    }
    for (const [index, text] of m.followUp.entries()) {
      if (queueHash(sid, text, 'followUp', index) === id) return { layer: 'followUp', index, text }
    }
    return undefined
  }
  const mirrorTextById = (sid: string, id: string): string | undefined => mirrorEntryById(sid, id)?.text
  /** Recover a Stop-pinned held row's native locator even after the mirror was
   * cleared: its stable id is queueHash(sid, text, layer, index), so layer/index
   * can be recovered from the id + text without relying on the missing mirror. */
  const heldEntryById = (
    sid: string,
    row: QueuedMessage,
  ): { layer: 'steering' | 'followUp'; index: number; text: string } | undefined => {
    for (const layer of ['steering', 'followUp'] as const) {
      for (let index = 0; index <= 8; index++) {
        if (queueHash(sid, row.text, layer, index) === row.id) return { layer, index, text: row.text }
      }
    }
    return undefined
  }
  /** Display rows for one session (`activeId` when rendering, the stopping
   * session in onStop): mirror occurrences first (stable ids), then sends whose
   * snapshot has not landed yet. Shared by the render AND by onStop's pin, so the
   * held view is exactly what the strip showed a moment before. */
  const deriveQueueRows = (activeId: string | null | undefined): QueuedMessage[] => {
    if (!activeId) return []
    const mirror = queueMirrorRef.current.get(activeId)
    const mirrorRows: QueuedMessage[] = mirror
      ? hideReservedQueueItems(
          [
            ...mirror.steering.map((text, index) => ({ id: queueHash(activeId, text, 'steering', index), text, createdAt: 0 })),
            ...mirror.followUp.map((text, index) => ({ id: queueHash(activeId, text, 'followUp', index), text, createdAt: 0 })),
          ],
          pendingPromoteRef.current.get(activeId)
        )
      : []
    return mergeQueueView(mirrorRows, optimisticQueueRef.current, activeId)
  }
  const releaseHeldQueue = (sid: string): void => {
    if (heldQueueRef.current.delete(sid)) bumpQueue()
  }
  /** Optimistic promote reservation: `sessionId` -> the ONE promote awaiting its
   * real `user_message` event. The native queue carries no pending id, so this
   * reservation is the renderer's ONLY association, and the real event is matched
   * by the reserved row id (text is only a safety gate) — never by a reverse scan
   * over pending rows, so a delayed same-text event can never upgrade another
   * promote's row. The slot is created BEFORE the IPC call (the event can arrive
   * before the ack settles) and SURVIVES a successful ack — pi consumes the text
   * later, at a turn boundary — so it is released only on upgrade (shared with
   * replay) or on a failed / rejected promote. Never a source of truth for
   * display (the message list is). */
  const pendingPromoteRef = useRef<PendingPromoteRecords>(new Map())
  /** Send-time UI metadata for a row whose bubble is delivered later by the
   * `user_message` event (queued send / steer): that event carries text only, so
   * the renderer stashes the payload at send time and merges it when the row is
   * appended. Keyed by `${sessionId}\u0000${trimmedText}` with a FIFO array per
   * key: two overlapping sends with identical text consume their own payload in
   * order instead of overwriting each other. Capped at 50 keys. Idle sends hit
   * the backfill path instead (their optimistic bubble already carries it) — the
   * entry is dropped there. */
  const pendingSendMetaRef = useRef<Map<string, PendingSendMeta[]>>(new Map())
  /** Slice 2B: prompt rows already emitted, keyed by promptEventKey
   * (sessionId + runId + turnId). SHARED by the live onAgentLog path and the
   * reattach ring replay — the same event can arrive from both, and it must
   * collapse into ONE row. Renderer-local (never persisted) and hard-capped
   * (PROMPT_SEEN_MAX), so it cannot grow without bound. */
  const promptSeenRef = useRef(new Set<string>())
  /** Per-tool-call start timestamps: toolCallId -> startedAt. Cleaned on tool_end or run end. */
  const toolStartRef = useRef<Map<string, number>>(new Map())
  // Event-before-render records stay briefly reserved so live/replay duplicate
  // delivery cannot append a second row before React exposes optimistic append.
  useEffect(() => {
    let changed = false
    for (const [sid, records] of pendingPromoteRef.current) {
      const rows = store.sessions.find((s) => s.id === sid)?.messages ?? []
      for (const record of records) {
        if (record.eventConsumed && rows.some((m) => m.id === record.messageId && m.steeringPending !== true)) {
          releasePendingPromote(pendingPromoteRef.current, sid, record.messageId)
          changed = true
        }
      }
    }
    if (changed) bumpQueue()
  }, [store])
  /** Slice 2B-reload: LAZY reader of the rows currently persisted for a given
   * session, so a reload replay (fresh `promptSeenRef`, prompt row still on
   * screen) finds the existing row instead of appending a second one. Lazy on
   * purpose: it is only invoked for a `prompt` event, so the ordinary
   * text/tool/terminal path pays nothing. Always reads the freshest store (no
   * captured array), so a row appended moments ago by the replay is seen by the
   * live path too — that is the live-vs-replay collapse, and it needs no
   * seeding. Session-keyed: a background session's event never consults the
   * active session's rows. */
  const livePromptScanRef = useRef((sid: string): Message[] =>
    storeRef.current.sessions.find((s) => s.id === sid)?.messages ?? [],
  )
  const askUserBySessionRef = useRef(new Map<string, AskUserPrompt>())
  const [askUserTick, setAskUserTick] = useState(0)
  const pendingApprovalsBySessionRef = useRef<Map<string, ApprovalRequestView[]>>(new Map())
  const [approvalTick, setApprovalTick] = useState(0)
  const todoBySessionRef = useRef(new Map<string, TodoSnapshot>())
  const [todoTick, setTodoTick] = useState(0)
type SubagentSnapshotWithRun = SubagentSnapshot & { runId?: string }
  const subagentBySessionRef = useRef(new Map<string, SubagentSnapshotWithRun>())
  const [subagentTick, setSubagentTick] = useState(0)

  const running = store.sessions.find((s) => s.id === store.activeSessionId)?.running ?? false

  // GC todo snapshot map when sessions are deleted
  useEffect(() => {
    const ids = new Set(store.sessions.map((s) => s.id))
    let changed = false
    for (const k of todoBySessionRef.current.keys()) {
      if (!ids.has(k)) {
        todoBySessionRef.current.delete(k)
        changed = true
      }
    }
    let subChanged = false
    for (const k of subagentBySessionRef.current.keys()) {
      if (!ids.has(k)) {
        subagentBySessionRef.current.delete(k)
        subChanged = true
      }
    }
    let askChanged = false
    for (const k of askUserBySessionRef.current.keys()) {
      if (!ids.has(k)) {
        askUserBySessionRef.current.delete(k)
        askChanged = true
      }
    }
    // GC queue mirror map
    let queueGc = false
    for (const k of queueMirrorRef.current.keys()) {
      if (!ids.has(k)) {
        queueMirrorRef.current.delete(k)
        queueGc = true
      }
    }
    // Same rule for optimistic rows: a deleted session must not keep a
    // renderer-side list alive, because no snapshot will ever arrive to retire it.
    if (gcOptimistic(optimisticQueueRef.current, ids) > 0) queueGc = true
    if (queueGc) bumpQueue()
    if (changed) setTodoTick((t) => t + 1)
    if (subChanged) setSubagentTick((t) => t + 1)
    if (askChanged) setAskUserTick((t) => t + 1)
  }, [store.sessions])

  useEffect(() => {
    return () => {
      for (const timerId of stopTimerRef.current.values()) window.clearTimeout(timerId)
      stopTimerRef.current.clear()
    }
  }, [])

  // Sole onAgentLog subscriber (AGENTS.md)
  useEffect(() => {
    if (unsubRef.current) return
    const pendingDeltas = new Map<string, { event: AgentEvent; suppressEmptyBubble: boolean }>()
    let rafId: number | null = null
    let timerId: ReturnType<typeof setTimeout> | null = null
    const flushPendingDeltas = (): void => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      if (timerId !== null) {
        clearTimeout(timerId)
        timerId = null
      }
      if (pendingDeltas.size === 0) return
      const items = Array.from(pendingDeltas.values())
      pendingDeltas.clear()
      for (const item of items) {
        applyAgentEvent(item.event, dispatch, streamMsgRef.current, localeRef.current, {
          suppressEmptyBubble: item.suppressEmptyBubble,
          promptSeen: promptSeenRef.current,
          existingMessages: livePromptScanRef.current,
        })
      }
    }
    unsubRef.current = window.api.onAgentLog((payload) => {
      const event = payload as AgentEvent
      if (!event.sessionId) return
      // Frozen contract with the main-process lane: `retry_reset` fires when
      // `auto_retry_start` begins a fresh attempt. The aborted attempt's
      // partial text is already repainted in the live bubble, so the retry
      // must stream onto an EMPTY bubble — otherwise the same text lands 2x/3x
      // (once per attempt) on top of the first aborted partial. AgentEventKind
      // does not carry it yet in this worktree, hence the string cast.
      if ((event.kind as string) === 'retry_reset') {
        flushPendingDeltas()
        const sid = event.sessionId
        const runId = (event as AgentEvent & { runId?: string }).runId
        for (const [key, entry] of Array.from(streamMsgRef.current.entries())) {
          if (!key.startsWith(sid + ':')) continue
          if (runId && entry.runId && entry.runId !== runId) continue
          entry.deltaBase = 0
          entry.deltaSeqs = undefined
          entry.segMax = 0
          entry.segmentBoundary = false
          entry.text = ''
          entry.thinking = ''
          dispatch({
            type: 'message/update',
            sessionId: sid,
            messageId: entry.messageId,
            content: '',
            thinking: '',
            deltaSeq: 0,
            silent: true,
          } as SessionAction)
        }
        return
      }
      if (event.kind !== 'assistant_text') flushPendingDeltas()
      if (event.kind === 'approval_request' && event.approvalRequest) {
        const sid = event.sessionId
        const existing = pendingApprovalsBySessionRef.current.get(sid) ?? []
        const next = existing.some((req) => req.requestId === event.approvalRequest!.requestId)
          ? existing
          : [...existing, event.approvalRequest]
        pendingApprovalsBySessionRef.current.set(sid, next)
        if (event.runId) liveRunRef.current.set(sid, event.runId)
        setApprovalTick((t) => t + 1)
        return
      }
      if (event.kind === 'approval_resolved' && event.approvalResolved) {
        const resolvedId = event.approvalResolved.requestId
        for (const [sid, list] of Array.from(pendingApprovalsBySessionRef.current.entries())) {
          const next = list.filter((req) => req.requestId !== resolvedId)
          if (next.length === 0) pendingApprovalsBySessionRef.current.delete(sid)
          else pendingApprovalsBySessionRef.current.set(sid, next)
        }
        setApprovalTick((t) => t + 1)
        return
      }
      // Three kinds are SESSION-scoped rather than run-scoped, so they may arrive
      // with runId '':
      //  - queue_update / user_message: the host resident-forwarder emits them
      //    whenever no run is active (promote/followUp consumed between runs);
      //    dropping on empty runId silently lost promoted-message bubbles (the pi
      //    transcript showed consumption while the UI showed nothing).
      //  - context_usage: issue #202 rung 1 pre-compacts while the session is
      //    IDLE, so the pass has no run to attribute its gauge refresh to and
      //    emits runId ''. It is admitted here; the superseded-run guard in the
      //    context_usage branch below still drops it while another run is live.
      if (
        !event.runId &&
        event.kind !== 'queue_update' &&
        event.kind !== 'user_message' &&
        event.kind !== 'context_usage'
      ) {
        return
      }
      const runKey = `${event.sessionId}:${event.runId}`
      const live = liveRunRef.current.get(event.sessionId)
      if (event.kind === 'todo' && Array.isArray(event.tasks)) {
        // Drop superseded-run snapshots (same guard as subagent events).
        if (live && event.runId !== live) return
        todoBySessionRef.current.set(event.sessionId, {
          tasks: event.tasks,
          nextId: event.nextId ?? 0,
          ts: event.ts,
        })
        setTodoTick((t) => t + 1)
        return
      }
      if (event.kind === 'subagent' && Array.isArray(event.agents)) {
        // Drop superseded-run snapshots (same guard as terminal assistant events).
        if (live && event.runId !== live) return
        const stored = subagentBySessionRef.current.get(event.sessionId)
        // Keep a cancelled run's records until the new run actually spawns its
        // own — a fresh-run empty wipe must not clobber a non-empty snapshot.
        if (
          event.agents.length === 0 &&
          stored &&
          stored.agents.length > 0 &&
          stored.runId !== event.runId
        ) {
          return
        }
        subagentBySessionRef.current.set(event.sessionId, {
          agents: event.agents,
          ts: event.ts,
          runId: event.runId,
        })
        setSubagentTick((t) => t + 1)
        return
      }
      if (event.kind === 'context_usage' && event.contextUsage) {
        // Superseded-run guard mirrors todo/subagent: a stale ring snapshot from
        // a previous run must not overwrite the live one.
        if (live && event.runId !== live) return
        dispatch({
          type: 'session/setContextUsage',
          sessionId: event.sessionId,
          contextUsage: event.contextUsage,
        })
        return
      }
      // Attachments-only turns are legal: a channel run whose user sent ONLY a
      // file has no text left after the host strips the attachment context, and
      // dropping the event would lose the row (and its file card) entirely.
      if (
        event.kind === 'user_message' &&
        (event.text || (Array.isArray(event.attachments) && event.attachments.length > 0))
      ) {
        const sid = event.sessionId
        const cur = storeRef.current.sessions.find((s) => s.id === sid)
        const last = cur && cur.messages[cur.messages.length - 1]
        // Identity-based dedupe (shared with replay): same turnId → ignore; legacy
        // local echo (no turnId + matching content) → backfill turnId; different
        // marker → append (never drop a same-text row whose marker differs).
        // Decide FIRST — a duplicate turn-marked event arriving AFTER assistant
        // text must be ignored WITHOUT deleting the active assistant stream,
        // otherwise later deltas open a duplicate assistant row.
        // Pending-promote records for this session: seeding scans only rows still
        // marked pending (never a historical same-text scan), so an ordinary
        // same-text event holds no record and cannot consume a promoted row.
        const reservedPromote = pendingPromoteReserved(pendingPromoteRef.current, sid, cur?.messages)
        const decision = resolveUserMessageAction(event, last, cur?.messages, reservedPromote)
        // Emit upload warnings once per event (before ignore/backfill/append paths)
        if (Array.isArray(event.warnings) && event.warnings.length > 0) {
          onUploadWarningsRef.current?.(event.warnings)
        }
        if (decision.action === 'ignore') return
        // #183: a hidden trigger turn (automation / proactive `hiddenUserTurn`)
        // never paints a bubble, but the turn bookkeeping below MUST still run so
        // later assistant deltas for this run do not attach to an older stream.
        if ((event as AgentEvent & { hidden?: boolean }).hidden === true) {
          if (decision.action === 'append') {
            closePriorTurnStreams(streamMsgRef.current, dispatch, sid, event.runId, streamKeyFor(event), event.ts || Date.now())
            if (streamMsgRef.current.has(streamKeyFor(event))) streamMsgRef.current.delete(streamKeyFor(event))
            if (event.runId) streamMsgRef.current.delete(`${sid}:${event.runId}`)
          }
          // QA-1028 #4: remember it, so this run's terminal event does not paint an
          // empty assistant placeholder for a reply that was withheld as silence.
          if (event.runId) hiddenRunRef.current.add(`${sid}:${event.runId}`)
          return
        }
        // Consume the send-time UI payload stashed in runOne (see
        // pendingSendMetaRef). FIFO per (session,text): duplicate-text sends keep
        // their own payload. Backfill = the optimistic row already carries it;
        // append = queued/steer row that needs the merge.
        const kbKey = `${sid}\u0000${String(event.text).trim()}`
        const metaQueue = pendingSendMetaRef.current.get(kbKey)
        const pendingMeta = metaQueue && metaQueue.length > 0 ? metaQueue.shift() : undefined
        if (metaQueue && metaQueue.length === 0) pendingSendMetaRef.current.delete(kbKey)
        if (decision.action === 'backfill') {
          if (decision.consumedBeforeRender) {
            markPendingPromoteEvent(pendingPromoteRef.current, sid, decision.messageId)
          }
          // Attachments travel on the producer's user_message event (composer
          // uploads and channel runs alike). This branch upgrades an existing
          // row and used to forward ONLY the turn markers, so a row created
          // optimistically without attachments never received them and the file
          // card never rendered. Backfill whatever the event carries; never
          // clear what the row already has.
          const backfillAtts = Array.isArray(event.attachments) ? event.attachments : []
          // Forward turnId/runId ONLY when the producer shipped them: an
          // undefined marker must stay undefined (no '' / no synthesized id),
          // and clearPending promotes an optimistic row to real exactly once.
          dispatch({
            type: 'message/update',
            sessionId: sid,
            messageId: decision.messageId,
            ...(backfillAtts.length > 0 ? { attachments: backfillAtts } : {}),
            ...(decision.turnId !== undefined ? { turnId: decision.turnId } : {}),
            ...(decision.runId !== undefined ? { runId: decision.runId } : {}),
            ...(decision.clearPending ? { steeringPending: false } : {}),
            // Promote relocation: tail-move keeps inner-loop output above the
            // upgraded row and post-promote output below it.
            ...(decision.clearPending ? { moveToEnd: true } : {}),
            silent: true,
          })
          // Release only record whose row real event upgraded. Shared with replay:
          // whichever path delivers event first removes same record.
          if (decision.clearPending && !decision.consumedBeforeRender) {
            releasePendingPromote(pendingPromoteRef.current, sid, decision.messageId)
            abortedPromoteRef.current.delete(sid)
            bumpQueue()
          }
          return
        }
        // Pi self-follow-up turns reuse the same runId as the run that spawned
        // them. Same-run multi-turn LIVE runs: a new turn marker must FIRST close
        // every PRIOR active assistant stream entry for this run (turn #1 stays
        // permanently running if we only delete the not-yet-open turn #2 key).
        // Finalize each prior row with its captured text/thinking + durationMs so
        // it stops appearing live; do not fabricate text. The next assistant_text
        // then opens a NEW bubble. Gated on an existing entry so a normal
        // direct-send echo — which arrives before assistant output, so has no
        // entry yet — is never touched even though it is deduped.
        closePriorTurnStreams(streamMsgRef.current, dispatch, sid, event.runId, streamKeyFor(event), event.ts || Date.now())
        if (streamMsgRef.current.has(streamKeyFor(event))) {
          streamMsgRef.current.delete(streamKeyFor(event))
        }
        if (event.runId) streamMsgRef.current.delete(`${sid}:${event.runId}`)
        // Plugin/channel runs deliver their files ON the event (there is no
        // composer row), so the appended row carries real attachments →
        // ArtifactChatCard renders the same file card a local upload gets.
        const eventAtts = Array.isArray(event.attachments) ? event.attachments : []
        const baseMsg =
          eventAtts.length > 0 && !(decision.message.attachments && decision.message.attachments.length > 0)
            ? { ...decision.message, attachments: eventAtts }
            : decision.message
        dispatch({
          type: 'message/append',
          sessionId: sid,
          message: pendingMeta ? { ...baseMsg, ...pendingMeta } : baseMsg,
        })
        // Remote runs (QQ plugin / automations) never trigger the composer's
        // rename — name the session from the first user message here.
        const trimmed = String(event.text || '').trim()
        if (trimmed && cur) {
          const defaultTitles = new Set([
            t('zh', 'nav.newSession'),
            t('en', 'nav.newSession'),
            t('zh', 'task.defaultTitle'),
            t('en', 'task.defaultTitle'),
            '新会话', // legacy persisted title matching, not UI copy
          ])
          if (defaultTitles.has(cur.title)) {
            // Same cap + normalization as the index title: the row must show
            // exactly what sessions/index.json stores (this path used to cap at 24).
            dispatch({ type: 'session/rename', sessionId: sid, title: sessionRowTitle(trimmed) })
          }
        }
        return
      }
      if (event.kind === 'queue_update') {
        const steering = event.steering ?? []
        const followUp = event.followUp ?? []
        applyQueueUpdate(event.sessionId, steering, followUp)
        if (abortedPromoteRef.current.has(event.sessionId)) {
          if (releaseAbortedPendingPromote(
            pendingPromoteRef.current,
            queueMirrorRef.current,
            dispatch,
            event.sessionId,
          )) {
            abortedPromoteRef.current.delete(event.sessionId)
          }
        }
        return
      }
      if (event.kind === 'ask_user_answered' && event.requestId) {
        for (const [k, v] of askUserBySessionRef.current) {
          if (v.requestId === event.requestId) {
            askUserBySessionRef.current.delete(k)
            setAskUserTick((t) => t + 1)
            break
          }
        }
        // Drop the in-flight stream entry (if any) for this run BEFORE appending the
        // trace row, so the model's post-HITL continuation opens a NEW assistant
        // bubble below the trace instead of appending to the pre-ask bubble.
        // Resolve by active run entry (turn-aware keys may differ from runId).
        const askKey =
          activeStreamKey(streamMsgRef.current, event.sessionId, event.runId) ??
          `${event.sessionId}:${event.runId}`
        if (streamMsgRef.current.has(askKey)) {
          streamMsgRef.current.delete(askKey)
        }
        // Permanent stream-trace row for the answered HITL exchange.
        // Idempotent per requestId (answerAskUser + agent:answer QQ bridge may
        // both emit); skip when the row already exists.
        if (!answeredAskRef.current.has(event.requestId)) {
          answeredAskRef.current.add(event.requestId)
          dispatch({
            type: 'message/append',
            sessionId: event.sessionId,
            silent: true,
            message: {
              id: uuid(),
              role: 'tool-call',
              content: event.text ?? '',
              createdAt: event.ts || Date.now(),
              runId: event.runId,
              toolName: 'ask_user_question',
              toolOk: event.ok ?? true,
              toolRunning: false,
              toolQuestion: event.title,
              toolValue: event.text ?? '',
              // Stable id so the reducer can semantic-dedupe across renderer reloads.
              toolRequestId: event.requestId,
              ...(event.turnId ? { turnId: event.turnId } : {}),
            },
          })
        }
        return
      }
      if (event.kind === 'ask_user' && event.requestId && event.askKind && event.title) {
        liveRunRef.current.set(event.sessionId, event.runId)
        askUserBySessionRef.current.set(event.sessionId, {
          requestId: event.requestId,
          sessionId: event.sessionId,
          runId: event.runId,
          askKind: event.askKind,
          title: event.title,
          options: event.options,
          placeholder: event.placeholder,
          message: event.message,
        })
        setAskUserTick((t) => t + 1)
        return
      }
      if (event.kind === 'follow_ups') {
        if (!event.options?.length) return
        // Stale guard: only attach to the last assistant in this session
        const msgs = storeRef.current.sessions.find((s) => s.id === event.sessionId)?.messages ?? []
        const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant')
        if (!lastAsst || lastAsst.runId !== event.runId) return
        // Clean options: non-empty strings, max 3
        const cleaned = event.options
          .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
          .map((o) => o.trim())
          .slice(0, 3)
        if (cleaned.length === 0) return
        dispatch({
          type: 'message/update',
          sessionId: event.sessionId,
          messageId: lastAsst.id,
          followUps: cleaned,
          silent: true,
        })
        return
      }
      if (
        event.kind === 'tool_start' ||
        event.kind === 'tool_end' ||
        event.kind === 'assistant_thinking' ||
        event.kind === 'assistant_text'
      ) {
        // Sealed = already terminalized; never open a second assistant unit for late deltas.
        // Exception: artifact tool_end must still dispatch artifact/append (d402240e sandbox+file
        // already sealed, and inproc wrap would otherwise be a second silent miss).
        if (sealedRunRef.current.has(runKey)) {
          if (event.kind === 'tool_end' && event.call) {
            const n = String((event.call as { name?: unknown }).name ?? '').replace(/_/g, '.')
            if ((n === 'artifact.import' || n === 'artifact.create' || n === 'artifact.update') && event.ok) {
              applyAgentEvent(event, dispatch, streamMsgRef.current, localeRef.current, {
                promptSeen: promptSeenRef.current,
                existingMessages: livePromptScanRef.current,
              })
              return
            } else return
          } else return
        }
        if (live && live !== event.runId) {
          return // superseded run progress
        }
        liveRunRef.current.set(event.sessionId, event.runId)
      } else if (
        (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') &&
        live &&
        live !== event.runId
      ) {
        return // superseded run
      }
      // skip duplicate terminal bubble if onSend sync-return already handled this session.
      // Still force running:false + clean liveRun — never leave composer locked.
      if (event.kind === 'done' || event.kind === 'error' || event.kind === 'cancelled') {
        if (terminalSyncRef.current.has(event.sessionId)) {
          // finalize stream/duration; skip duplicate system bubble
          const mapped =
            event.kind === 'error' && cancelIntentRef.current.has(event.sessionId)
              ? ({ ...event, kind: 'cancelled' as const } satisfies AgentEvent)
              : event
          if (mapped.kind === 'cancelled') abortedPromoteRef.current.add(event.sessionId)
          applyAgentEvent(mapped, dispatch, streamMsgRef.current, localeRef.current, {
            skipIfReplay: true,
            promptSeen: promptSeenRef.current,
            existingMessages: livePromptScanRef.current,
          })
          sealedRunRef.current.add(runKey)
          if (liveRunRef.current.get(event.sessionId) === event.runId) {
            liveRunRef.current.delete(event.sessionId)
          }
          terminalSyncRef.current.delete(event.sessionId)
          cancelIntentRef.current.delete(event.sessionId)
          terminalLiveRef.current.add(event.sessionId)
          retireSessionOptimistic(event.sessionId)
          const ap1 = askUserBySessionRef.current.get(event.sessionId)
          if (ap1 && ap1.runId === event.runId) {
            askUserBySessionRef.current.delete(event.sessionId)
            setAskUserTick((t) => t + 1)
          }
          if (abortedPromoteRef.current.has(event.sessionId)) {
            if (releaseAbortedPendingPromote(
              pendingPromoteRef.current,
              queueMirrorRef.current,
              dispatch,
              event.sessionId,
            )) {
              abortedPromoteRef.current.delete(event.sessionId)
            }
          }
          void syncSessionBusy(event.sessionId, dispatch, localBusy(event.sessionId))
          if (pendingApprovalsBySessionRef.current.delete(event.sessionId)) {
            setApprovalTick((t) => t + 1)
          }
          return
        }
      }
      // User hit Stop: main may still emit kind:error (stale process / race).
      // Prefer cancelled bubble over "模型调用失败".
      const mapped =
        event.kind === 'error' && cancelIntentRef.current.has(event.sessionId)
          ? ({ ...event, kind: 'cancelled' as const } satisfies AgentEvent)
          : event
      if (mapped.kind === 'cancelled') abortedPromoteRef.current.add(event.sessionId)
      // Pi self-follow-up split: if the latest row is a same-run user turn with
      // no trailing assistant text, `done` must NOT create a stray empty
      // assistant bubble. Genuinely empty runs (no same-run user row) keep the
      // synthetic re-typewriter guard.
      const isTerminal =
        mapped.kind === 'done' || mapped.kind === 'error' || mapped.kind === 'cancelled'
      const sessMsgs = isTerminal
        ? storeRef.current.sessions.find((s) => s.id === event.sessionId)?.messages ?? []
        : []
      const lastRow = sessMsgs[sessMsgs.length - 1]
      const hiddenRunKey = `${event.sessionId}:${event.runId}`
      const suppressEmptyBubble =
        isTerminal &&
        ((!!lastRow && lastRow.role === 'user' && lastRow.runId === event.runId) ||
          hiddenRunRef.current.has(hiddenRunKey))
      if (isTerminal) hiddenRunRef.current.delete(hiddenRunKey)
      if (
        mapped.kind === 'assistant_text' &&
        typeof mapped.text === 'string' &&
        mapped.text.length > 0 &&
        !(mapped as { replace?: boolean }).replace
      ) {
        const deltaKey = `${mapped.sessionId}:${mapped.runId}:${mapped.turnId ?? ''}`
        const prev = pendingDeltas.get(deltaKey)
        pendingDeltas.set(deltaKey, {
          event: coalesceAssistantDelta(prev?.event, mapped),
          suppressEmptyBubble,
        })
        if (rafId === null && timerId === null) {
          if (typeof requestAnimationFrame === 'function') {
            rafId = requestAnimationFrame(flushPendingDeltas)
            // #318 — Chromium stops firing rAF entirely while the window is
            // occluded/minimized. A background run then queued deltas forever
            // (nothing painted, nothing flushed) and the map grew unbounded.
            // The timer is a backup ONLY: it is cleared by the same flush (and
            // by unmount cleanup) so a visible window never double-applies.
            timerId = setTimeout(flushPendingDeltas, 50)
          } else {
            timerId = setTimeout(flushPendingDeltas, 16)
          }
        }
        return
      }
      flushPendingDeltas()
      applyAgentEvent(mapped, dispatch, streamMsgRef.current, localeRef.current, {
        suppressEmptyBubble,
        // Slice 2B: live + replay share ONE prompt dedupe set. The persisted
        // prompt rows are the AUTHORITY for whether this run already has one,
        // so a reload replay cannot duplicate it.
        promptSeen: promptSeenRef.current,
        existingMessages: livePromptScanRef.current,
      })
      if (mapped.kind === 'done' || mapped.kind === 'error' || mapped.kind === 'cancelled') {
        sealedRunRef.current.add(runKey)
        cancelIntentRef.current.delete(mapped.sessionId)
        terminalLiveRef.current.add(mapped.sessionId)
        retireSessionOptimistic(mapped.sessionId)
        if (liveRunRef.current.get(event.sessionId) === event.runId) {
          liveRunRef.current.delete(event.sessionId)
        }
        const ap2 = askUserBySessionRef.current.get(mapped.sessionId)
        if (ap2 && ap2.runId === mapped.runId) {
          askUserBySessionRef.current.delete(mapped.sessionId)
          setAskUserTick((t) => t + 1)
        }
        if (abortedPromoteRef.current.has(mapped.sessionId)) {
          if (releaseAbortedPendingPromote(
            pendingPromoteRef.current,
            queueMirrorRef.current,
            dispatch,
            mapped.sessionId,
          )) {
            abortedPromoteRef.current.delete(mapped.sessionId)
          }
        }
        if (pendingApprovalsBySessionRef.current.delete(mapped.sessionId)) {
          setApprovalTick((t) => t + 1)
        }
        void syncSessionBusy(mapped.sessionId, dispatch, localBusy(mapped.sessionId))
      }
    })
    return () => {
      flushPendingDeltas()
      unsubRef.current?.()
      unsubRef.current = null
    }
  }, [dispatch])

  // Generic plugin annotations (pack → host.call('annotateMessage') → main
  // broadcasts `message:annotation`). The renderer resolves the target row,
  // merges the annotation and lets the SessionContext ui-events mirror persist
  // it (`annotations` is a durable message field), so the tail row survives
  // restarts. Unknown sessions / unresolvable targets are dropped with a warn
  // plus an ack (`message:annotation:ack`) so the calling pack sees
  // `applied:false` instead of a fake success; a missed cosmetic annotation
  // must never disturb the stream.
  useEffect(() => {
    const subscribe = window.api.onMessageAnnotation
    if (typeof subscribe !== 'function') return
    const ack = (ackId: unknown, applied: boolean, reason?: string): void => {
      if (typeof ackId !== 'string' || !ackId) return
      try {
        void window.api.messageAnnotationAck({
          id: ackId,
          applied,
          ...(reason ? { reason } : {}),
        })
      } catch {
        /* ack is best-effort */
      }
    }
    const off = subscribe((payload: unknown) => {
      const p = payload as {
        ackId?: unknown
        sessionId?: unknown
        messageId?: unknown
        runId?: unknown
        target?: unknown
        annotation?: unknown
      }
      const sid = typeof p?.sessionId === 'string' ? p.sessionId : ''
      const incoming = p?.annotation as MessageAnnotation | undefined
      if (!sid || !incoming) {
        ack(p?.ackId, false, 'invalid-payload')
        return
      }
      const session = storeRef.current.sessions.find((s) => s.id === sid)
      if (!session) {
        console.warn('[annotations] dropped: unknown session', sid)
        ack(p.ackId, false, 'unknown-session')
        return
      }
      const explicit = typeof p.messageId === 'string' && p.messageId ? p.messageId : null
      if (explicit !== null && !session.messages.some((m) => m.id === explicit)) {
        // An explicit target that is not loaded must NOT silently retarget a
        // different row (that would attach the annotation to the wrong turn).
        console.warn('[annotations] dropped: explicit messageId not loaded', sid, explicit)
        ack(p.ackId, false, 'message-not-loaded')
        return
      }
      const targetId =
        explicit ??
        pickAnnotationTarget(session.messages, {
          target: p.target === 'user' || p.target === 'assistant' ? p.target : 'auto',
          runId: typeof p.runId === 'string' ? p.runId : undefined,
        })
      if (!targetId) {
        console.warn('[annotations] dropped: no target message', sid, typeof p.runId === 'string' ? p.runId : '')
        ack(p.ackId, false, 'no-target')
        return
      }
      const target = session.messages.find((m) => m.id === targetId)
      const merged = mergeMessageAnnotation(target?.annotations, incoming)
      dispatch({ type: 'message/update', sessionId: sid, messageId: targetId, annotations: merged, silent: true })
      ack(p.ackId, true)
    })
    return off
  }, [])

  // Bidirectional reactions: main broadcasts an agent->user tapback over
  // `message:reaction`. The renderer resolves the user row, applies the agent's
  // actor slot, persists ONLY that actor's patch (`buildReactionUiPatch`) and
  // acks so the host knows the reaction landed. `persisted:true` means main has
  // already written the ui-event itself, so the mirror is skipped. A failed ack
  // or an unknown target must never disturb the stream.
  useEffect(() => {
    const subscribe = window.api.onMessageReaction
    if (typeof subscribe !== 'function') return
    const ack = (ackId: unknown, applied: boolean, reason?: string, messageId?: string): void => {
      if (typeof ackId !== 'string' || !ackId) return
      try {
        void window.api.messageReactionAck({
          id: ackId,
          applied,
          ...(messageId ? { messageId } : {}),
          ...(reason ? { reason } : {}),
        })
      } catch {
        /* ack is best-effort */
      }
    }
    const off = subscribe((payload: unknown) => {
      const p = payload as {
        ackId?: unknown
        id?: unknown
        sessionId?: unknown
        messageId?: unknown
        entryId?: unknown
        messagesBack?: unknown
        actor?: unknown
        emoji?: unknown
        ts?: unknown
        persisted?: unknown
      }
      const ackId = typeof p?.ackId === 'string' ? p.ackId : p?.id
      const sid = typeof p?.sessionId === 'string' ? p.sessionId : ''
      if (!sid || p?.actor !== 'agent' || typeof p?.emoji !== 'string') {
        ack(ackId, false, 'invalid-payload')
        return
      }
      const session = storeRef.current.sessions.find((s) => s.id === sid)
      if (!session) {
        ack(ackId, false, 'unknown-session')
        return
      }
      const explicitMessageId =
        typeof p.messageId === 'string' && p.messageId ? p.messageId : undefined
      const entryId = typeof p.entryId === 'string' && p.entryId ? p.entryId : undefined
      const messagesBack = typeof p.messagesBack === 'number' ? p.messagesBack : undefined
      const picked = explicitMessageId
        ? pickReactionTarget(session.messages, { messageId: explicitMessageId, role: 'user' })
        : (entryId
            ? pickReactionTarget(session.messages, { entryId, role: 'user' })
            : null) ??
          pickReactionTarget(session.messages, { messagesBack: messagesBack ?? 0, role: 'user' })
      if (!picked) {
        ack(ackId, false, 'no-target')
        return
      }
      // `pickReactionTarget` projects only the join fields; the live Session row
      // is the authoritative reaction record.
      const target = picked as typeof picked & { reactions?: MessageReactions }
      const ts = typeof p.ts === 'number' && Number.isFinite(p.ts) ? p.ts : Date.now()
      const next = applyReactionChange(target.reactions, 'agent', p.emoji, ts)
      const uiPatch = buildReactionUiPatch(next, 'agent')
      dispatch({
        type: 'message/update',
        sessionId: sid,
        messageId: target.id,
        reactions: next ?? null,
        reactionsPatch: uiPatch,
        skipUiEvent: p.persisted === true,
        silent: true,
      })
      ack(ackId, true, undefined, target.id)
    })
    return off
  }, [])

  // Reattach: when active session changes, pull ring buffer + sync running flag
  useEffect(() => {
    const sid = store.activeSessionId
    if (!sid) return
    let cancelled = false
    ;(async () => {
      try {
        const res = (await window.api.agentSubscribe({ sessionId: sid })) as {
          ok?: boolean
          value?: {
            status: string
            runId?: string
            events?: AgentEvent[]
            queueLength?: number
            busy?: boolean
          }
        }
        if (cancelled || !res?.ok || !res.value) return
        const {
          status,
          runId,
          events = [],
          queueLength = 0,
          busy,
        } = res.value
        // idle must NOT clear local running during kickoff. Busy = run OR queue.
        const isBusy =
          kickoffRef.current.has(sid) ||
          (typeof busy === 'boolean'
            ? busy
            : status === 'running' || queueLength > 0)
        if (isBusy) {
          const ci = cancelIntentRef.current.get(sid)
          if (ci === undefined || Date.now() - ci >= 2000) {
            dispatch({ type: 'agent/setRunning', running: true, sessionId: sid })
          }
          if (runId) liveRunRef.current.set(sid, runId)
        } else if (status === 'done' || status === 'error' || status === 'cancelled') {
          // Reattach saw a terminal status while the session is idle: any
          // renderer-side row still waiting for a snapshot is stale by definition.
          retireSessionOptimistic(sid)
          if (status === 'cancelled') abortedPromoteRef.current.add(sid)
          if (!kickoffRef.current.has(sid)) {
            dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
          }
          if (status === 'cancelled' && releaseAbortedPendingPromote(
            pendingPromoteRef.current,
            queueMirrorRef.current,
            dispatch,
            sid,
          )) {
            abortedPromoteRef.current.delete(sid)
          }
        } else if (status === 'idle') {
          // Sticky unlock: main has no run and no queue. Skip wipe during kickoff.
          if (!sendLockRef.current && !kickoffRef.current.has(sid)) {
            const local = storeRef.current.sessions.find((s) => s.id === sid)
            if (local?.running) {
              dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
            }
          }
        }
        // Replay guard: skip if this exact ring was already painted/reattached.
        const key = runId ? `${sid}:${runId}` : sid
        if (replayedRunRef.current.has(key)) return
        const msgs = storeRef.current.sessions.find((s) => s.id === sid)?.messages ?? []

        // Find last user index for legacy fallback
        let lastUserIdx = -1
        for (let i = msgs.length - 1; i >= 0; i--) {
          if (msgs[i].role === 'user') {
            lastUserIdx = i
            break
          }
        }

        const isTerminal = status === 'done' || status === 'error' || status === 'cancelled'
        // thinking-only runs (empty content) must still skip follow_ups replay
        const terminalHasContent =
          isTerminal &&
          lastUserIdx >= 0 &&
          msgs.some(
            (m, i) =>
              i > lastUserIdx &&
              m.role === 'assistant' &&
              (m.content.length > 0 || (m.thinking?.length ?? 0) > 0),
          )

        // Local assistant exists for this runId, or any assistant after last user (legacy).
        // Kept ONLY to gate follow_ups replay — NO LONGER a coarse whole-ring skip: a
        // same-run multi-turn ring must reconstruct an uncovered follow-up turn even
        // when an earlier turn's assistant row is already persisted.
        const localAssistantExists =
          runId
            ? msgs.some((m) => m.role === 'assistant' && m.runId === runId)
            : lastUserIdx >= 0 &&
              msgs.some((m, i) => i > lastUserIdx && m.role === 'assistant')
        const alreadyComplete = localAssistantExists || terminalHasContent

        // Turn-aware identity keys for assistant rows already persisted at reattach
        // start (turnId wins; legacy no-marker falls back to runId). Turns in this
        // set reuse the persisted bubble; their deltas are NOT replayed (no dup),
        // while a follow-up turn represented only by deltas is reconstructed.
        // A persisted assistant is FINALIZED only when `durationMs !== undefined`
        // (terminal done/error/cancelled is the completion marker). A partial row
        // (durationMs === undefined) is NOT finalized merely because it exists —
        // a terminal reattach must replay its ring suffix to complete it.
        const persistedAssistantKeys = new Set<string>()
        // Partial persisted assistant keys → { seeded text/thinking lengths } for
        // prefix-trimmed ring replay (recover suffix without a second row).
        const partialAssistantKeys = new Map<string, { textLen: number; thinkLen: number }>()
        // Per-partial-key consumed ring lengths (advances through every delta in
        // ring order, regardless of skip/trim, so mid-delta splits stay consistent).
        const partialConsumed = new Map<string, { text: number; think: number }>()
        for (const m of msgs) {
          if (m.role !== 'assistant' || !m.runId) continue
          // Only bind rows owned by the requested current run. A legacy markerless
          // assistant from an older run must not bind under the current run key, and
          // a turn-marked row may only bind when its own runId matches.
          if (runId && m.runId !== runId) continue
          const k = m.turnId ? `${sid}:${m.turnId}` : `${sid}:${m.runId}`
          if (m.durationMs !== undefined) {
            persistedAssistantKeys.add(k)
          } else {
            // Partial: seed lengths drive prefix-trimming of ring deltas below.
            partialAssistantKeys.set(k, { textLen: m.content.length, thinkLen: (m.thinking ?? '').length })
          }
        }

        // Live in-flight turn keys for this session (captured BEFORE seeding) — a
        // turn still streaming live via onAgentLog owns its own deltas; do not
        // double-replay those (live+replay delivery race).
        const liveKeys = new Set(
          [...streamMsgRef.current.keys()].filter((k) => k.startsWith(sid + ':')),
        )

        // Seed streamMsgRef for every persisted assistant row (turn-aware key;
        // legacy fallback runId) BEFORE replay so live deltas after reattach
        // continue the correct bubble and terminal/done finalize the right row.
        for (const m of msgs) {
          if (m.role !== 'assistant') continue
          // Only seed rows owned by the requested current run. A legacy markerless
          // assistant from an older run must never bind under the current
          // `${sid}:${runId}` fallback key; a turn-marked row may only bind when its
          // own runId matches. No current runId → nothing to bind to; skip entirely.
          if (!runId || m.runId !== runId) continue
          const k = m.turnId ? `${sid}:${m.turnId}` : `${sid}:${runId}`
          if (!streamMsgRef.current.has(k)) {
            // Seed the exact-dedupe watermark from the persisted contiguous-prefix
            // marker (Message.deltaSeq). A partial row (durationMs undefined) in a
            // TERMINAL reattach will replay its ring suffix via the exact path;
            // a finalized row (durationMs set) is skipped entirely by the replay
            // guard, so its watermark is only bookkeeping. Runtime set starts empty
            // and is repopulated by live/replay delivery this session.
            streamMsgRef.current.set(k, {
              messageId: m.id,
              text: m.content,
              thinking: m.thinking ?? '',
              firstTextTs: m.createdAt,
              runId: m.runId,
              ...(m.deltaSeq !== undefined ? { deltaBase: m.deltaSeq } : {}),
              deltaSeqs: new Set<number>(),
            })
          }
        }

        // Mutable replay view (React dispatch is async): identity checks for
        // user_message scan ALL rows, not just the reverse-most.
        const replayMsgs: Message[] = msgs.slice()

        // Extract last todo/subagent snapshot regardless of skip guard
        let lastTodo: AgentEvent | undefined
        let lastSubagent: AgentEvent | undefined
        let lastFollowUps: AgentEvent | undefined
        let lastAskUser: AgentEvent | undefined
        let lastContextUsage: AgentEvent | undefined
        const pendingApprovalReplay = new Map<string, ApprovalRequestView>()
        for (const ev of events) {
          if (ev.kind === 'todo' && Array.isArray(ev.tasks)) lastTodo = ev
          if (ev.kind === 'subagent' && Array.isArray(ev.agents)) lastSubagent = ev
          if (ev.kind === 'follow_ups') lastFollowUps = ev
          if (ev.kind === 'ask_user' && ev.requestId && ev.askKind && ev.title) lastAskUser = ev
          if (ev.kind === 'context_usage' && ev.contextUsage) lastContextUsage = ev
          if (ev.kind === 'approval_request' && ev.approvalRequest) {
            pendingApprovalReplay.set(ev.approvalRequest.requestId, ev.approvalRequest)
          }
          if (ev.kind === 'approval_resolved' && ev.approvalResolved) {
            pendingApprovalReplay.delete(ev.approvalResolved.requestId)
          }
        }
        if (!isTerminal && pendingApprovalReplay.size > 0) {
          pendingApprovalsBySessionRef.current.set(sid, Array.from(pendingApprovalReplay.values()))
          setApprovalTick((t) => t + 1)
        }
        if (isTerminal) {
          if (pendingApprovalsBySessionRef.current.delete(sid)) {
            setApprovalTick((t) => t + 1)
          }
        }
        if (lastContextUsage) {
          dispatch({
            type: 'session/setContextUsage',
            sessionId: sid,
            contextUsage: lastContextUsage.contextUsage!,
          })
        }
        if (lastTodo) {
          todoBySessionRef.current.set(sid, {
            tasks: lastTodo.tasks!,
            nextId: lastTodo.nextId ?? 0,
            ts: lastTodo.ts,
          })
          setTodoTick((t) => t + 1)
        }
        if (lastSubagent) {
          subagentBySessionRef.current.set(sid, {
            agents: lastSubagent.agents!,
            ts: lastSubagent.ts,
          })
          setSubagentTick((t) => t + 1)
        }
        if (lastAskUser && !isTerminal) {
          askUserBySessionRef.current.set(sid, {
            requestId: lastAskUser.requestId!,
            sessionId: sid,
            runId: lastAskUser.runId,
            askKind: lastAskUser.askKind!,
            title: lastAskUser.title!,
            options: lastAskUser.options,
            placeholder: lastAskUser.placeholder,
            message: lastAskUser.message,
          })
          setAskUserTick((t) => t + 1)
        }
        if (lastFollowUps && lastFollowUps.options?.length) {
          // Replay follow_ups onto the CORRECT target assistant for this run — NO
          // coarse `!alreadyComplete` gate. A same-run assistant may already be
          // persisted (alreadyComplete) yet still lack followUps; the ring
          // suggestions must still be applied so reload preserves the chips.
          // Prefer the exact turnId row when the event is turn-marked; otherwise
          // the legacy last same-run assistant. Never attach to a DIFFERENT turn
          // when the event carries a turnId, and never fabricate a row when no
          // matching assistant exists yet. Skip when the target already holds
          // non-empty followUps (no overwrite / no duplicate).
          const target = lastFollowUps.turnId
            ? msgs.find(
                (m) =>
                  m.role === 'assistant' &&
                  m.turnId === lastFollowUps.turnId &&
                  m.runId === lastFollowUps.runId,
              )
            : [...msgs].reverse().find(
                (m) => m.role === 'assistant' && m.runId === lastFollowUps.runId,
              )
          if (target && (!target.followUps || target.followUps.length === 0)) {
            const cleaned = lastFollowUps.options
              .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
              .map((o) => o.trim())
              .slice(0, 3)
            if (cleaned.length > 0) {
              dispatch({
                type: 'message/update',
                sessionId: sid,
                messageId: target.id,
                followUps: cleaned,
                silent: true,
              })
            }
          }
        }

        // Ordered replay — NO coarse run-level skip. Each event is filtered
        // turn-aware so an uncovered follow-up turn reconstructs while an already
        // persisted turn is never duplicated.
        for (const ev of events) {
          // user_message: identity-based dedupe shares the live helper, but the
          // turnId check must scan ALL user rows (not just reverse-most) so a
          // persisted same-turn user row is never double-appended under the
          // live+replay delivery race.
          if (ev.kind === 'user_message' && ev.text) {
            const last = replayMsgs[replayMsgs.length - 1]
            // Identity-based dedupe shares the live helper; the turnId check scans
            // ALL user rows (not just reverse-most) so a persisted same-turn user
            // row is never double-appended under the live+replay delivery race.
            // Same FIFO record list as the live path, so a record consumed by
            // replay cannot be re-consumed by live (and vice versa).
            const reservedPromote = pendingPromoteReserved(
              pendingPromoteRef.current,
              sid,
              replayMsgs,
            )
            const decision = resolveUserMessageAction(ev, last, replayMsgs, reservedPromote)
            if (decision.action === 'ignore') continue
            // #183: hidden trigger turn — identical turn bookkeeping to the
            // appended case, minus the row (same contract as the live path).
            if ((ev as AgentEvent & { hidden?: boolean }).hidden === true) {
              closePriorTurnStreams(streamMsgRef.current, dispatch, sid, ev.runId, streamKeyFor(ev), ev.ts || Date.now(), liveKeys)
              const hiddenKey = streamKeyFor(ev)
              if (!liveKeys.has(hiddenKey)) streamMsgRef.current.delete(hiddenKey)
              if (ev.runId) {
                const hiddenRunKey = `${sid}:${ev.runId}`
                if (!liveKeys.has(hiddenRunKey)) streamMsgRef.current.delete(hiddenRunKey)
              }
              continue
            }
            if (decision.action === 'backfill') {
              if (decision.consumedBeforeRender) {
                markPendingPromoteEvent(pendingPromoteRef.current, sid, decision.messageId)
              }
              // Same exact-forwarding contract as the live path: undefined
              // markers stay undefined; clearPending runs once per row.
              dispatch({
                type: 'message/update',
                sessionId: sid,
                messageId: decision.messageId,
                ...(decision.turnId !== undefined ? { turnId: decision.turnId } : {}),
                ...(decision.runId !== undefined ? { runId: decision.runId } : {}),
                ...(decision.clearPending ? { steeringPending: false } : {}),
                // Same relocation contract as the live path: tail-move on upgrade.
                ...(decision.clearPending ? { moveToEnd: true } : {}),
                silent: true,
              })
              // Replay releases only record whose row real event upgraded.
              if (decision.clearPending && !decision.consumedBeforeRender) {
                releasePendingPromote(pendingPromoteRef.current, sid, decision.messageId)
                abortedPromoteRef.current.delete(sid)
                bumpQueue()
              }
              const bi = replayMsgs.findIndex((m) => m.id === decision.messageId)
              if (bi >= 0) {
                const prev = replayMsgs[bi]
                replayMsgs[bi] = {
                  ...prev,
                  ...(decision.turnId !== undefined ? { turnId: decision.turnId } : {}),
                  ...(decision.runId !== undefined ? { runId: decision.runId } : {}),
                  ...(decision.clearPending ? { steeringPending: false } : {}),
                }
                // Mirror the reducer's moveToEnd: splice the upgraded row to the
                // tail so later replay events resolve against the same sequence.
                if (decision.clearPending) {
                  const [moved] = replayMsgs.splice(bi, 1)
                  replayMsgs.push(moved)
                }
              }
              continue
            }
            // New turn marker: close every PRIOR active assistant stream entry for
            // this run so earlier turns do not stay permanently running; never a
            // live-delivered entry still owned by onAgentLog (liveKeys race guard).
            // The next assistant turn then opens a NEW bubble.
            closePriorTurnStreams(streamMsgRef.current, dispatch, sid, ev.runId, streamKeyFor(ev), ev.ts || Date.now(), liveKeys)
            // Drop the in-flight NEW-turn key + legacy runId so the next assistant
            // turn opens a fresh bubble, but never a live entry still owned by
            // onAgentLog (race).
            // Use the CURRENT stream map (not the snapshot `liveKeys`): a live
            // stream that opened after the reattach snapshot must not be closed
            // or deleted by replay. Only drop entries replay still owns.
            const delKey = streamKeyFor(ev)
            if (!liveKeys.has(delKey)) streamMsgRef.current.delete(delKey)
            if (ev.runId) {
              const runKey2 = `${sid}:${ev.runId}`
              if (!liveKeys.has(runKey2)) streamMsgRef.current.delete(runKey2)
            }
            dispatch({ type: 'message/append', sessionId: sid, message: decision.message })
            replayMsgs.push(decision.message)
            continue
          }
          // Replay HITL answer trace rows — ALWAYS considered even when an earlier
          // same-run assistant exists (coarse run-level skip is gone). Idempotent:
          // answeredAskRef fast-path + reducer semantic-dedupe by toolRequestId
          // (source of truth). ok:false cancel state preserved via toolOk.
          if (ev.kind === 'ask_user_answered' && ev.requestId) {
            if (!answeredAskRef.current.has(ev.requestId)) {
              answeredAskRef.current.add(ev.requestId)
              dispatch({
                type: 'message/append',
                sessionId: ev.sessionId,
                silent: true,
                message: {
                  id: uuid(),
                  role: 'tool-call',
                  content: ev.text ?? '',
                  createdAt: ev.ts || Date.now(),
                  runId: ev.runId,
                  toolName: 'ask_user_question',
                  toolOk: ev.ok ?? true,
                  toolRunning: false,
                  toolQuestion: ev.title,
                  toolValue: ev.text ?? '',
                  toolRequestId: ev.requestId,
                  ...(ev.turnId ? { turnId: ev.turnId } : {}),
                },
              })
            }
            continue
          }
          // assistant text/thinking: skip FULL delta replay only for turns that
          // already had a persisted, FINALIZED assistant row at reattach start
          // (durationMs set) or a turn still streaming live (onAgentLog owns it).
          // A follow-up turn represented only by deltas reconstructs. A PARTIAL
          // persisted assistant (durationMs === undefined) in a TERMINAL reattach
          // replays ring deltas (prefix-trimmed) to recover its suffix into the
          // SAME seeded row, then terminal finalization stamps durationMs. An
          // active (non-terminal) partial run keeps the old skip — live onAgentLog
          // delivers the suffix to the seeded bubble.
          if ((ev.kind === 'assistant_text' || ev.kind === 'assistant_thinking') && ev.text) {
            const rk = ev.turnId ? `${sid}:${ev.turnId}` : `${sid}:${ev.runId}`
            if (liveKeys.has(rk)) continue
            if (persistedAssistantKeys.has(rk)) continue
            // EXACT per-turn delta identity (new producer): dedupe by the event's
            // 1-based deltaSeq, NOT by text overlap. The seeded row (or a fresh key
            // for an uncovered turn) carries the watermark; applyAgentEvent skips a
            // seq already applied and appends a new one — so a legitimate repeated
            // chunk (a,b,b) stays abb and a seq delivered replay+live is applied
            // exactly once. Safe for non-terminal partials too: if live later
            // re-delivers the same seq, the runtime set dedupes it. Legacy
            // delta-less events fall through to the prefix-trim reconcile below.
            if (ev.deltaSeq != null) {
              applyAgentEvent(ev, dispatch, streamMsgRef.current, localeRef.current, { skipIfReplay: true, silent: true })
              continue
            }
            const partial = partialAssistantKeys.get(rk)
            if (partial) {
              if (!isTerminal) continue
              // Recover suffix: ring deltas concatenate to the final content and
              // the persisted content is a prefix of it. Advance `consumed` per
              // delta in ring order; replay only the part beyond the persisted
              // prefix so the prefix is not duplicated. No per-delta cursor/event
              // ID exists in current data — bounded to ordered-delta reconstruction.
              let pc = partialConsumed.get(rk)
              if (!pc) { pc = { text: 0, think: 0 }; partialConsumed.set(rk, pc) }
              const isThink = ev.kind === 'assistant_thinking'
              const seedLen = isThink ? partial.thinkLen : partial.textLen
              const consumed = isThink ? pc.think : pc.text
              const dlen = ev.text.length
              if (consumed < seedLen && consumed + dlen > seedLen) {
                // Delta straddles the persisted prefix → replay only its suffix.
                if (isThink) pc.think = seedLen; else pc.text = seedLen
                applyAgentEvent({ ...ev, text: ev.text.slice(seedLen - consumed) }, dispatch, streamMsgRef.current, localeRef.current, { skipIfReplay: true, silent: true, reconcile: true })
              } else if (consumed + dlen <= seedLen) {
                // Fully within the persisted prefix → skip (no duplicate).
                if (isThink) pc.think = consumed + dlen; else pc.text = consumed + dlen
              } else {
                // Fully beyond the prefix → replay whole delta.
                if (isThink) pc.think = consumed + dlen; else pc.text = consumed + dlen
                applyAgentEvent(ev, dispatch, streamMsgRef.current, localeRef.current, { skipIfReplay: true, silent: true, reconcile: true })
              }
            }
            continue
          }
          // tool_start: skip duplicate replay when a matching persisted row exists.
          // Slice 1B: an id-bearing start dedupes on the EXACT toolCallId within
          // the same turn/run, so two same-name same-args calls with distinct ids
          // are never collapsed. Id-less (pre-1A) events keep the legacy
          // identity = turnId/runId + toolName + stable args JSON. tool_end still
          // finalizes the exact row and dedupes artifact IDs.
          if (ev.kind === 'tool_start' && ev.call) {
            const startCallId = toolCallIdOf(ev.call)
            const tname = ev.call.name.replace(/_/g, '.')
            const argsJson = ev.call.args ? JSON.stringify(ev.call.args) : ''
            const dup = replayMsgs.some(
              (m) =>
                m.role === 'tool-call' &&
                (m.turnId ? m.turnId === ev.turnId : m.runId === ev.runId) &&
                (startCallId
                  ? // Exact identity: only the very same call id collapses.
                    m.toolCallId === startCallId
                  : // Legacy identity (id-less producers): name + stable args JSON.
                    m.toolName === tname &&
                    (m.toolArgs ? JSON.stringify(m.toolArgs) : '') === argsJson),
            )
            if (dup) continue
          }
          // Terminal finalize must not synthesize an empty assistant bubble for a
          // user-only turn (suppressEmptyBubble); skipIfReplay already blocks the
          // synth path but we keep the flag for parity with the live path.
          const isTerminalEv = ev.kind === 'done' || ev.kind === 'error' || ev.kind === 'cancelled'
          const suppressEmptyBubble =
            isTerminalEv &&
            (() => {
              const lr = replayMsgs[replayMsgs.length - 1]
              return !!lr && lr.role === 'user' && lr.runId === ev.runId
            })()
          // Slice 2B: the SAME promptSeen set as the live path — the ring replay
          // and onAgentLog can both deliver the one prompt event, and it must
          // collapse into a single row. No separate replay duplicate append.
          // `replayMsgs` is the mutable replay view (React dispatch is async), so
          // it also carries rows THIS replay just appended — that collapses a
          // duplicate prompt event inside one replay.
          applyAgentEvent(ev, dispatch, streamMsgRef.current, localeRef.current, {
            skipIfReplay: true,
            silent: true,
            promptSeen: promptSeenRef.current,
            existingMessages: (s) => (s === sid ? replayMsgs : []),
            ...(isTerminalEv ? { suppressEmptyBubble } : {}),
          })
        }
        if (isTerminal && runId) sealedRunRef.current.add(`${sid}:${runId}`)
        replayedRunRef.current.add(key)
      } catch {
        // ignore subscribe failures (main not ready)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [store.activeSessionId, dispatch])

  // ---- H28a: running-flag reconciliation ----
  // The `running` flag was written only by events / the send path / reattach, and
  // had NO reconciliation route: when a terminal (`done|error|cancelled`) was
  // missed or dropped — measured on-device for Stop on a sandboxed run, where NO
  // terminal ever reached the renderer while `agentSubscribe` already answered
  // `{status:'done', busy:false, queueLength:0}` — the sidebar row kept `running`
  // and the composer kept Stop for minutes; only the NEXT send cleared it.
  // While the ACTIVE session shows running, re-read main every
  // RECONCILE_INTERVAL_MS and drop the flag only when main AND the local kickoff
  // both say idle (`shouldClearRunning`); re-check immediately on window `focus`
  // (the moment the user actually sees the stuck spinner); stop at
  // RECONCILE_MAX_TICKS so a legitimately long run is never spammed and never
  // force-cleared (the loop bounds ITSELF — hitting the cap stops polling, it does
  // not dispatch). Read-only by construction: it only ever calls `agentSubscribe`
  // and dispatches `agent/setRunning` — it must never submit/drain anything, so
  // the KEEP rule "停止 = 保留队列：不发，等下次发送" cannot regress here.
  useEffect(() => {
    const sid = store.activeSessionId
    if (!sid || !running) return
    let ticks = 0
    let stopped = false
    let inFlight = false
    let timer: number | undefined

    const stop = (): void => {
      if (stopped) return
      stopped = true
      if (timer !== undefined) {
        window.clearInterval(timer)
        timer = undefined
      }
      window.removeEventListener('focus', tick)
    }

    const tick = (): void => {
      if (stopped || inFlight) return
      inFlight = true
      ticks += 1
      const lb = localBusy(sid)
      void probeSessionBusy(sid, dispatch, lb)
        .then((busy) => {
          if (stopped) return
          // Re-read the local side at verdict time: a send may have started
          // while this probe was in flight.
          const local = localBusy(sid)
          if (shouldClearRunning({ busy, localBusy: local })) {
            dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
            stop()
          } else if (ticks >= RECONCILE_MAX_TICKS) {
            stop()
          }
        })
        .catch(() => {
          // main unreadable → never clear on a guess; keep ticking until bounded.
          if (!stopped && ticks >= RECONCILE_MAX_TICKS) stop()
        })
        .finally(() => {
          inFlight = false
        })
    }

    timer = window.setInterval(tick, RECONCILE_INTERVAL_MS)
    window.addEventListener('focus', tick)
    tick()
    return () => {
      stop()
    }
  }, [running, store.activeSessionId, dispatch])

  // ---- Queue helpers (mirror mode) ----
  // The renderer no longer owns a queue. Pi-native queue is the source of truth;
  // the mirror (queueMirrorRef) is refreshed by 'queue_update' events. Clearing
  // pending entries (e.g. on edit&rerun context truncation) delegates to main.
  const clearSessionQueue = (sid: string): void => {
    void window.api.agentQueueClear({ sessionId: sid })
  }

  // ---- runOne = current onSend body, extracted for drain reuse ----
  // Returns false when the send did NOT happen (queue full / ensureDir failure /
  // agentRun rejected). True = main accepted the goal (executed or queued).
  // Callers MUST NOT optimistically clear composer state unless this is true —
  // a false value with no rollback silently drops attachments (see ChatComposer
  // send() restore).
  // false = rejected (queue full/ensureDir/IPC throw); cancel NOT reject, detected via cancelledGenRef latched at onStop against in-flight runGen (do not trust live cancelIntentRef — log handler clears it).
  const runOne = async (
    sid: string,
    text: string,
    opts?: {
      modelOverride?: import('../types/session').ModelOverride | null
      skipGlobalLastModel?: boolean
      permissionMode?: import('../types/session').SessionPermissionMode
      mounts?: Record<string, unknown>
      projectPath?: string | null
      mentions?: BotMentionToken[]
      /** Resolved at send time; covers a brand-new session whose row has not yet
       * been flushed into storeRef.current.sessions (React dispatch is async). */
      botId?: string
    },
    attachments?: Attachment[],
    knowledgeBases?: { id: string; name: string }[],
    kbSegments?: KBTextSegment[],
  ): Promise<boolean> => {
    // Busy split: if the session is already running on main (renderer-side
    // running flag, synced from main's busy via agent:subscribe) OR this renderer
    // still has an in-flight kickoff for this sid, do NOT append a local user
    // bubble. The bubble is delivered later by main's user_message event when pi
    // actually consumes the queued message (followUp path). This keeps the bubble
    // in lockstep with real execution instead of appearing instantly.
    // Conservative: erring toward busy (bubble delayed) is safe — an idle-miss
    // still gets its bubble from the user_message event; only busy→idle misjudge
    // (instant bubble for a queued message) is the bug we are fixing here.
    const sess0 = storeRef.current.sessions.find((s) => s.id === sid)
    const busy = (sess0?.running ?? false) || kickoffRef.current.has(sid)
    /** The row this call added, so a rejection can remove exactly it. */
    let optimisticEntry: ReturnType<typeof addOptimistic> = undefined
    let cancelledOptId: string | undefined
    let cancelledOptText: string | undefined
    /** Drop this call's optimistic row, if any. Safe to call more than once. */
    const retireOptimistic = (): void => {
      if (!optimisticEntry) return
      if (dropOptimistic(optimisticQueueRef.current, sid, optimisticEntry.id)) bumpQueue()
      optimisticEntry = undefined
    }
    // Host composer KB + @bot mention selections → canonical message annotations.
    const sendKbAnnotation = kbAnnotationFrom(knowledgeBases)
    const sendMentionAnnotation = mentionAnnotationFrom(opts?.mentions)
    const sendAnnotations = [sendKbAnnotation, sendMentionAnnotation].filter(
      (a): a is MessageAnnotation => a !== null,
    )
    // Stash the send-time payload before the busy split: a queued send's bubble
    // comes from the user_message event (text only) and needs this merge.
    if (knowledgeBases?.length || kbSegments?.length || sendAnnotations.length > 0) {
      const metaKey = `${sid}\u0000${text}`
      const queue = pendingSendMetaRef.current.get(metaKey) ?? []
      queue.push({
        ...(knowledgeBases?.length ? { knowledgeBases } : {}),
        ...(kbSegments?.length ? { kbSegments } : {}),
        ...(sendAnnotations.length > 0 ? { annotations: sendAnnotations } : {}),
      })
      pendingSendMetaRef.current.set(metaKey, queue)
      if (pendingSendMetaRef.current.size > 50) {
        const oldest = pendingSendMetaRef.current.keys().next().value
        if (oldest !== undefined) pendingSendMetaRef.current.delete(oldest)
      }
    }
    if (!busy) {
      dispatch({
        type: 'message/append',
        sessionId: sid,
        message: {
          id: uuid(),
          role: 'user',
          content: text,
          createdAt: Date.now(),
          ...(attachments?.length ? { attachments } : {}),
          ...(knowledgeBases?.length ? { knowledgeBases } : {}),
          ...(kbSegments?.length ? { kbSegments } : {}),
          ...(sendAnnotations.length > 0 ? { annotations: sendAnnotations } : {}),
        },
      })
    } else {
      // Optimistic queue row: the busy split above shows NOTHING for this send
      // until main's `queue_update` snapshot arrives, and that gap was measured
      // at three to four seconds of a silently empty strip. This is the single
      // push site (ChatComposer stays untouched); a rejected send removes exactly
      // this row again below, so no ghost survives a failure.
      optimisticEntry = addOptimistic(optimisticQueueRef.current, sid, text)
      if (optimisticEntry) {
        bumpQueue()
        const cancelledText = cancelledOptimisticRef.current.get(cancelledOptKey(sid, optimisticEntry.id))
        if (cancelledText !== undefined) {
          cancelledOptId = optimisticEntry.id
          cancelledOptText = cancelledText
        }
      }
    }

    // Clear followUps on all assistant messages in this session (new turn started)
    const curMsgs = storeRef.current.sessions.find((s) => s.id === sid)?.messages ?? []
    for (const m of curMsgs) {
      if (m.role === 'assistant' && m.followUps) {
        dispatch({
          type: 'message/update',
          sessionId: sid,
          messageId: m.id,
          followUps: null,
          silent: true,
        })
      }
    }

    // Follow-up race: while Run #1 is still live on main, this send will be
    // queued (`{ ok: true, queued: true }`) instead of starting a new run.
    // It must NOT bump runGen / clear liveRun / clear stop timers — that would
    // misclassify Run #1's terminal events as stale. Only a truly idle send
    // supersedes the previous generation.
    const wasBusy = busy
    if (!wasBusy) {
      cancelIntentRef.current.delete(sid)
      cancelledGenRef.current.delete(sid)
      const prevStopTimer = stopTimerRef.current.get(sid)
      if (prevStopTimer !== undefined) {
        window.clearTimeout(prevStopTimer)
        stopTimerRef.current.delete(sid)
      }
    }
    const runGen = wasBusy
      ? (runGenRef.current.get(sid) ?? 0)
      : (runGenRef.current.get(sid) ?? 0) + 1
    if (!wasBusy) runGenRef.current.set(sid, runGen)
    dispatch({ type: 'agent/setRunning', running: true, sessionId: sid })
    if (!wasBusy) {
      terminalSyncRef.current.delete(sid)
      terminalLiveRef.current.delete(sid)
      liveRunRef.current.delete(sid)
    }
    kickoffRef.current.add(sid)

    // Serialize the agent:run FIRE order per session: a fast second send must not
    // overtake the first send's slow ensureDir/warmup preflight and become the run
    // goal (main's submit gate only preserves main arrival order, not renderer
    // send order).
    const prevFire = runFireChainRef.current.get(sid) ?? Promise.resolve()
    let releaseFire!: () => void
    const fireGate = new Promise<void>((r) => { releaseFire = r })
    const chained = prevFire.then(() => fireGate)
    runFireChainRef.current.set(sid, chained)
    await prevFire
    try {
    // Ensure per-session disk folder before agent:run
    try {
      const existingSession = storeRef.current.sessions.find((s) => s.id === sid)
      // Bind the project only while the session is not materialized on disk yet.
      // See shouldBindProjectPath: never gate on messages — the optimistic user
      // bubble already exists here (React re-render during `await prevFire`).
      const projectPath = shouldBindProjectPath(existingSession, opts?.projectPath)
      // Brand-new session created by onSend: session/create is dispatched but
      // React has not flushed the row into storeRef.current.sessions yet, so
      // existingSession is undefined. Without the send-time botId fallback the
      // disk row lands with no botId (missing = default), and sessionListIndex
      // / bot delete stop seeing it (R08).
      const effectiveBotId =
        existingSession?.botId ??
        opts?.botId ??
        (!existingSession && storeRef.current.activeBotId && storeRef.current.activeBotId !== DEFAULT_BOT_ID
          ? storeRef.current.activeBotId
          : undefined)
      const dirRes = (await window.api.sessionEnsureDir({
        sessionId: sid,
        // File-only first turn → wall-clock title; an empty string would stay
        // untitled (the store reserves that for attach-before-send flows).
        firstMessage: text || (attachments?.length ? sessionStampTitle() : text),
        ...(projectPath ? { projectPath } : {}),
        // #249 — a row that belongs to a non-default bot creates its folder as
        // that bot's session. `default` rows pass nothing (missing = default).
        ...(effectiveBotId && effectiveBotId !== DEFAULT_BOT_ID ? { botId: effectiveBotId } : {}),
      })) as {
        ok?: boolean
        message?: string
        value?: { relativeDir: string; createdDate: string; folderName: string }
      }
      if (dirRes?.ok && dirRes.value) {
        if (projectPath) dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath })
        dispatch({
          type: 'session/setDir',
          sessionId: sid,
          sessionDir: dirRes.value.relativeDir,
          createdDate: dirRes.value.createdDate,
          folderName: dirRes.value.folderName,
        })
      } else {
        const cur2 = storeRef.current
        const sess2 = cur2.sessions.find((s) => s.id === sid)
        if (!sess2?.sessionDir) {
          dispatch({
            type: 'message/append',
            sessionId: sid,
            message: {
              id: uuid(),
              role: 'system',
              content: dirRes?.message ?? t(localeRef.current, 'chat.failed'),
              createdAt: Date.now(),
            },
          })
          kickoffRef.current.delete(sid)
          dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
          retireOptimistic()
          return false
        }
      }
    } catch {
      const cur2 = storeRef.current
      const sess2 = cur2.sessions.find((s) => s.id === sid)
      if (!sess2?.sessionDir) {
        dispatch({
          type: 'message/append',
          sessionId: sid,
          message: {
            id: uuid(),
            role: 'system',
            content: t(localeRef.current, 'chat.failed'),
            createdAt: Date.now(),
          },
        })
        kickoffRef.current.delete(sid)
        dispatch({ type: 'agent/setRunning', running: false, sessionId: sid })
        retireOptimistic()
        return false
      }
    }

    let runFailed = false
    try {
      const cur3 = storeRef.current
      const session = cur3.sessions.find((s) => s.id === sid)
      const mo = opts?.modelOverride ?? session?.modelOverride ?? undefined
      const permissionMode = opts?.permissionMode ?? session?.permissionMode ?? { approvals: 'auto' }
      const mounts = opts?.mounts
      if (mo?.providerId && mo?.modelId && !opts?.skipGlobalLastModel) {
        setLastChatModelRef.current({
          providerId: mo.providerId,
          modelId: mo.modelId,
        })
      }
      const goal = text
      // Warm the sandbox worker pool BEFORE agent:run so the first reply reuses
      // a pre-spawned worker instead of paying the full cold-start (spawn +
      // icacls + egress + pi import) on the critical path. agent:warmup now
      // resolves when the pooled worker is ready (or fails open). Fire-and-forget
      // callers (composer focus) still just pre-warm; this await guarantees the
      // pool is ready exactly when Send needs it. No-op on non-Windows / non-sandbox.
      try {
        const api = (window.api as {
          agentWarmup?: (p: {
            sessionId: string
            modelOverride?: { providerId: string; modelId: string }
            mounts?: Record<string, unknown>
          }) => Promise<{ ok?: boolean; ready?: boolean }>
        })?.agentWarmup
        if (typeof api === 'function') {
          await api({
            sessionId: sid,
            ...(mo?.providerId && mo?.modelId ? { modelOverride: mo } : {}),
            ...(mounts && Object.keys(mounts).length ? { mounts } : {}),
          })
        }
      } catch {
        // warmup is best-effort — never block Send on a warmup failure
      }
      const runPromise = window.api.agentRun({
        sessionId: sid,
        goal,
        modelOverride: mo,
        permissionMode,
        ...(mounts && Object.keys(mounts).length ? { mounts } : {}),
        ...(opts?.mentions?.length ? { mentions: opts.mentions } : {}),
        attachments: attachments?.map((a) => ({ name: a.name, relPath: a.relPath, size: a.size })),
      }) as Promise<{
        ok?: boolean
        queued?: boolean
        message?: string
        fatiaoCode?: string
      }>
      // Next send may fire now — send order preserved by the chain.
      releaseFire()
      const res = await runPromise
      // A queued follow-up accepted by main while Run #1 streams: never let
      // this call's finally clear liveRun / kickoff owned by Run #1.
      if (res && res.ok === true && (res as { queued?: boolean }).queued && wasBusy) {
        if (cancelledOptId && cancelledOptText !== undefined) {
          void window.api.agentQueueRemove({
            sessionId: sid,
            layer: 'followUp',
            index: 0,
            expectedText: cancelledOptText,
          }).catch(() => {})
        }
        refreshHeldQueueIfCancelled(sid)
        return true
      }
      const stale = runGenRef.current.get(sid) !== runGen
      if (res && res.ok === false) runFailed = true
      if (res && res.ok === false) {
        // Queue full / rejected: the goal never entered the run and never entered
        // the native queue, so the optimistic row this call placed is a ghost and
        // must go now — main will never send the snapshot that would retire it.
        retireOptimistic()
      }
      if (stale) return cancelledGenRef.current.get(sid) === runGen || !runFailed
      if (res && res.ok === false) {
        // Queue full / rejected: the goal never entered the run and never entered
        // the native queue. Signal failure so the composer can roll back its
        // optimistic clear instead of dropping the user's attachments.
        if (cancelIntentRef.current.has(sid)) {
          if (!terminalLiveRef.current.has(sid)) {
            terminalSyncRef.current.add(sid)
            dispatch({
              type: 'message/append',
              sessionId: sid,
              message: {
                id: uuid(),
                role: 'system',
                content: t(localeRef.current, 'chat.cancelled'),
                createdAt: Date.now(),
              },
            })
          }
        } else {
          terminalSyncRef.current.add(sid)
          if (!terminalLiveRef.current.has(sid)) {
            dispatch({
              type: 'message/append',
              sessionId: sid,
              message: {
                id: uuid(),
                role: 'system',
                content: friendlyAgentError(localeRef.current, res),
                createdAt: Date.now(),
              },
            })
          }
        }
      }
    } catch (err) {
      runFailed = true
      // IPC threw: main never acknowledged the goal, so no snapshot will arrive
      // to retire the optimistic row this call placed.
      retireOptimistic()
      if (wasBusy) return false
      if (runGenRef.current.get(sid) !== runGen) return cancelledGenRef.current.get(sid) === runGen || !runFailed
      if (cancelIntentRef.current.has(sid)) {
        if (!terminalLiveRef.current.has(sid)) {
          terminalSyncRef.current.add(sid)
          dispatch({
            type: 'message/append',
            sessionId: sid,
            message: {
              id: uuid(),
              role: 'system',
              content: t(localeRef.current, 'chat.cancelled'),
              createdAt: Date.now(),
            },
          })
        }
      } else {
        dispatch({
          type: 'message/append',
          sessionId: sid,
          message: {
            id: uuid(),
            role: 'system',
            content: friendlyAgentError(localeRef.current, {
              message: err instanceof Error ? err.message : undefined,
            }),
            createdAt: Date.now(),
          },
        })
      }
    } finally {
      if (!wasBusy && runGenRef.current.get(sid) === runGen) {
        kickoffRef.current.delete(sid)
        liveRunRef.current.delete(sid)
        void syncSessionBusy(sid, dispatch, localBusy(sid))
      }
      // A row still unreconciled here means main accepted the goal (accepted
      // sends are exactly the ones that keep runFailed false) and the snapshot is
      // merely in flight, so it is deliberately NOT dropped: reconcileOptimistic
      // retires it on arrival and the entry keeps the strip populated until then.
      if (runFailed) retireOptimistic()
    }
    return cancelledGenRef.current.get(sid) === runGen || !runFailed
    } finally {
      releaseFire()
      if (runFireChainRef.current.get(sid) === chained) runFireChainRef.current.delete(sid)
    }
  }

  // ---- editAndRerun: edit a user message in place, truncate after it, restart run ----
  // Replicates runOne tail (ensureDir + agentRun + bookkeeping) minus the user-message
  // append; passes editLastUser:true so main re-parents the transcripts leaf.
  const editAndRerun = async (
    sessionId: string,
    messageId: string,
    newContent: string,
    editKbIds?: string[],
    editKbSegments?: KBTextSegment[],
    editKbNames?: { id: string; name: string }[],
  ): Promise<void> => {
    const trimmed = newContent.trim()
    if (!trimmed) return

    // Running guard: never truncate while this session has an in-flight run — throw
    // so the caller keeps the edit open and shows feedback. Mirrors onSend's isBusy
    // gate (runOne has no guard).
    const sess = storeRef.current.sessions.find((s) => s.id === sessionId)
    const isBusy =
      sess?.running ||
      kickoffRef.current.has(sessionId)
    if (isBusy) throw new Error('E_SESSION_RUNNING')

    // Drop pending queue entries — they reference context truncation will remove.
    clearSessionQueue(sessionId)

    // Clear followUps on all assistant messages in this session (new turn started) —
    // same parity as runOne so stale chips don't survive on earlier messages.
    const curMsgs = sess?.messages ?? []
    for (const m of curMsgs) {
      if (m.role === 'assistant' && m.followUps) {
        dispatch({
          type: 'message/update',
          sessionId,
          messageId: m.id,
          followUps: null,
          silent: true,
        })
      }
    }

    // Attachment context is forwarded to the agent as payload; goal stays text-only.
    const editedAtts = sess?.messages.find((m) => m.id === messageId)?.attachments
    const goal = trimmed

    // New user send supersedes cancel intent — must show running immediately.
    cancelIntentRef.current.delete(sessionId)
    cancelledGenRef.current.delete(sessionId)
    const prevStopTimer = stopTimerRef.current.get(sessionId)
    if (prevStopTimer !== undefined) {
      window.clearTimeout(prevStopTimer)
      stopTimerRef.current.delete(sessionId)
    }
    const runGen = (runGenRef.current.get(sessionId) ?? 0) + 1
    runGenRef.current.set(sessionId, runGen)
    dispatch({ type: 'agent/setRunning', running: true, sessionId })
    terminalSyncRef.current.delete(sessionId)
    terminalLiveRef.current.delete(sessionId)
    liveRunRef.current.delete(sessionId)
    kickoffRef.current.add(sessionId)

    // Serialize the agent:run FIRE order per session — same chain as runOne, so an
    // edit-rerun cannot overtake an in-flight first send (or vice versa).
    const prevFire = runFireChainRef.current.get(sessionId) ?? Promise.resolve()
    let releaseFire!: () => void
    const fireGate = new Promise<void>((r) => { releaseFire = r })
    const chained = prevFire.then(() => fireGate)
    runFireChainRef.current.set(sessionId, chained)
    await prevFire
    try {
    // Ensure per-session disk folder before agent:run
    try {
      const dirRes = (await window.api.sessionEnsureDir({
        sessionId,
        firstMessage: trimmed,
        // #249 — stamp the folder with the row's bot (absent = default).
        ...(storeRef.current.sessions.find((s) => s.id === sessionId)?.botId
          ? { botId: storeRef.current.sessions.find((s) => s.id === sessionId)!.botId! }
          : {}),
      })) as {
        ok?: boolean
        message?: string
        value?: { relativeDir: string; createdDate: string; folderName: string }
      }
      if (dirRes?.ok && dirRes.value) {
        dispatch({
          type: 'session/setDir',
          sessionId,
          sessionDir: dirRes.value.relativeDir,
          createdDate: dirRes.value.createdDate,
          folderName: dirRes.value.folderName,
        })
      } else {
        const cur2 = storeRef.current
        const sess2 = cur2.sessions.find((s) => s.id === sessionId)
        if (!sess2?.sessionDir) {
          dispatch({
            type: 'message/append',
            sessionId,
            message: {
              id: uuid(),
              role: 'system',
              content: dirRes?.message ?? t(localeRef.current, 'chat.failed'),
              createdAt: Date.now(),
            },
          })
          kickoffRef.current.delete(sessionId)
          dispatch({ type: 'agent/setRunning', running: false, sessionId })
          return
        }
      }
    } catch {
      const cur2 = storeRef.current
      const sess2 = cur2.sessions.find((s) => s.id === sessionId)
      if (!sess2?.sessionDir) {
        dispatch({
          type: 'message/append',
          sessionId,
          message: {
            id: uuid(),
            role: 'system',
            content: t(localeRef.current, 'chat.failed'),
            createdAt: Date.now(),
          },
        })
        kickoffRef.current.delete(sessionId)
        dispatch({ type: 'agent/setRunning', running: false, sessionId })
        return
      }
    }

    // Only now that ensureDir resolved (or the session already owns a dir) may we
    // mutate + truncate — a failed ensureDir must not leave the renderer truncated
    // with no run.
    // Recompute the knowledge annotation for the edited @-selection; other
    // plugins' annotations on this row are preserved (the field is the WHOLE
    // list, so dropping them here would delete durable plugin metadata).
    const editRow = storeRef.current.sessions
      .find((s) => s.id === sessionId)
      ?.messages.find((m) => m.id === messageId)
    const keptAnnotations = sanitizeAnnotationList(editRow?.annotations).filter(
      (a) => !(a.plugin === 'knowledge' && a.kind === 'kb'),
    )
    const editKbAnnotation = kbAnnotationFrom(editKbNames)
    const editAnnotations = [...keptAnnotations, ...(editKbAnnotation ? [editKbAnnotation] : [])]
    dispatch({
      type: 'message/update',
      sessionId,
      messageId,
      content: newContent,
      ...(editKbSegments?.length ? { kbSegments: editKbSegments } : { kbSegments: null }),
      ...(editKbNames?.length ? { knowledgeBases: editKbNames } : { knowledgeBases: null }),
      annotations: editAnnotations.length > 0 ? editAnnotations : null,
    })
    dispatch({ type: 'message/truncateAfter', sessionId, id: messageId })
    // Invalidate the persisted page cache at the same instant the live store is
    // truncated: the 400ms debounced save can lose the race against a reload,
    // which would restore the abandoned branch (issue #88).
    dropCachedPage(sessionId)

    try {
      const cur3 = storeRef.current
      const session = cur3.sessions.find((s) => s.id === sessionId)
      const mo = session?.modelOverride ?? undefined
      const permissionMode = session?.permissionMode ?? { approvals: 'auto' }
      const kbIds = editKbIds ?? getKbIds(session)
      // Carry session mounts (kb + any plugin mounts) and re-pin kb.
      const mounts: Record<string, unknown> = { ...(session?.mounts ?? {}), kb: kbIds }
      if (mo?.providerId && mo?.modelId) {
        setLastChatModelRef.current({
          providerId: mo.providerId,
          modelId: mo.modelId,
        })
      }
      const runPromise = window.api.agentRun({
        sessionId,
        goal,
        modelOverride: mo,
        permissionMode,
        editLastUser: true,
        ...(Object.keys(mounts).length ? { mounts } : {}),
        attachments: editedAtts?.map((a) => ({ name: a.name, relPath: a.relPath, size: a.size })),
      }) as Promise<{
        ok?: boolean
        message?: string
        fatiaoCode?: string
      }>
      // Next send may fire now — send order preserved by the chain.
      releaseFire()
      const res = await runPromise
      if (runGenRef.current.get(sessionId) !== runGen) return
      if (res && res.ok === false) {
        if (cancelIntentRef.current.has(sessionId)) {
          if (!terminalLiveRef.current.has(sessionId)) {
            terminalSyncRef.current.add(sessionId)
            dispatch({
              type: 'message/append',
              sessionId,
              message: {
                id: uuid(),
                role: 'system',
                content: t(localeRef.current, 'chat.cancelled'),
                createdAt: Date.now(),
              },
            })
          }
        } else {
          terminalSyncRef.current.add(sessionId)
          if (!terminalLiveRef.current.has(sessionId)) {
            dispatch({
              type: 'message/append',
              sessionId,
              message: {
                id: uuid(),
                role: 'system',
                content: friendlyAgentError(localeRef.current, res),
                createdAt: Date.now(),
              },
            })
          }
        }
      }
    } catch (err) {
      if (runGenRef.current.get(sessionId) !== runGen) return
      if (cancelIntentRef.current.has(sessionId)) {
        if (!terminalLiveRef.current.has(sessionId)) {
          terminalSyncRef.current.add(sessionId)
          dispatch({
            type: 'message/append',
            sessionId,
            message: {
              id: uuid(),
              role: 'system',
              content: t(localeRef.current, 'chat.cancelled'),
              createdAt: Date.now(),
            },
          })
        }
      } else {
        dispatch({
          type: 'message/append',
          sessionId,
          message: {
            id: uuid(),
            role: 'system',
            content: friendlyAgentError(localeRef.current, {
              message: err instanceof Error ? err.message : undefined,
            }),
            createdAt: Date.now(),
          },
        })
      }
    } finally {
      if (runGenRef.current.get(sessionId) === runGen) {
        kickoffRef.current.delete(sessionId)
        liveRunRef.current.delete(sessionId)
        void syncSessionBusy(sessionId, dispatch, localBusy(sessionId))
      }
    }
    } finally {
      releaseFire()
      if (runFireChainRef.current.get(sessionId) === chained) runFireChainRef.current.delete(sessionId)
    }
  }

  // ---- onSend: route to enqueue or runOne. Returns false if queue full (composer keeps text). ----
  const onSend = useCallback(
    async (
      text: string,
      opts?: {
        modelOverride?: import('../types/session').ModelOverride | null
        skipGlobalLastModel?: boolean
        permissionMode?: SessionPermissionMode
        attachments?: Attachment[]
        knowledgeBases?: { id: string; name: string }[]
        kbSegments?: KBTextSegment[]
        mounts?: Record<string, unknown>
        projectPath?: string | null
        mentions?: BotMentionToken[]
      },
      attachments?: Attachment[],
    ): Promise<boolean> => {
      const trimmed = text.trim()
      const atts = attachments ?? opts?.attachments
      const sendMentions = opts?.mentions
      if (!trimmed && !atts?.length && !sendMentions?.length) return false
      if (sendLockRef.current) return false
      sendLockRef.current = true

      const cur = storeRef.current
      let sid = cur.activeSessionId

      const justCreated = !sid
      // Resolve the target bot synchronously: session/create below is dispatched
      // asynchronously, so runOne cannot rely on the row being in the store yet.
      const createdBotId =
        justCreated && cur.activeBotId && cur.activeBotId !== DEFAULT_BOT_ID ? cur.activeBotId : undefined
      const mo = opts?.modelOverride
      if (!sid) {
        sid = uuid()
        // Bind the project on disk BEFORE the row appears in the renderer store.
        // Mounting ChatComposer right after this dispatch triggers background
        // readers (the todo dock's state read, the composer warmup) that resolve
        // the session dir through the host's ensureSessionDir service WITHOUT a
        // projectPath — whoever writes first wins, so the user's pick must land
        // first (the store also promotes a still-unused entry, belt and braces).
        let preDir: { relativeDir: string; createdDate: string; folderName: string } | undefined
        if (opts?.projectPath) {
          try {
            const newBotId = cur.sessions.find((s) => s.id === sid)?.botId ?? createdBotId
            const pre = (await window.api.sessionEnsureDir({
              sessionId: sid,
              firstMessage: trimmed,
              projectPath: opts.projectPath,
              ...(newBotId ? { botId: newBotId } : {}),
            })) as { ok?: boolean; value?: { relativeDir: string; createdDate: string; folderName: string } }
            if (pre?.ok && pre.value) preDir = pre.value
          } catch {
            /* fall through — runOne retries the same call */
          }
        }
        dispatch({
          type: 'session/create',
          sessionId: sid,
          modelOverride: opts?.skipGlobalLastModel ? null : mo ?? null,
          botId: cur.activeBotId ?? undefined,
        })
        // Do NOT copy send-time KB ids onto the session. That field is the
        // composer draft; writing it here remounts chips in ChatComposer after
        // NewTaskPage unmounts. The run reads ids from opts / knowledgeBases.
        if (opts?.projectPath) dispatch({ type: 'session/setProjectPath', sessionId: sid, projectPath: opts.projectPath })
        if (preDir) {
          dispatch({
            type: 'session/setDir',
            sessionId: sid,
            sessionDir: preDir.relativeDir,
            createdDate: preDir.createdDate,
            folderName: preDir.folderName,
          })
        }
      } else if (mo && !opts?.skipGlobalLastModel) {
        dispatch({ type: 'session/setModelOverride', sessionId: sid, modelOverride: mo })
      }

      if (opts?.permissionMode) {
        dispatch({ type: 'session/setPermissionMode', sessionId: sid, permissionMode: opts.permissionMode })
      }

      const mentionFallback = sendMentions?.length ? sendMentions.map((m) => `@${m.name}`).join(' ') : ''
      const rowTitle = sessionRowTitle(trimmed || mentionFallback || (atts?.length ? sessionStampTitle() : ''))
      if (justCreated) {
        dispatch({ type: 'session/rename', sessionId: sid, title: rowTitle })
      } else {
        const session = cur.sessions.find((s) => s.id === sid)
        const defaultTitles = new Set([
          t('zh', 'nav.newSession'),
          t('en', 'nav.newSession'),
          t('zh', 'task.defaultTitle'),
          t('en', 'task.defaultTitle'),
          '新会话', // legacy persisted title matching, not UI copy
        ])
        if (session && defaultTitles.has(session.title)) {
          dispatch({ type: 'session/rename', sessionId: sid, title: rowTitle })
        }
      }

      sendLockRef.current = false

      // Always run — main owns the queue (submitGoal routes streaming→followUp,
      // idle→prompt). The renderer never holds or drains a local queue.
      // Propagate runOne's verdict: false = the goal was rejected (queue full,
      // ensureDir failure, IPC throw) and the composer must roll back its
      // optimistic clear, otherwise attachments vanish with no trace.
      const ok = await runOne(
        sid,
        trimmed,
        createdBotId ? { ...opts, botId: createdBotId } : opts,
        atts,
        opts?.knowledgeBases,
        opts?.kbSegments,
      )
      // A fresh send is what drains a held queue, so the held view retires here
      // (only on success: a rejected send leaves the armed rows untouched).
      if (ok) releaseHeldQueue(sid)
      return ok
    },
    [dispatch],
  )

  const onStop = useCallback(() => {
    const cur = storeRef.current
    const sid = cur.activeSessionId
    if (!sid) return
    // Pin what is still armed before the abort settles: main keeps these rows
    // (next send drains them), so the strip must keep showing them.
    const armed = deriveQueueRows(sid)
    if (armed.length > 0) {
      heldQueueRef.current.set(sid, armed)
      bumpQueue()
    }
    // Stop = abort the current run; keep queue entries. Pi-native abort preserves
    // the queue so main continues draining it on the next run.
    // Mark promote cancellation; queue_update decides whether text still exists.
    abortedPromoteRef.current.add(sid)
    if (releaseAbortedPendingPromote(
      pendingPromoteRef.current,
      queueMirrorRef.current,
      dispatch,
      sid,
    )) {
      abortedPromoteRef.current.delete(sid)
    }
    // Allow cancelled agent:log through even if a prior sync fail marked the session.
    terminalSyncRef.current.delete(sid)
    cancelIntentRef.current.set(sid, Date.now())
    const curGen = runGenRef.current.get(sid) ?? 0
    if (!cancelledGenRef.current.has(sid)) cancelledGenRef.current.set(sid, curGen)
    const stopGen = curGen + 1
    runGenRef.current.set(sid, stopGen)
    // Cancel current only; queue cleared above.
    kickoffRef.current.delete(sid)
    void window.api.agentCancel({ sessionId: sid }).finally(() => {
      if (runGenRef.current.get(sid) !== stopGen) return
      void syncSessionBusy(sid, dispatch, localBusy(sid))
    })
    // Replace prior safety timer (double-stop).
    const prev = stopTimerRef.current.get(sid)
    if (prev !== undefined) window.clearTimeout(prev)
    // Safety net: if still same gen + cancel intent, re-sync busy (queue may remain).
    const timer = window.setTimeout(() => {
      stopTimerRef.current.delete(sid)
      if (runGenRef.current.get(sid) !== stopGen) return
      if (!cancelIntentRef.current.has(sid)) return
      void syncSessionBusy(sid, dispatch, localBusy(sid))
    }, 1500)
    stopTimerRef.current.set(sid, timer)
  }, [dispatch])

  const onAskUserAnswer = useCallback(
    (requestId: string, value: string | string[] | boolean | null) => {
      // Clear from map by matching requestId
      for (const [sid, p] of askUserBySessionRef.current) {
        if (p.requestId === requestId) {
          askUserBySessionRef.current.delete(sid)
          setAskUserTick((t) => t + 1)
          break
        }
      }
      void window.api.agentAnswer({ requestId, value })
    },
    [],
  )

  const updateQueuedMessage = useCallback(
    async (id: string, text: string): Promise<boolean> => {
      const sid = storeRef.current.activeSessionId
      if (!sid) return false
      const trimmed = text.trim()
      if (!trimmed) return false
      const entry = mirrorEntryById(sid, id)
      if (!entry) {
        // Optimistic row with no mirror yet: update the pending row itself
        // (and the recorded cancellation text) instead of trapping the edit
        // box open with a silent `false`.
        if (isOptimisticId(id)) {
          const list = optimisticQueueRef.current.bySession.get(sid) ?? []
          const hit = list.find((e) => e.id === id)
          if (hit) {
            hit.text = trimmed
            const heldOpt = heldQueueRef.current.get(sid)
            if (heldOpt?.some((r) => r.id === id)) {
              heldQueueRef.current.set(
                sid,
                heldOpt.map((r) => (r.id === id ? { ...r, text: trimmed } : r)),
              )
            }
            bumpQueue()
            return true
          }
          cancelledOptimisticRef.current.set(cancelledOptKey(sid, id), trimmed)
          return true
        }
        // Held row (Stop pinned it) after the mirror snapshot was cleared: keep
        // the pinned view editable and notify main through the recovered locator.
        const held = heldQueueRef.current.get(sid)
        const heldRow = held?.find((r) => r.id === id)
        if (heldRow) {
          if (heldRow.text === trimmed) return true
          const loc = heldEntryById(sid, heldRow)
          if (loc) {
            const res = (await window.api.agentQueueEdit({
              sessionId: sid,
              layer: loc.layer,
              index: loc.index,
              expectedText: loc.text,
              newText: trimmed,
            })) as { ok?: boolean } | undefined
            if (res?.ok !== true) return false
          }
          const nextRow = loc
            ? { ...heldRow, id: queueHash(sid, trimmed, loc.layer, loc.index), text: trimmed }
            : { ...heldRow, text: trimmed }
          heldQueueRef.current.set(
            sid,
            held!.map((r) => (r.id === id ? nextRow : r)),
          )
          bumpQueue()
          return true
        }
        return false
      }
      if (trimmed === entry.text) return true
      const res = (await window.api.agentQueueEdit({
        sessionId: sid,
        layer: entry.layer,
        index: entry.index,
        expectedText: entry.text,
        newText: trimmed,
      })) as { ok?: boolean } | undefined
      const ok = res?.ok === true
      if (ok) {
        const held = heldQueueRef.current.get(sid)
        if (held?.some((r) => r.id === id)) {
          const nextId = queueHash(sid, trimmed, entry.layer, entry.index)
          heldQueueRef.current.set(
            sid,
            held.map((r) => (r.id === id ? { ...r, id: nextId, text: trimmed } : r)),
          )
          bumpQueue()
        }
      }
      return ok
    },
    [],
  )

  const cancelQueuedMessage = useCallback((id: string): void => {
    const sid = storeRef.current.activeSessionId
    if (!sid) return
    // A held row (Stop pinned it) may have no mirror entry left to locate: capture
    // it BEFORE dropping it from the pinned view, then still forward the native
    // remove using the mirror entry OR the locator recovered from the held row.
    const held = heldQueueRef.current.get(sid)
    const heldRow = held?.find((r) => r.id === id)
    if (held && heldRow) {
      const rest = held.filter((r) => r.id !== id)
      if (rest.length > 0) heldQueueRef.current.set(sid, rest)
      else heldQueueRef.current.delete(sid)
      bumpQueue()
    }
    // An optimistic row has no mirror entry and therefore no native call to make;
    // dropping exactly this client id (and recording its pending cancel) is the
    // whole cancel until the snapshot arrives.
    if (isOptimisticId(id)) {
      const list = optimisticQueueRef.current.bySession.get(sid) ?? []
      const hit = list.find((e) => e.id === id)
      if (hit) cancelledOptimisticRef.current.set(cancelledOptKey(sid, id), hit.text)
      if (dropOptimistic(optimisticQueueRef.current, sid, id)) bumpQueue()
      return
    }
    const entry = mirrorEntryById(sid, id) ?? (heldRow ? heldEntryById(sid, heldRow) : undefined)
    if (!entry) return
    void window.api.agentQueueRemove({
      sessionId: sid,
      layer: entry.layer,
      index: entry.index,
      expectedText: entry.text,
    })
  }, [])

  // ---- promoteQueuedMessage: pi-native queue promote (↑ button) + optimistic row. ----
  // Native call is UNCHANGED: same single `agentQueuePromote({sessionId, text})`,
  // same order, no new IPC, no abort/cancel touched. Main stays the queue owner
  // and `queue_update` remains the mirror's source of truth — this only adds a
  // renderer-owned optimistic bubble so the peer sees its ↑ take effect at once.
  //
  // Display timing: the optimistic row is appended SYNCHRONOUSLY on click, before
  // the IPC is even invoked — the promoted text is visible below the active output
  // immediately. Native processing stays deferred: pi still consumes the steering
  // entry at its next turn boundary, exactly as before. The row is only a
  // placeholder until the real `user_message` event upgrades it.
  //
  // Each record survives successful ack until FIFO exact-text user_message
  // backfill. Multiple records remain independent.
  const promoteQueuedMessage = useCallback(
    async (sessionId: string, messageId: string): Promise<boolean> => {
      const text = mirrorTextById(sessionId, messageId)
      if (!text) return false
      const records = pendingPromoteRef.current.get(sessionId) ?? []
      // React can deliver a stale double-click before QueueStrip re-renders. The
      // exact occurrence reservation makes that second click a no-op.
      if (records.some((record) => record.queueId === messageId)) return false
      const pendingId = uuid()
      const reservation: PendingPromote = { messageId: pendingId, text, queueId: messageId, state: 'pending' }
      // Reserve and hide BEFORE append/IPC so event-before-ack can resolve this row.
      abortedPromoteRef.current.delete(sessionId)
      pendingPromoteRef.current.set(sessionId, [...records, reservation])
      bumpQueue()
      // Immediate display: dispatch BEFORE invoking/awaiting the IPC. Identity is
      // `pendingId` — NEVER a text/hash comparison — so an ordinary historical
      // user row with the same text is not a reason to suppress this row: two
      // distinct same-text turns must stay two distinct rows.
      // Text-only on purpose: the queue payload carries no attachments/KB
      // metadata, so none are invented here.
      dispatch({
        type: 'message/append',
        sessionId,
        message: {
          id: pendingId,
          role: 'user',
          content: text,
          createdAt: Date.now(),
          steering: true,
          steeringPending: true,
        },
      })
      try {
        const res = (await window.api.agentQueuePromote({ sessionId, text })) as
          | { ok?: boolean }
          | undefined
        if (res?.ok !== true) {
          // Failed ack removes only this promote's still-pending row and record.
          dispatch({ type: 'message/removePending', sessionId, messageId: pendingId })
          releasePendingPromote(pendingPromoteRef.current, sessionId, pendingId)
          bumpQueue()
          return false
        }
        // Success retains record until pi emits real user_message.
        markPendingPromoteAcked(pendingPromoteRef.current, sessionId, pendingId)
        return true
      } catch {
        // Rejected IPC: drop ONLY a row still marked pending. A row already
        // upgraded by the real event is a strict no-op.
        dispatch({ type: 'message/removePending', sessionId, messageId: pendingId })
        releasePendingPromote(pendingPromoteRef.current, sessionId, pendingId)
        bumpQueue()
        return false
      }
    },
    [dispatch],
  )

  const onRespondApproval = useCallback(
    async (requestId: string, choice: ApprovalChoice, reason?: string) => {
      const trimmed = reason?.trim()
      const res = await window.api.agentApprove({
        requestId,
        choice,
        ...(trimmed ? { reason: trimmed } : {}),
      })
      if (res?.ok) {
        for (const [sid, list] of Array.from(pendingApprovalsBySessionRef.current.entries())) {
          const next = list.filter((req) => req.requestId !== requestId)
          if (next.length === 0) pendingApprovalsBySessionRef.current.delete(sid)
          else pendingApprovalsBySessionRef.current.set(sid, next)
        }
        setApprovalTick((t) => t + 1)
      }
      return res
    },
    [],
  )

  const activeId = store.activeSessionId
  void todoTick
  void subagentTick
  void queueVersion
  void askUserTick
  void approvalTick
  const todoSnapshot = activeId ? (todoBySessionRef.current.get(activeId) ?? null) : null
  const subagentSnapshot = activeId ? (subagentBySessionRef.current.get(activeId) ?? null) : null
  const askUserPrompt = activeId ? (askUserBySessionRef.current.get(activeId) ?? null) : null
  const pendingApprovals = activeId ? (pendingApprovalsBySessionRef.current.get(activeId) ?? []) : []

  // Derive the display queue from the mirror (stable ids, no uuid jitter). Order:
  // steering first, then followUp — matches the pi-native queue snapshot order.
  // Derive the display queue from the mirror (stable ids, no uuid jitter) and
  // then append rows still waiting for their snapshot, so a send taken during a
  // run is visible at once instead of three to four seconds later.
  const liveQueue = deriveQueueRows(activeId)
  // Held view (F2): Stop keeps main's queue, so an empty live list did not mean
  // "nothing will run" — keep showing what is parked, with the held caption
  // (and without ↑, because that send would drive it).
  const heldRows = (activeId && heldQueueRef.current.get(activeId)) || []
  const messageQueue: QueuedMessage[] = liveQueue.length > 0 ? liveQueue : heldRows
  const queueHeld = heldRows.length > 0

  return {
    onSend,
    editAndRerun,
    onStop,
    running,
    askUserPrompt,
    onAskUserAnswer,
    pendingApprovals,
    onRespondApproval,
    todoSnapshot,
    subagentSnapshot,
    messageQueue,
    queueHeld,
    promoteQueuedMessage,
    updateQueuedMessage,
    cancelQueuedMessage,
  }
}
