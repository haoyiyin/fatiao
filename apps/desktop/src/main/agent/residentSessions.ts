import type { AgentSession, AgentSessionEvent, SessionManager } from '@earendil-works/pi-coding-agent'
import type { AgentEvent } from './types'
import { runRegistry, MAX_SESSION_QUEUE } from './runRegistry'
import { promoteQueue, editInQueue, removeAt } from './queueOps'
import type { QueueLocator } from './queueOps'
import { stripDisplayAttachmentSuffix } from './attachmentContext'

// ── resident pi session cache (Phase 1 / Slice 1.1) ──────────────
// One long-lived AgentSession per sessionId, kept open across runs.
//
// Why not dispose between runs: AgentSession.dispose() tears down the agent,
// bash guard, extension runner, event listeners and session resources in full.
// Instead each run prompts the resident session and only aborts the in-flight
// prompt on completion; the session stays open so Phase 2 queue semantics can
// reuse it without rebuild. This cache is the single source of truth that
// Phase 2's queue reads from.
//
// Resident session cache keyed by sessionId. Rebuild is triggered when the
// SYSTEM-PROMPT INPUTS change — currently the enabled-skill set and the
// @-attached KB list; any future per-run prompt input must join
// computePromptInputsFingerprint. Why: pi's DefaultResourceLoader computes
// this.systemPrompt ONCE in load() and getSystemPrompt() returns that cached
// string, so a reused resident session would otherwise keep serving the FIRST
// run's inputs to the model (skills or KB mounts) while the preview row showed
// the current run's. Model/thinkingLevel changes do NOT rebuild: they are
// hot-swapped on the resident session via setModel/setThinkingLevel diff-apply.
interface ResidentPiSession {
  session: AgentSession
  manager: SessionManager
  lastUsedAt: number
  /**
   * Fingerprint of every per-run system-prompt input (skills + KB mounts).
   * Extend computePromptInputsFingerprint when a new input appears.
   */
  promptInputsFingerprint: string
  /** Resident forwarder unsubscribe (Phase 2 / Slice 2.1). Detached on dispose. */
  unsubForwarder?: () => void
}

const residentSessions = new Map<string, ResidentPiSession>()

// ── resident session reaper (Phase 1.3) ──
// LRU past RESIDENT_SESSION_MAX or idle > RESIDENT_SESSION_IDLE_MS.
// Skips streaming / pendingMessageCount>0 (would lose queued work) and
// isCompacting (issue #202: disposing mid-summary kills an idle compaction pass
// for no gain — the whole point of rung 1 is that it runs while nobody waits).
const RESIDENT_SESSION_IDLE_MS = 30 * 60_000
const RESIDENT_SESSION_MAX = 8
const RESIDENT_REAPER_INTERVAL_MS = 5 * 60_000

// Per-run system-prompt inputs → one rebuild fingerprint. Order-preserving
// joins are intentional: the prompt renders each list in this order, so a
// reorder is a real prompt change. undefined and [] fold to the same empty
// value. Model/thinkingLevel changes are hot-swapped on the resident session
// via setModel/setThinkingLevel diff-apply and deliberately do NOT belong here.
// #286 — bot identity drives memory/skills/model resolution, so it must be
// part of the fingerprint to prevent cross-bot identity reuse.
export function computePromptInputsFingerprint(inputs: {
  skillPaths: readonly string[]
  kbs?: ReadonlyArray<{ id: string; name: string }>
  botId?: string
}): string {
  const skills = inputs.skillPaths.join('|')
  const kbs = (inputs.kbs ?? []).map((kb) => `${kb.id}:${kb.name}`).join('|')
  const botId = inputs.botId ?? ''
  return `${skills}\u0000${kbs}\u0000${botId}`
}

// ── Phase 2 / Slice 2.1: resident forwarder ──
// Subscribes ONCE at session creation (not per-run) and forwards queue_update
// + message_end(role=user) to the renderer over the existing agent:log channel.
// queue_update fires between runs too (idle followUp/clearQueue), so a per-run
// subscription (unsubscribed in finally) would miss it.
type ResidentSink = (e: AgentEvent) => void
let sink: ResidentSink | null = null
export function setResidentEventSink(fn: ResidentSink | null): void {
  sink = fn
}

type AnyMessage = { role?: string; content?: unknown }

