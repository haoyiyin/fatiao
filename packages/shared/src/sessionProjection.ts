/**
 * sessionProjection — pure fold: transcript + uiEvents → UI messages.
 * No I/O, no Date.now(), no global.
 * Contract B: projectSessionView({ transcript, uiEvents }) → { messages, diagnostics }
 */

// ── Types (mirror renderer Message shape without importing renderer) ─────────
export type ProjectionRole = 'user' | 'assistant' | 'tool-call' | 'tool-result' | 'system'

export interface ProjectionAttachment {
  id: string
  name: string
  relPath: string
  size: number
  artifactId?: string
}

export interface ProjectionMessage {
  id: string
  role: ProjectionRole
  content: string
  createdAt: number
  runId?: string
  turnId?: string
  thinking?: string
  thinkingCollapsed?: boolean
  toolName?: string
  toolArgs?: unknown
  toolOk?: boolean
  toolValue?: unknown
  toolQuestion?: string
  toolRunning?: boolean
  toolCallId?: string
  toolRequestId?: string
  artifactIds?: string[]
  attachments?: ProjectionAttachment[]
  // pass-through unknowns kept verbatim
  [k: string]: unknown
}

export type UiEventKind = 'msg' | 'ask' | 'title' | 'meta'

export interface UiEvent {
  v: number
  seq: number
  ts: number
  k: UiEventKind
  id: string
  d: Record<string, unknown>
}

export interface ProjectInput {
  transcript: unknown
  uiEvents: unknown
  /**
   * Texts of turns that were logged but then ABANDONED (edit-and-rerun moved the
   * leaf pointer past them). A `msg` ui-event matching one of these is a stale
   * send the user already replaced, NOT a send pi failed to log — synthesizing it
   * would re-render the edited-away turn (#88).
   */
  superseded?: unknown
}

export interface ProjectDiagnostics {
  ignoredMissingId: number
  ignoredBadShape: number
  ignoredUnsupportedVersion: number
  /** Messages recovered from ui-events only (a send pi never logged). */
  synthesized: number
  /** Synthesis candidates dropped because the turn was abandoned by an edit. */
  supersededSuppressed: number
}

export interface ProjectResult {
  messages: ProjectionMessage[]
  diagnostics: ProjectDiagnostics
  /** Last title patch (k==='title') if any, else undefined */
  title?: string
}

// allowed patch keys that may be applied onto a message (everything in d is
// allowed except internal envelope keys; this keeps future fields forward-compat)
const ENVELOPE_KEYS = new Set(['v', 'seq', 'ts', 'k', 'id', 'd'])

/** Roles a ui-event alone may synthesize (message the user really saw). */
const ALLOWED_SYNTH_ROLES = new Set<string>(['user', 'assistant', 'system'])

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function cloneMessage(m: Record<string, unknown>): ProjectionMessage {
  // shallow clone, preserve unknown pass-throughs
  return { ...(m as ProjectionMessage) }
}

