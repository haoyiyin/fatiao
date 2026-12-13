/**
 * sessionProjection — pure fold: transcript + uiEvents → UI messages.
 * No I/O, no Date.now(), no global.
 * Contract B: projectSessionView({ transcript, uiEvents }) → { messages, diagnostics }
 */

import {
  mergeReactionPatch,
  normalizeMessageReactions,
  type MessageReaction,
  type MessageReactions,
  type MessageReactionsPatch,
} from './messageReactions'

/**
 * #183: a proactive agent run that decides the user must NOT be disturbed
 * answers with exactly this string and nothing else. Projection (reload) and
 * the live renderer drop such an assistant row, so "no opinion" leaves no
 * trace in the chat. Compared strictly after `trim()` — a normal sentence that
 * merely mentions the word is kept. The proactive pack cannot import shared
 * (its backend is plain JS over the bridge), so it hardcodes the same literal
 * and its own selfcheck asserts both sides stay equal.
 */
export const SILENT_REPLY_MARKER = 'SILENT'

/**
 * QA-1028 #4 — the ONE sentinel predicate. "This reply said nothing" is exactly
 * "empty after trim, or exactly the sentinel" — nothing else. Two callers:
 * `isDroppedRow` below (reload / projection) and `agentIpc` (live: a proactive
 * run's assistant text is held until the run ends and dropped when this returns
 * true), so live and reload can never disagree about which rows exist.
 */
export function isSilentReplyText(text: unknown): boolean {
  const t = typeof text === 'string' ? text.trim() : ''
  return t.length === 0 || t === SILENT_REPLY_MARKER
}

/**
 * QA-1028 #4 (multi-bot follow-up) — the TOLERANT sentinel predicate, used only
 * for an assistant row that follows a HIDDEN user turn (proactive / automation).
 * Model turns in that position sometimes echo a wrapper or the sibling noun
 * (`silence`, `SILENCE.`, `**SILENCE**`, `"SILENT"`) instead of the bare token.
 * Those must never leak into the chat, live or after reload.
 *
 * It is deliberately NOT the predicate for a normal user-asked turn: a real
 * answer may legitimately be the word "silent", so `isSilentReplyText` stays
 * strict and the projection only consults this one behind a hidden trigger row.
 */
export function isTolerantSilentReplyText(text: unknown): boolean {
  if (typeof text !== 'string') return true
  let t = text.trim()
  if (t.length === 0) return true
  // Peel lightweight wrappers and trailing punctuation until nothing changes.
  // The loop matters for `**SILENCE**.` (wrapper → punctuation → wrapper) and
  // for balanced nested forms such as `["SILENT"]`.
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ['`', '`'],
    ['*', '*'],
    ['_', '_'],
    ['「', '」'],
    ['[', ']'],
    ['(', ')'],
  ]
  let changed = true
  while (changed) {
    changed = false
    const before = t
    t = t.replace(/[.。!！]+$/u, '').trim()
    for (const [open, close] of PAIRS) {
      if (t.length >= open.length + close.length && t.startsWith(open) && t.endsWith(close)) {
        t = t.slice(open.length, t.length - close.length).trim()
        break
      }
    }
    if (t !== before) changed = true
  }
  const token = t.toUpperCase()
  return token === SILENT_REPLY_MARKER || token === 'SILENCE'
}

/**
 * QA-1028 #4 — "the held assistant events of a run said nothing": the LIVE
 * decision, made once at the terminal event. `agentIpc` buffers a proactive run's
 * `assistant_text` events (the sentinel is only knowable once the whole text
 * exists) and hands them here; true ⇒ none of them is emitted, exactly what the
 * projection does to the same row on reload.
 *
 * A `noticeKey` event is a user-visible SYSTEM line, never model output: its
 * presence means something must paint, so the run is not silent by definition.
 */
export function heldReplyIsSilent(events: unknown): boolean {
  if (!Array.isArray(events) || events.length === 0) return true
  let text = ''
  for (const e of events) {
    if (typeof e !== 'object' || e === null) continue
    const ev = e as { text?: unknown; noticeKey?: unknown }
    if (typeof ev.noticeKey === 'string' && ev.noticeKey !== '') return false
    if (typeof ev.text === 'string') text += ev.text
  }
  return isTolerantSilentReplyText(text)
}