// UserMessage.content is {type:'text',text} | image parts (or a raw string).
// Join only text parts; skip if empty so image-only injections emit nothing.
// Must strip trailing attachment suffix — UI shows typed text only; model still
// sees the note via steer/followUp concatenation (do not stop concatenating).
function extractUserText(message: AnyMessage): string {
  const content = message.content
  if (typeof content === 'string') return stripDisplayAttachmentSuffix(content)
  if (!Array.isArray(content)) return ''
  return stripDisplayAttachmentSuffix(
    content
      .filter((p: any) => p && p.type === 'text')
      .map((p: any) => (typeof p.text === 'string' ? p.text : ''))
      .join(''),
  )
}

// ── Slice 1: in-process turn identity ─────────────────────────────
// Stable, ordered turn marker per (sessionId, runId). The SAME runId can now
// carry ordered user/assistant turns distinguished by turnId — NOT by text/hash
// dedupe (which wrongly collapsed two distinct turns sharing text). Old
// consumers tolerate a missing turnId (optional field on AgentEvent).
//
// Canonical model (documented in comments across the producer files):
//   • pi's documented `turn_start` event is the turn boundary. The counter
//     bumps once per `turn_start` (see piSession.ts subscribe).
//   • The host's DIRECT initial user_message (agentIpc executeGoal) is the
//     canonical turn #1. The resident forwarder's echo of that SAME initial
//     message_end(role=user) is emitted AFTER the first turn_start (pi fires
//     turn_start → message_end), so currentTurnId is already #1 → the echo
//     reuses turn #1. The two emissions collapse into ONE logical turn, which
//     preserves the renderer's existing text-dedupe behavior until Slice 3.
//   • Follow-up consumed user messages (steer / followUp / remote) arrive on
//     later turn_start boundaries → fresh turns (#2, #3, …). Two logical turns
//     with identical text get distinct markers (counter, not text).
//   • turnId format `${sessionId}:${runId}#${seq}`; turnSeq is the 1-based order.
// Fallback note: UserMessage carries no stable id (role/content/timestamp only),
// so we deliberately use this session-scoped ordered counter keyed on pi's
// documented turn_start rather than guessing an undocumented message field.
export interface TurnMarker {
  turnId: string
  turnSeq: number
}
interface TurnState {
  runId: string
  seq: number
  initialEmitted: boolean
}
const turnStates = new Map<string, TurnState>()

function turnState(sessionId: string, runId: string): TurnState {
  let s = turnStates.get(sessionId)
  if (!s || s.runId !== runId) {
    // New runId → turns restart at #1. Idle (runId '') consumption is scoped
    // separately and stays legacy (no active turn) until a run starts.
    s = { runId, seq: 0, initialEmitted: false }
    turnStates.set(sessionId, s)
  }
  return s
}

// Host direct initial user_message (turn #1). Marks the run so the first pi
// turn_start does not re-bump past #1. Literal #1 = the run's first turn.
export function initialTurnId(sessionId: string, runId: string): TurnMarker {
  const s = turnState(sessionId, runId)
  s.initialEmitted = true
  return { turnId: `${sessionId}:${runId}#1`, turnSeq: 1 }
}

// pi turn_start: bump to a new turn. First turn_start of a run → #1 (matches the
// host's initial user_message); later ones increment. Same text ⇒ distinct seq.
export function bumpTurn(sessionId: string, runId: string): TurnMarker {
  const s = turnState(sessionId, runId)
  s.seq = s.seq === 0 ? 1 : s.seq + 1
  return { turnId: `${sessionId}:${runId}#${s.seq}`, turnSeq: s.seq }
}

// Current turn marker for assistant/tool/terminal events emitted between
// turn_start boundaries. null when no turn has started yet (legacy tolerance).
export function currentTurnId(sessionId: string, runId: string): TurnMarker | null {
  const s = turnStates.get(sessionId)
  if (!s || s.runId !== runId || s.seq === 0) return null
  return { turnId: `${sessionId}:${runId}#${s.seq}`, turnSeq: s.seq }
}

