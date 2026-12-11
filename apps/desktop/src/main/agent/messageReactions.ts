/**
 * messageReactions — Agent → User reaction delivery.
 *
 * The agent's `chat.react` tool calls {@link applyAgentReaction}. The host:
 *   1. validates the request (session id, emoji, optional offset);
 *   2. persists the reaction as a per-actor ui-event on the target user turn
 *      (`ui-events.jsonl`, keyed by the pi session entry id) so it survives a
 *      reload even when the renderer window is closed;
 *   3. broadcasts `message:reaction` to every live renderer window and waits for
 *      an ack, so the tool can report "applied" vs "no-window" honestly.
 *
 * The transcript lookup and the delivery are injectable so the plain-node
 * selfcheck can drive every branch without Electron. Electron is required
 * lazily, exactly like `messageAnnotations.ts`.
 */
import { createRequire } from 'node:module'
import {
  buildReactionUiPatch,
  normalizeReactionEmoji,
  pickReactionTarget,
  type MessageReaction,
} from '@fatiao/shared'
import { resolveSessionAbsolutePath } from '../session/store'
import { resolveTranscriptDir } from '../session/sessionLayout'
import { appendUiEvent, readUiEvents } from '../session/uiEvents'
import { loadPiSessionManager } from './piSessionLoader'

const _require = createRequire(import.meta.url)

export const MESSAGE_REACTION_CHANNEL = 'message:reaction'

export interface MessageReactionBroadcastPayload {
  sessionId: string
  actor: 'agent'
  emoji: string
  ts: number
  messageId?: string
  entryId?: string
  messagesBack?: number
  persisted?: boolean
  ackId?: string
}

export type AgentReactionResult =
  | {
      ok: true
      reacted: boolean
      retracted: boolean
      emoji: string
      persisted: boolean
      applied: boolean
      targetMessageId?: string
      reason?: string
    }
  | { ok: false; message: string }

export interface TranscriptUserEntry {
  id: string
  entryId: string
  role: string
  hidden?: boolean
  content?: string
}

type TranscriptUserEntriesResolver = (
  sessionId: string,
) => Promise<TranscriptUserEntry[]> | TranscriptUserEntry[]

/** How long the host waits for the renderer's applied/dropped ack. */
let ackTimeoutMs = 3000
/** Selfcheck knob: shorten the ack wait (production never calls this). */
export function setMessageReactionAckTimeout(ms: number): void {
  ackTimeoutMs = Math.max(1, ms | 0)
}

interface PendingAck {
  resolve: (v: { applied: boolean; messageId?: string; reason?: string }) => void
  timer: NodeJS.Timeout
}
const pendingAcks = new Map<string, PendingAck>()
let ackSeq = 0

/**
 * Renderer ack (`message:reaction:ack`) → resolve the waiting host call.
 * Unknown/duplicate ids are ignored (idempotent); returns whether one matched.
 */
export function resolveMessageReactionAck(id: unknown, result: unknown): boolean {
  if (typeof id !== 'string' || !id) return false
  const entry = pendingAcks.get(id)
  if (!entry) return false
  clearTimeout(entry.timer)
  pendingAcks.delete(id)
  const r = (result && typeof result === 'object' ? result : {}) as {
    applied?: unknown
    messageId?: unknown
    reason?: unknown
  }
  entry.resolve({
    applied: r.applied === true,
    ...(typeof r.messageId === 'string' && r.messageId ? { messageId: r.messageId } : {}),
    ...(typeof r.reason === 'string' && r.reason ? { reason: r.reason } : {}),
  })
  return true
}

/** Injected delivery (selfcheck / non-Electron contexts). Returns windows hit. */
type Delivery = (payload: MessageReactionBroadcastPayload) => number
let delivery: Delivery | null = null

export function setMessageReactionDelivery(fn: Delivery | null): void {
  delivery = fn
}

/** Renderer URLs that belong to THIS app (never an external browser probe). */
const APP_WINDOW_URL_SCHEMES = ['file:', 'app:']
const APP_WINDOW_URL_HTTP_PREFIXES = ['http://localhost', 'http://127.0.0.1']

/**
 * Whether a window URL is one of our own renderers.
 *
 * An external DesktopView browser probe window (`https://…`) must not receive a
 * reaction broadcast: it never acks, so it would inflate `delivered` and stall
 * `pendingAcks` for the full ack timeout.
 */