/** #183: rows a trigger turn must never paint — hidden user turns (automation /
 * proactive), and assistant rows with no content or only the silent sentinel. */
function isDroppedRow(m: ProjectionMessage): boolean {
  if (m.hidden === true) return true
  if (m.role !== 'assistant') return false
  return isSilentReplyText(m.content)
}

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
  /** #183: pi's own session-entry id for this row (lane H2 stamps it on the
   * transcript). Exact join key for `__entryId` ui-event patches — no text
   * matching. Absent on rows loaded from an older main process. */
  entryId?: string
  role: ProjectionRole
  content: string
  createdAt: number
  runId?: string
  turnId?: string
  thinking?: string
  thinkingCollapsed?: boolean
  thinkingStartedAt?: number
  thinkingDurationMs?: number
  toolName?: string
  toolArgs?: unknown
  toolOk?: boolean
  toolValue?: unknown
  toolQuestion?: string
  toolRunning?: boolean
  toolCallId?: string
  toolStartedAt?: number
  toolRequestId?: string
  artifactIds?: string[]
  attachments?: ProjectionAttachment[]
  /** Bidirectional emoji reactions: at most one per actor (`user` / `agent`). */
  reactions?: MessageReactions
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

/**
 * Fold one reaction patch record onto another while folding ui-events.
 * Unlike a plain object spread, an EXPLICIT `null` actor slot is preserved: it
 * means "retract this actor", and dropping it would let an earlier reaction
 * from another source patch resurrect on reload. `null` at the top level is a
 * full clear and stays `null`.
 */