export function attachResidentForwarder(sessionId: string, session: AgentSession): void {
  // Rebuild path: detach any existing forwarder before re-attaching.
  const existing = residentSessions.get(sessionId)
  if (existing?.unsubForwarder) existing.unsubForwarder()
  const unsub = session.subscribe((event: AgentSessionEvent) => {
    const runId = runRegistry.getRun(sessionId)?.runId ?? ''
    if (event.type === 'queue_update') {
      sink?.({
        sessionId,
        runId,
        kind: 'queue_update',
        ts: Date.now(),
        steering: [...event.steering],
        followUp: [...event.followUp],
      })
      return
    }
    if (event.type === 'message_end' && event.message?.role === 'user') {
      const text = extractUserText(event.message as AnyMessage)
      if (!text) return
      // Slice 1.1: the resident forwarder is the SOLE owner of turn advancement and
      // bumps the shared (sessionId,runId) counter HERE — right before forwarding
      // message_end — so a follow-up user_message always gets a fresh marker (#2,
      // #3, …) regardless of the runPiGoal subscriber's order. The host's direct
      // initial user_message already claimed #1 via initialTurnId, so the forwarder's
      // echo of that SAME initial message_end bumps to #1 too and the two collapse
      // into one logical turn. Each follow-up consumed message_end is its own bump,
      // so two turns sharing text still get distinct markers (counter, not text).
      // runPiGoal must NOT bump on turn_start — that would double-count this advance.
      // Legacy: no active run (runId '') keeps emitting markerless user_message.
      const marker = runId ? bumpTurn(sessionId, runId) : null
      sink?.({
        sessionId,
        runId,
        kind: 'user_message',
        ts: Date.now(),
        text,
        ...(marker ? { turnId: marker.turnId, turnSeq: marker.turnSeq } : {}),
      })
    }
  })
  const c = residentSessions.get(sessionId)
  if (c) c.unsubForwarder = unsub
}

// ── public map accessors (Map is NOT exported; callers route through these) ──
export function getResident(sessionId: string): ResidentPiSession | undefined {
  return residentSessions.get(sessionId)
}
export function setResident(sessionId: string, value: ResidentPiSession): void {
  const existing = residentSessions.get(sessionId)
  // Preserve an existing forwarder when the set value omits one.
  if (existing && value.unsubForwarder === undefined) {
    value.unsubForwarder = existing.unsubForwarder
  }
  residentSessions.set(sessionId, value)
}
export function deleteResident(sessionId: string): void {
  residentSessions.delete(sessionId)
}

/**
 * Dispose the resident AgentSession for a sessionId and drop it from the cache.
 * Detaches the resident forwarder BEFORE dispose. Safe when none exists.
 */
export function disposeResidentSession(sessionId: string): void {
  const c = residentSessions.get(sessionId)
  if (!c) return
  if (c.unsubForwarder) c.unsubForwarder()
  c.session.dispose()
  residentSessions.delete(sessionId)
}

/** Number of currently-cached resident sessions (for tests / reaper). */
export function getResidentSessionCount(): number {
  return residentSessions.size
}

let reaperTimer: ReturnType<typeof setInterval> | null = null

function reapResidentSessions(): void {
  const now = Date.now()
  const entries = [...residentSessions.entries()]
  // LRU pass: shrink past the cap, oldest first, skipping busy sessions.
  if (residentSessions.size > RESIDENT_SESSION_MAX) {
    const ordered = entries
      .filter(([, c]) => !c.session.isStreaming && c.session.pendingMessageCount === 0 && !c.session.isCompacting)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)
    for (let i = 0; i < ordered.length && residentSessions.size > RESIDENT_SESSION_MAX; i++) {
      const [sessionId] = ordered[i]
      try {
        disposeResidentSession(sessionId)
        console.info(`[reaper] disposed resident session ${sessionId} (cap)`)
      } catch {
        // dispose should not throw
      }
    }
  }
  // Idle pass: dispose sessions untouched beyond the idle threshold.
  for (const [sessionId, c] of residentSessions.entries()) {
    if (c.session.isStreaming || c.session.pendingMessageCount > 0 || c.session.isCompacting) continue
    if (now - c.lastUsedAt <= RESIDENT_SESSION_IDLE_MS) continue
    try {
      disposeResidentSession(sessionId)
      console.info(`[reaper] disposed resident session ${sessionId} (idle)`)
    } catch {
      // dispose should not throw
    }
  }
}

/** Start the reaper once at startup (idempotent). */
export function startResidentSessionReaper(): void {
  if (reaperTimer !== null) return
  reaperTimer = setInterval(reapResidentSessions, RESIDENT_REAPER_INTERVAL_MS)
  ;(reaperTimer as { unref?: () => void }).unref?.()
}

// Phase 2 / Slice 2.2: serialize queue-touching ops per sessionId so overlapping
// IPC can't interleave + drop items. Chain releases even on throw (finally).
const residentLocks = new Map<string, Promise<void>>()