export function isAppWindowUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw === '') return false
  if (APP_WINDOW_URL_SCHEMES.some((scheme) => raw.startsWith(scheme))) return true
  if (!APP_WINDOW_URL_HTTP_PREFIXES.some((prefix) => raw.startsWith(prefix))) return false
  try {
    const { hostname } = new URL(raw)
    return hostname === 'localhost' || hostname === '127.0.0.1'
  } catch {
    return false
  }
}

function defaultDelivery(payload: MessageReactionBroadcastPayload): number {
  try {
    const { BrowserWindow } = _require('electron') as typeof import('electron')
    let n = 0
    for (const w of BrowserWindow.getAllWindows()) {
      try {
        if (w.isDestroyed()) continue
        // Only our own renderers can ack; skip off-screen probe windows.
        if (!isAppWindowUrl(w.webContents.getURL())) continue
        w.webContents.send(MESSAGE_REACTION_CHANNEL, payload)
        n++
      } catch {
        /* destroyed mid-flight */
      }
    }
    return n
  } catch {
    return 0
  }
}

let transcriptUserEntriesResolver: TranscriptUserEntriesResolver | null = null

/**
 * Replace the default transcript lookup. Production never calls this with
 * `null`; the selfcheck injects a deterministic resolver so persistence can be
 * driven without creating a real pi session.
 */
export function setTranscriptUserEntriesResolver(
  fn: TranscriptUserEntriesResolver | null,
): void {
  transcriptUserEntriesResolver = fn
}

function textOfContent(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const text = (part as { text?: unknown }).text
    if (typeof text === 'string') parts.push(text)
  }
  return parts.join('')
}

/** Entry ids hidden by a durable `hidden: true` ui-event (automation triggers). */
function hiddenEntryIds(sessionId: string): Set<string> {
  const hidden = new Set<string>()
  try {
    const { events } = readUiEvents(sessionId)
    for (const event of events) {
      if (event.k !== 'msg') continue
      const value = event.d.hidden
      if (value !== true && value !== false) continue
      const entryId =
        typeof event.d.__entryId === 'string' && event.d.__entryId
          ? event.d.__entryId
          : event.id
      if (value === true) hidden.add(entryId)
      else hidden.delete(entryId)
    }
  } catch {
    /* no durable state yet — nothing is hidden */
  }
  return hidden
}

/**
 * Default resolver: the visible user turns on the session's CURRENT leaf
 * branch, in transcript order. Hidden trigger turns (automation / proactive)
 * are filtered out so a tapback never lands on a turn the user cannot see.
 */
async function defaultTranscriptUserEntries(sessionId: string): Promise<TranscriptUserEntry[]> {
  const abs = resolveSessionAbsolutePath(sessionId)
  if (!abs) return []
  const transcriptDir = resolveTranscriptDir(abs)
  const { SessionManager, buildContextEntries, sessionEntryToContextMessages } =
    await loadPiSessionManager()
  let infos = await SessionManager.list(abs, transcriptDir)
  // Moved/copied data roots (or macOS /tmp vs /private/tmp) keep the ORIGINAL
  // cwd in the transcript header, so `list` can return nothing; the transcript
  // dir belongs to exactly one session, so its contents are ours regardless.
  if (infos.length === 0 && typeof SessionManager.listAll === 'function') {
    infos = await SessionManager.listAll(transcriptDir)
  }
  if (!infos.length) return []
  infos.sort((a, b) => b.modified.getTime() - a.modified.getTime())
  const sm = SessionManager.open(infos[0].path, transcriptDir, abs)
  const entries = sm.getEntries()
  const byId = new Map(entries.map((e) => [e.id, e]))
  const hidden = hiddenEntryIds(sessionId)
  const out: TranscriptUserEntry[] = []
  for (const entry of buildContextEntries(entries, sm.getLeafId(), byId)) {
    for (const message of sessionEntryToContextMessages(entry)) {
      const role = typeof (message as { role?: unknown }).role === 'string'
        ? (message as { role: string }).role
        : ''
      if (role !== 'user') continue
      const content = textOfContent((message as { content?: unknown }).content)
      out.push({
        id: entry.id,
        entryId: entry.id,
        role,
        ...(hidden.has(entry.id) ? { hidden: true } : {}),
        ...(content !== undefined ? { content } : {}),
      })
    }
  }
  return out
}

const SESSION_ID_MAX = 128
const MESSAGE_ID_MAX = 256