function foldReactionPatchRecord(
  prevPatch: unknown,
  incomingPatch: unknown,
): MessageReactionsPatch | undefined {
  if (incomingPatch === null) return null
  if (!isRecord(incomingPatch)) return isRecord(prevPatch) ? (prevPatch as MessageReactionsPatch) : undefined

  const out: { user?: MessageReaction | null; agent?: MessageReaction | null } = {}
  if (isRecord(prevPatch)) {
    for (const actor of ['user', 'agent'] as const) {
      if (!(actor in prevPatch)) continue
      out[actor] = isRecord(prevPatch[actor])
        ? (prevPatch[actor] as unknown as MessageReaction)
        : null
    }
  }
  for (const actor of ['user', 'agent'] as const) {
    if (!(actor in incomingPatch)) continue
    const value = incomingPatch[actor]
    if (value === null) out[actor] = null
    else if (isRecord(value)) out[actor] = value as unknown as MessageReaction
  }
  return out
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
  // #183 adds a second, exact join: `__entryId` names pi's durable entry id,
  // which the transcript row carries as `entryId` (no text prefix involved).
  const patchesById = new Map<string, Record<string, unknown>>()
  // #183: `__entryId` patches are keyed by pi's durable entry id, NOT by the
  // ui-event id — the reloaded transcript row carries `entryId` while its `id`
  // is a different synthesized id. Exact join, no prefix/startsWith guessing.
  const byEntryId = new Map<string, Record<string, unknown>>()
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
    let entryKey: string | undefined
    for (const [kk, vv] of Object.entries(ev.d)) {
      if (ENVELOPE_KEYS.has(kk)) continue
      if (kk === '__entryId') {
        // Routing key, never a message field: it must not be applied onto a row.
        if (typeof vv === 'string' && vv.length > 0) entryKey = vv
        continue
      }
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
      if (kk === 'reactions') {
        // Sequential per-actor fold: an earlier actor slot must survive a
        // later single-actor patch, and an explicit `null` retraction must
        // survive as `null` (a blind spread would drop it).
        next[kk] = foldReactionPatchRecord(prev[kk], vv)
      } else {
        next[kk] = vv
      }
    }
    patchesById.set(ev.id, next)
    if (entryKey) {
      const prevEntry = byEntryId.get(entryKey) ?? {}
      const entryNext: Record<string, unknown> = { ...prevEntry }
      for (const [kk, vv] of Object.entries(next)) {
        if (kk === 'reactions') entryNext[kk] = foldReactionPatchRecord(prevEntry[kk], vv)
        else entryNext[kk] = vv
      }
      byEntryId.set(entryKey, entryNext)
    }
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
    // #183: exact entryId join first; the legacy `__loc` locator stays as the
    // last fallback for callers that still write locators (unrelated to #183).
    const rowEntryId = typeof raw.entryId === 'string' && raw.entryId.length > 0 ? raw.entryId : undefined
    // Every applicable source patch, in precedence order (a later source wins
    // for ordinary keys): locator < __entryId < per-id.
    const applicable: Record<string, unknown>[] = []
    const locatorPatch = locatorAssignment.get(id)
    if (locatorPatch) applicable.push(locatorPatch)
    if (rowEntryId) {
      const entryPatch = byEntryId.get(rowEntryId)
      if (entryPatch) applicable.push(entryPatch)
    }
    const idPatch = patchesById.get(id)
    if (idPatch) applicable.push(idPatch)

    for (const patch of applicable) {
      for (const [kk, vv] of Object.entries(patch)) {
        // reactions are accumulated per actor below, never blindly overwritten
        if (kk === 'reactions') continue
        // undefined patch value deletes? No — treat undefined as explicit clear (set to undefined)
        // but keep key for diagnostics; assign directly
        ;(base as Record<string, unknown>)[kk] = vv
      }
    }

    // Reactions: fold every matched patch through `mergeReactionPatch` so a
    // user tapback (often joined by locator) and an agent tapback (joined by
    // entry id) coexist instead of clobbering each other.
    const hasReactionPatch = applicable.some((p) => 'reactions' in p)
    if (hasReactionPatch || 'reactions' in base) {
      let reactions = normalizeMessageReactions((base as Record<string, unknown>).reactions)
      for (const patch of applicable) {
        if (!('reactions' in patch)) continue
        reactions = mergeReactionPatch(reactions, patch.reactions)
      }
      if (reactions === undefined) delete (base as Record<string, unknown>).reactions
      else base.reactions = reactions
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
    const synthMessage = {
      ...(patch as Record<string, unknown>),
      id,
      role: role as ProjectionRole,
      content,
      createdAt: typeof patch.createdAt === 'number' ? patch.createdAt : (firstTsById.get(id) ?? 0),
    } as ProjectionMessage
    // Folded patch records may carry explicit `null` actor slots (retractions);
    // normalize them onto the synthesized row and never leak `reactions: null`.
    const synthReactions = normalizeMessageReactions((patch as Record<string, unknown>).reactions)
    if (synthReactions === undefined) delete (synthMessage as Record<string, unknown>).reactions
    else synthMessage.reactions = synthReactions
    synthesized.push(synthMessage)
  }
  if (synthesized.length) {
    synthesized.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    diagnostics.synthesized = synthesized.length
    messages.push(...synthesized)
  }

  // #183: drop hidden trigger turns and silent assistant rows LAST, so every
  // rule above (locator join, synthesis dedupe, supersede) sees the full set.
  // QA-1028 multi-bot: a tolerant sentinel (`silence`, `SILENCE.`, `**SILENT**`)
  // is dropped ONLY when the assistant row follows a hidden trigger turn. The
  // flag is read from the MERGED row (after all Pass 1 patches such as
  // `__entryId` / `__loc`), so a durable hidden patch hides its own turn's
  // sentinel after reload. A tool row inside the turn never resets the flag;
  // only a user row does.
  const rendered: ProjectionMessage[] = []
  let inHiddenUserTurn = false
  for (const m of messages) {
    if (m.role === 'user') inHiddenUserTurn = m.hidden === true
    if (m.role !== 'assistant') {
      if (isDroppedRow(m)) continue
      rendered.push(m)
      continue
    }
    if (m.hidden === true || isSilentReplyText(m.content)) continue
    if (inHiddenUserTurn && isTolerantSilentReplyText(m.content)) continue
    rendered.push(m)
  }

  return { messages: rendered, diagnostics, ...(lastTitle !== undefined ? { title: lastTitle } : {}) }
}