async function withResidentLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const prev = residentLocks.get(sessionId) ?? Promise.resolve()
  let release!: () => void
  const curr = new Promise<void>((r) => { release = r })
  const next = prev.then(() => curr)
  residentLocks.set(sessionId, next)
  try {
    await prev
    return await fn()
  } finally {
    release()
    if (residentLocks.get(sessionId) === next) residentLocks.delete(sessionId)
  }
}

/** Number of per-session resident lock entries still tracked (test/diagnostics). */
export function getResidentLockCount(): number {
  return residentLocks.size
}

// Queue a follow-up into a live inproc run. Idle → E_SESSION_IDLE (caller falls
// through to executeGoal). No prompt kick: pi drains the native queue itself.
export async function followUpResident(
  sessionId: string,
  text: string,
): Promise<{ ok: true; queued: true } | { ok: false; message?: string; fatiaoCode?: string }> {
  return withResidentLock(sessionId, async () => {
    const resident = getResident(sessionId)
    // Checks must run inside the lock: a lock-external read could see streaming
    // while the lock-internal state has already gone idle, exposing the race.
    if (!resident || !resident.session.isStreaming) {
      return { ok: false, fatiaoCode: 'E_SESSION_IDLE' }
    }
    if (resident.session.pendingMessageCount >= MAX_SESSION_QUEUE) {
      // zh line kept for non-UI consumers; the renderer localizes via `fatiaoCode`.
      return { ok: false, message: `会话排队已满（最多 ${MAX_SESSION_QUEUE} 条）`, fatiaoCode: 'E_QUEUE_FULL' }
    }
    try {
      // Native queue is string-only: no attachments/KB mounts travel here; the
      // caller bakes any attachment prefix into `text`, and KB scope is unchanged
      // (the current run's mounts stay fixed while streaming).
      await resident.session.followUp(text)
      return { ok: true, queued: true }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) }
    }
  })
}

// Promote a queued item to the front: clear native queue, steer promoted text
// into the live stream, re-queue the rest (steering→steer, followUp→followUp).
// Idle promote restores the rest + returns E_SESSION_IDLE → caller submitGoal.
// Shared promote logic lives in queueOps.promoteQueue (also used by the worker).
export async function promoteResident(
  sessionId: string,
  text: string,
): Promise<{ ok: boolean; fatiaoCode?: string; message?: string }> {
  const resident = getResident(sessionId)
  if (!resident) return { ok: false, message: 'no-resident' }

  return withResidentLock(sessionId, async () => {
    const r = await promoteQueue(resident.session, text)
    if (r.ok) return { ok: true }
    if (r.reason === 'idle') return { ok: false, fatiaoCode: 'E_SESSION_IDLE' }
    if (r.reason === 'not-found') return { ok: false, message: '队列中无此条' }
    return { ok: false, message: r.message ?? 'steer 失败' }
  })
}

// Clear the resident inproc session's native queue. Idempotent w/o resident.
export async function clearResidentQueue(
  sessionId: string,
): Promise<{ ok: boolean; steering?: string[]; followUp?: string[] }> {
  const resident = getResident(sessionId)
  if (!resident) return { ok: true, steering: [], followUp: [] }
  return withResidentLock(sessionId, async () => {
    const cleared = resident.session.clearQueue()
    return { ok: true, steering: cleared.steering, followUp: cleared.followUp }
  })
}

export async function editResidentQueued(
  sessionId: string,
  loc: QueueLocator,
  newText: string,
): Promise<{ ok: boolean; reason?: string; message?: string }> {
  const resident = getResident(sessionId)
  if (!resident) return { ok: false, message: 'no-resident' }
  return withResidentLock(sessionId, async () => {
    const r = await editInQueue(resident.session, loc, newText)
    if (r.ok) return { ok: true }
    if (r.reason === 'empty') return { ok: false, reason: 'empty', message: 'empty' }
    return { ok: false, reason: 'not-found', message: '队列中无此条' }
  })
}

export async function removeResidentQueued(
  sessionId: string,
  loc: QueueLocator,
): Promise<{ ok: boolean; fatiaoCode?: string; message?: string }> {
  const resident = getResident(sessionId)
  if (!resident) return { ok: false, message: 'no-resident' }

  return withResidentLock(sessionId, async () => {
    const r = await removeAt(resident.session, loc)
    if (r.ok) return { ok: true }
    return { ok: false, message: '队列中无此条' }
  })
}

export type { ResidentPiSession }
