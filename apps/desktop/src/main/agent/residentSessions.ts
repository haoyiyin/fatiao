import type { AgentSession, AgentSessionEvent, SessionManager } from '@earendil-works/pi-coding-agent'
import type { AgentEvent } from './types'
import { runRegistry, MAX_SESSION_QUEUE } from './runRegistry'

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
// Resident session cache keyed by sessionId. Rebuild is triggered ONLY by a
// change in the enabled-skill set (skillFingerprint). A model/thinkingLevel
// change does NOT rebuild: it is hot-swapped on the resident session via
// setModel/setThinkingLevel diff-apply.
interface ResidentPiSession {
  session: AgentSession
  manager: SessionManager
  lastUsedAt: number
  // Enabled-skill set join — the sole rebuild trigger. Model/thinkingLevel
  // live on the session and are diff-applied, never part of this key.
  skillFingerprint: string
  /** Resident forwarder unsubscribe (Phase 2 / Slice 2.1). Detached on dispose. */
  unsubForwarder?: () => void
}

const residentSessions = new Map<string, ResidentPiSession>()

// ── resident session reaper (Phase 1.3) ──
// LRU past RESIDENT_SESSION_MAX or idle > RESIDENT_SESSION_IDLE_MS.
// Skips streaming / pendingMessageCount>0 (would lose queued work).
const RESIDENT_SESSION_IDLE_MS = 30 * 60_000
const RESIDENT_SESSION_MAX = 8
const RESIDENT_REAPER_INTERVAL_MS = 5 * 60_000

// Skill set is the ONLY rebuild trigger. Model/thinkingLevel changes are
// hot-swapped on the resident session via setModel/setThinkingLevel diff-apply
// (see cache-hit branch), so they no longer belong in the fingerprint.
export function computeSkillFingerprint(enabledSkillPaths: string[]): string {
  return enabledSkillPaths.join('|')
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
function extractUserText(message: AnyMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((p: any) => p && p.type === 'text')
    .map((p: any) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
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
      sink?.({ sessionId, runId, kind: 'user_message', ts: Date.now(), text })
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
      .filter(([, c]) => !c.session.isStreaming && c.session.pendingMessageCount === 0)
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
    if (c.session.isStreaming || c.session.pendingMessageCount > 0) continue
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
  residentLocks.set(sessionId, prev.then(() => curr))
  try {
    await prev
    return await fn()
  } finally {
    release()
    if (residentLocks.get(sessionId) === curr) residentLocks.delete(sessionId)
  }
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
      return { ok: false, message: `会话排队已满（最多 ${MAX_SESSION_QUEUE} 条）` }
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

// Re-add a cleared native queue (best-effort) so a failed promote loses nothing.
async function restoreNativeQueue(cleared: { steering: string[]; followUp: string[] }, session: AgentSession): Promise<void> {
  for (const s of cleared.steering) {
    try { await session.steer(s) } catch { /* best-effort */ }
  }
  for (const f of cleared.followUp) {
    try { await session.followUp(f) } catch { /* best-effort */ }
  }
}

// Promote a queued item to the front: clear native queue, steer promoted text
// into the live stream, re-queue the rest (steering→steer, followUp→followUp).
// Idle promote restores the rest + returns E_SESSION_IDLE → caller submitGoal.
export async function promoteResident(
  sessionId: string,
  text: string,
): Promise<{ ok: boolean; fatiaoCode?: string; message?: string }> {
  const resident = getResident(sessionId)
  if (!resident) return { ok: false, message: 'no-resident' }

  return withResidentLock(sessionId, async () => {
    const session = resident.session
    const cleared = session.clearQueue()
    const sIdx = cleared.steering.indexOf(text)
    const fIdx = cleared.followUp.indexOf(text)
    const inSteering = sIdx >= 0
    const inFollowUp = fIdx >= 0
    if (!inSteering && !inFollowUp) {
      await restoreNativeQueue(cleared, session) // not present — put it back
      return { ok: false, message: '队列中无此条' }
    }
    const restSteering = cleared.steering.filter((_, i) => !(inSteering && i === sIdx))
    const restFollowUp = cleared.followUp.filter((_, i) => !(inFollowUp && i === fIdx))

    if (session.isStreaming) {
      try {
        await session.steer(text) // deliver promoted text into the live stream
      } catch (e) {
        await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, session)
        return { ok: false, message: e instanceof Error ? e.message : String(e) }
      }
      for (const s of restSteering) {
        try { await session.steer(s) } catch { /* best-effort */ }
      }
      for (const f of restFollowUp) {
        try { await session.followUp(f) } catch { /* best-effort */ }
      }
      return { ok: true }
    }

    // Idle: restore the rest, let the caller start a fresh run with `text`.
    await restoreNativeQueue({ steering: restSteering, followUp: restFollowUp }, session)
    return { ok: false, fatiaoCode: 'E_SESSION_IDLE' }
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

export type { ResidentPiSession }