function isSafeSessionId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= SESSION_ID_MAX &&
    !id.includes('..') &&
    !/[/\\]/.test(id)
  )
}

function optionalMessageId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MESSAGE_ID_MAX) return undefined
  return raw
}

function optionalMessagesBack(raw: unknown): number | undefined | null {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 20) return null
  return raw
}

/**
 * Agent → user reaction entry point. Never throws: a missing transcript, an
 * unreachable renderer or a rejected append all degrade to an honest result.
 */
export async function applyAgentReaction(raw: {
  sessionId: unknown
  emoji: unknown
  messageId?: unknown
  messagesBack?: unknown
}): Promise<AgentReactionResult> {
  if (!isSafeSessionId(raw.sessionId)) {
    return { ok: false, message: 'Invalid session id' }
  }
  const sessionId = raw.sessionId
  const emoji = normalizeReactionEmoji(raw.emoji)
  if (emoji === null) {
    return { ok: false, message: 'Invalid reaction emoji' }
  }
  const messagesBack = optionalMessagesBack(raw.messagesBack)
  if (messagesBack === null) {
    return { ok: false, message: 'Invalid messagesBack offset' }
  }
  if (raw.messageId !== undefined && optionalMessageId(raw.messageId) === undefined) {
    return { ok: false, message: 'Invalid message id' }
  }
  const messageId = optionalMessageId(raw.messageId)

  const ts = Date.now()
  const retracted = emoji === ''

  let persisted = false
  let resolvedEntryId: string | undefined
  let target: ReturnType<typeof pickReactionTarget> = null
  try {
    const entries = await (transcriptUserEntriesResolver ?? defaultTranscriptUserEntries)(sessionId)
    target = pickReactionTarget(entries, {
      ...(messageId !== undefined ? { messageId } : {}),
      ...(messagesBack !== undefined ? { messagesBack } : {}),
      role: 'user',
    })
    if (target && typeof target.entryId === 'string' && target.entryId.length > 0) {
      resolvedEntryId = target.entryId
      const reaction: { agent: MessageReaction } | undefined = retracted
        ? undefined
        : { agent: { actor: 'agent', emoji, ts } }
      const res = appendUiEvent(sessionId, 'msg', target.entryId, {
        __entryId: target.entryId,
        reactions: buildReactionUiPatch(reaction, 'agent'),
      })
      persisted = res.ok === true
    }
  } catch {
    // A brand-new turn may not be flushed to the transcript yet. Delivery is
    // still useful (the renderer can join the message), so this is non-fatal.
  }

  const ackId = `rxn_${Date.now().toString(36)}_${++ackSeq}`
  const payload: MessageReactionBroadcastPayload = {
    sessionId,
    actor: 'agent',
    emoji,
    ts,
    ...(messageId !== undefined ? { messageId } : {}),
    ...(resolvedEntryId ? { entryId: resolvedEntryId } : {}),
    ...(messageId === undefined ? { messagesBack: messagesBack ?? 0 } : {}),
    persisted,
    ackId,
  }

  const waiter = new Promise<{ applied: boolean; messageId?: string; reason?: string }>((resolve) => {
    const timer = setTimeout(() => {
      pendingAcks.delete(ackId)
      resolve({ applied: false, reason: 'timeout' })
    }, ackTimeoutMs)
    // Deliberately not unref'ed: a bare selfcheck would otherwise exit with an
    // unsettled await when this timer is the only pending work.
    pendingAcks.set(ackId, { resolve, timer })
  })

  let delivered = 0
  try {
    delivered = (delivery ?? defaultDelivery)(payload)
  } catch {
    delivered = 0
  }
  if (delivered === 0) {
    const entry = pendingAcks.get(ackId)
    if (entry) {
      clearTimeout(entry.timer)
      pendingAcks.delete(ackId)
    }
    return {
      ok: true,
      reacted: !retracted,
      retracted,
      emoji,
      persisted,
      applied: false,
      ...(resolvedEntryId ? { targetMessageId: resolvedEntryId } : {}),
      reason: 'no-window',
    }
  }

  const acked = await waiter
  const targetMessageId = acked.messageId ?? resolvedEntryId
  return {
    ok: true,
    reacted: !retracted,
    retracted,
    emoji,
    persisted,
    applied: acked.applied,
    ...(targetMessageId ? { targetMessageId } : {}),
    ...(acked.reason ? { reason: acked.reason } : {}),
  }
}