export function projectSessionView(input: ProjectInput): ProjectResult {
  const diagnostics: ProjectDiagnostics = { ignoredMissingId: 0, ignoredBadShape: 0, ignoredUnsupportedVersion: 0, synthesized: 0, supersededSuppressed: 0 }

  // ── normalize transcript ───────────────────────────────────────────────
  let transcript: Record<string, unknown>[] = []
  if (Array.isArray(input.transcript)) {
    for (const e of input.transcript) {
      if (!isRecord(e)) { diagnostics.ignoredBadShape++; continue }
      if (typeof e.id !== 'string' || e.id.length === 0) { diagnostics.ignoredMissingId++; continue }
      // require role at least; keep entry otherwise — bad role still preserved but counted?
      transcript.push(e)
    }
  } else if (input.transcript != null) {
    diagnostics.ignoredBadShape++
  }

  // de-dupe transcript by id (first wins for ordering, last content wins is NOT applied here;
  // transcript is considered source of truth order; duplicate ids keep first occurrence)
  const seenTranscriptIds = new Set<string>()
  const dedupedTranscript: Record<string, unknown>[] = []
  for (const m of transcript) {
    const id = m.id as string
    if (seenTranscriptIds.has(id)) continue
    seenTranscriptIds.add(id)
    dedupedTranscript.push(m)
  }

  // ── normalize uiEvents ─────────────────────────────────────────────────
  let rawEvents: unknown[] = []
  if (Array.isArray(input.uiEvents)) rawEvents = input.uiEvents
  else if (input.uiEvents != null) diagnostics.ignoredBadShape++

  const validEvents: UiEvent[] = []
  for (const e of rawEvents) {
    if (!isRecord(e)) { diagnostics.ignoredBadShape++; continue }
    const v = e.v
    if (v !== 1) { diagnostics.ignoredUnsupportedVersion++; continue }
    const id = e.id
    if (typeof id !== 'string' || id.length === 0) { diagnostics.ignoredMissingId++; continue }
    const seq = e.seq
    const ts = e.ts
    const k = e.k
    if (typeof seq !== 'number' || typeof ts !== 'number' || typeof k !== 'string') { diagnostics.ignoredBadShape++; continue }
    if (k !== 'msg' && k !== 'ask' && k !== 'title' && k !== 'meta') { diagnostics.ignoredBadShape++; continue }
    const d = e.d
    if (!isRecord(d)) { diagnostics.ignoredBadShape++; continue }
    validEvents.push({ v: 1, seq, ts, k: k as UiEventKind, id, d })
  }

  // stable sort by (ts, seq, id) — ensures out-of-order delivery converges
  validEvents.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts
    if (a.seq !== b.seq) return a.seq - b.seq
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

  // ── fold patches per id: later overwrites earlier field ─────────────────
  // Live renderer messages use uuid ids; the reloaded transcript uses pi's own
  // (usually hist-*) ids, so an id-only join drops every durable patch. Each
  // patch may therefore carry a `__loc` locator {role, prefix, createdAt}
  // written by the renderer; when the id misses, the locator finds the row.
  const patchesById = new Map<string, Record<string, unknown>>()
  const locatorsById = new Map<string, { role: string; prefix: string; createdAt?: number }>()
  const firstTsById = new Map<string, number>()
  let lastTitle: string | undefined
  for (const ev of validEvents) {
    if (ev.k === 'title') {
      // title: d.title or d.value or d.text — support common shapes; last wins
      const t = ev.d.title ?? ev.d.value ?? ev.d.text
      if (typeof t === 'string') lastTitle = t
      // title events don't patch messages; still track as patch-free
      continue
    }
    if (ev.k === 'meta') continue
    if (!firstTsById.has(ev.id)) firstTsById.set(ev.id, ev.ts)
    // msg / ask: fold d onto per-id patch
    const prev = patchesById.get(ev.id) ?? {}
    const next: Record<string, unknown> = { ...prev }
    for (const [kk, vv] of Object.entries(ev.d)) {
      if (ENVELOPE_KEYS.has(kk)) continue
      if (kk === '__loc') {
        if (isRecord(vv) && typeof vv.role === 'string') {
          locatorsById.set(ev.id, {
            role: vv.role,
            prefix: typeof vv.prefix === 'string' ? vv.prefix : '',
            ...(typeof vv.createdAt === 'number' ? { createdAt: vv.createdAt } : {}),
          })
        }
        continue
      }
      next[kk] = vv
    }
    patchesById.set(ev.id, next)
  }

  // Resolve locator-only patches to a UNIQUE transcript row (id matched →
  // skip; multiple candidates → nearest createdAt within 10 min, else skip).
  const LOCATOR_TS_TOLERANCE_MS = 10 * 60 * 1000
  const locatorAssignment = new Map<string, Record<string, unknown>>()
  const locatorMatchedIds = new Set<string>()
  for (const [id, patch] of patchesById) {
    if (seenTranscriptIds.has(id)) continue
    const loc = locatorsById.get(id)
    if (!loc) continue
    const candidates = dedupedTranscript.filter((m) => {
      if (m.role !== loc.role) return false
      if (!loc.prefix) return true
      return typeof m.content === 'string' && m.content.startsWith(loc.prefix)
    })
    let chosen: string | undefined
    if (candidates.length === 1) {
      chosen = candidates[0].id as string
    } else if (candidates.length > 1 && loc.createdAt !== undefined) {
      const scored = candidates
        .map((m) => ({
          id: m.id as string,
          d: Math.abs((typeof m.createdAt === 'number' ? m.createdAt : 0) - loc.createdAt!),
        }))
        .sort((a, b) => a.d - b.d)
      if (
        scored.length > 0 &&
        scored[0].d <= LOCATOR_TS_TOLERANCE_MS &&
        (scored.length === 1 || scored[0].d < scored[1].d)
      ) {
        chosen = scored[0].id
      }
    }
    if (chosen && !locatorAssignment.has(chosen)) {
      locatorAssignment.set(chosen, patch)
      locatorMatchedIds.add(id)
    }
  }

  // ── apply patches to transcript clones (preserve transcript order) ──────
  const messages: ProjectionMessage[] = []
  for (const raw of dedupedTranscript) {
    const id = raw.id as string
    const base = cloneMessage(raw)
    const patch = patchesById.get(id) ?? locatorAssignment.get(id)
    if (patch) {
      for (const [kk, vv] of Object.entries(patch)) {
        // undefined patch value deletes? No — treat undefined as explicit clear (set to undefined)
        // but keep key for diagnostics; assign directly
        ;(base as Record<string, unknown>)[kk] = vv
      }
    }
    // ensure required fields have sane defaults (pure, no Date.now())
    if (typeof base.content !== 'string') base.content = String((base as Record<string, unknown>).content ?? '')
    if (typeof base.createdAt !== 'number') base.createdAt = 0
    if (typeof base.role !== 'string') (base as Record<string, unknown>).role = 'assistant'
    messages.push(base as ProjectionMessage)
  }

  // ── synthesize UI-only messages ────────────────────────────────────────
  // A `msg` event that carries message content (role/content written by the
  // renderer when the user sends) whose id is missing from the transcript is a
  // message the user saw but pi never logged — the send died before the agent
  // loop (model preflight failure). Recovering it here keeps the conversation
  // readable after a restart without touching pi's own log format.
  const synthesized: ProjectionMessage[] = []
  // Turns pi logged on an abandoned branch (edit-and-rerun). Their ui-events are
  // stale — the user already replaced that send, so it must not be resurrected.
  const supersededKeys: { role: string; prefix: string }[] = []
  if (Array.isArray(input.superseded)) {
    for (const s of input.superseded) {
      if (!isRecord(s)) continue
      const role = typeof s.role === 'string' ? s.role : ''
      const prefix = typeof s.prefix === 'string' ? s.prefix.trim() : ''
      if (!role || !prefix) continue
      supersededKeys.push({ role, prefix })
    }
  }
  const isSuperseded = (role: string, content: string): boolean => {
    const t = content.trim()
    return supersededKeys.some((s) => s.role === role && (t === s.prefix || t.startsWith(s.prefix)))
  }
  // Never re-synthesize a message the transcript already carries: after a retry
  // pi logs the same text under its own id, and a second bubble would be a
  // duplicate of the same send (user-visible bug).
  const transcriptKeys = new Set<string>()
  for (const m of messages) {
    const r = typeof m.role === 'string' ? m.role : ''
    const t = typeof m.content === 'string' ? m.content.trim() : ''
    if (r && t) transcriptKeys.add(`${r}\u0000${t}`)
  }
  for (const [id, patch] of patchesById) {
    if (seenTranscriptIds.has(id)) continue
    // Already applied to a transcript row through its locator — synthesizing
    // again would duplicate the bubble.
    if (locatorMatchedIds.has(id)) continue
    const role = typeof patch.role === 'string' ? patch.role : ''
    if (!ALLOWED_SYNTH_ROLES.has(role)) continue
    const content = typeof patch.content === 'string' ? patch.content : ''
    if (!content) continue
    if (transcriptKeys.has(`${role}\u0000${content.trim()}`)) continue
    if (isSuperseded(role, content)) {
      diagnostics.supersededSuppressed++
      continue
    }
    synthesized.push({
      ...(patch as Record<string, unknown>),
      id,
      role: role as ProjectionRole,
      content,
      createdAt: typeof patch.createdAt === 'number' ? patch.createdAt : (firstTsById.get(id) ?? 0),
    } as ProjectionMessage)
  }
  if (synthesized.length) {
    synthesized.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    diagnostics.synthesized = synthesized.length
    messages.push(...synthesized)
  }

  return { messages, diagnostics, ...(lastTitle !== undefined ? { title: lastTitle } : {}) }
}
