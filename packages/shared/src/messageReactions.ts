/**
 * messageReactions — the bidirectional, iMessage/Tapback-style emoji reaction
 * channel between the user and the agent.
 *
 * A message carries at most ONE reaction per actor (`user` / `agent`), each a
 * single emoji plus the timestamp it was applied. The renderer writes a
 * per-actor patch (`buildReactionUiPatch`) so persisting one actor's tapback —
 * including a retraction — never overwrites the other actor's slot in
 * `ui-events.jsonl`. Projection folds those patches back onto the transcript
 * (`sessionProjection`), and the agent-facing prompt is built from
 * `formatUserReactionPrompt`.
 *
 * Pure + dependency-free: shared by main (validation), the renderer (merge,
 * target picking, prompt) and their selfchecks.
 */

export type ReactionActor = 'user' | 'agent'

export interface MessageReaction {
  /** Which side of the conversation applied the reaction. */
  actor: ReactionActor
  /** A single emoji (validated, trimmed). */
  emoji: string
  /** Wall-clock stamp when the reaction was set (0 when unknown). */
  ts: number
}

export interface MessageReactions {
  user?: MessageReaction
  agent?: MessageReaction
}

/**
 * A per-actor patch. `null` at the top level means "clear every reaction";
 * `null` on an actor slot means "retract that actor's reaction" while leaving
 * the sibling actor untouched.
 */
export type MessageReactionsPatch =
  | { user?: MessageReaction | null; agent?: MessageReaction | null }
  | null

export interface ReactionTargetMessage {
  id: string
  entryId?: string
  role: string
  hidden?: boolean
  content?: string
  createdAt?: number
}

/** The tapback palette offered by the UI (order = display order). */
export const TAPBACK_EMOJIS = ['👍', '❤️', '😂', '🎉', '🤔', '👀', '🔥', '👏'] as const

/** Max Unicode code points accepted for a reaction emoji. */
export const REACTION_MAX_EMOJI_LEN = 16

/** Max characters of the target message quoted in the agent prompt. */
export const REACTION_PREVIEW_MAX_CHARS = 240

/** ASCII control characters are never valid in an emoji payload. */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/

const REACTION_ACTORS = ['user', 'agent'] as const

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function normalizeTs(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : 0
}

/**
 * Validate a raw emoji. Returns the trimmed string, `''` to signal an explicit
 * retraction, or `null` when the input is not a usable emoji at all. Control
 * characters and over-long payloads are rejected outright so a hostile patch
 * cannot paint arbitrary text (or a bidi/RTL override) as a tapback.
 */
export function normalizeReactionEmoji(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (CONTROL_CHARS_RE.test(trimmed)) return null
  if ([...trimmed].length > REACTION_MAX_EMOJI_LEN) return null
  if (trimmed.length > 32) return null
  return trimmed
}

/**
 * Tolerant read of persisted reactions. Each present actor slot must be a plain
 * object with a non-empty valid emoji; `ts` falls back to 0. Returns
 * `undefined` when no slot survives (so callers can drop the key entirely).
 */
export function normalizeMessageReactions(raw: unknown): MessageReactions | undefined {
  if (!isRecord(raw)) return undefined
  const out: MessageReactions = {}
  for (const actor of REACTION_ACTORS) {
    const entry = raw[actor]
    if (!isRecord(entry)) continue
    const emoji = normalizeReactionEmoji(entry.emoji)
    if (typeof emoji !== 'string' || emoji === '') continue
    out[actor] = { actor, emoji, ts: normalizeTs(entry.ts) }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Set / replace / retract one actor's reaction on top of an existing record.
 * The sibling actor is preserved verbatim. `toggle: true` makes the same emoji
 * a second time retract it (tapback toggle). An invalid emoji leaves the input
 * untouched (never a silent partial write).
 */
export function applyReactionChange(
  existing: unknown,
  actor: ReactionActor,
  emoji: string,
  ts: number,
  opts?: { toggle?: boolean },
): MessageReactions | undefined {
  const base = normalizeMessageReactions(existing) ?? {}
  const normalized = normalizeReactionEmoji(emoji)
  if (normalized === null) return Object.keys(base).length > 0 ? base : undefined

  const out: MessageReactions = { ...base }
  if (normalized === '' || (opts?.toggle === true && out[actor]?.emoji === normalized)) {
    delete out[actor]
  } else {
    out[actor] = { actor, emoji: normalized, ts: normalizeTs(ts) }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Apply a per-actor patch. A top-level `null` clears everything; an actor
 * `null` retracts only that actor; a valid emoji replaces it. Actors absent
 * from the patch are left alone.
 */
export function mergeReactionPatch(existing: unknown, patch: unknown): MessageReactions | undefined {
  if (patch === null) return undefined
  const out: MessageReactions = { ...(normalizeMessageReactions(existing) ?? {}) }
  if (!isRecord(patch)) return Object.keys(out).length > 0 ? out : undefined

  for (const actor of REACTION_ACTORS) {
    if (!(actor in patch)) continue
    const value = patch[actor]
    if (value === null) {
      delete out[actor]
      continue
    }
    if (!isRecord(value)) continue
    const emoji = normalizeReactionEmoji(value.emoji)
    if (emoji === '') {
      delete out[actor]
      continue
    }
    if (typeof emoji === 'string') {
      out[actor] = { actor, emoji, ts: normalizeTs(value.ts) }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Build the ui-event patch for a single actor. Using this helper (instead of
 * persisting the whole record) guarantees one actor's update/retraction can
 * never clobber the other actor's slot on reload.
 */
export function buildReactionUiPatch(
  next: MessageReactions | undefined,
  actor: ReactionActor,
): MessageReactionsPatch {
  return { [actor]: next?.[actor] ?? null }
}

/**
 * Pick the message a reaction targets.
 * - explicit `entryId` / `messageId` are exact joins: a miss returns null and
 *   NEVER retargets (a tapback must not land on the wrong turn);
 * - otherwise the latest visible row of `role` (default `user`), counting
 *   `messagesBack` turns backwards from the end.
 * Hidden rows (automation / proactive trigger turns) are never targets.
 */
export function pickReactionTarget(
  messages: readonly ReactionTargetMessage[] | null | undefined,
  opts?: { messageId?: string; entryId?: string; messagesBack?: number; role?: 'user' | 'assistant' },
): ReactionTargetMessage | null {
  if (!Array.isArray(messages) || messages.length === 0) return null

  const visible: ReactionTargetMessage[] = []
  for (const m of messages) {
    if (!isRecord(m)) continue
    if (typeof m.id !== 'string' || m.id.length === 0) continue
    if (m.hidden === true) continue
    visible.push(m as unknown as ReactionTargetMessage)
  }
  if (visible.length === 0) return null

  const entryId = typeof opts?.entryId === 'string' && opts.entryId ? opts.entryId : undefined
  if (entryId !== undefined) {
    return visible.find((m) => m.entryId === entryId) ?? null
  }

  const messageId = typeof opts?.messageId === 'string' && opts.messageId ? opts.messageId : undefined
  if (messageId !== undefined) {
    return visible.find((m) => m.id === messageId || m.entryId === messageId) ?? null
  }

  const role = opts?.role ?? 'user'
  const roleRows = visible.filter((m) => m.role === role)
  const back = Math.max(0, Math.floor(opts?.messagesBack ?? 0))
  return roleRows[roleRows.length - 1 - back] ?? null
}

/** Collapse internal whitespace (newlines → single spaces) and trim. */
function collapseWhitespace(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/**
 * Build the user-turn prompt the agent receives when the user reacts to one of
 * its messages. The quoted preview is collapsed to one line and capped, so a
 * huge document reply cannot blow up the prompt.
 */
export function formatUserReactionPrompt(input: {
  emoji: string
  messagePreview?: string
  messageId?: string
}): string {
  const normalized = normalizeReactionEmoji(input.emoji)
  const emoji = normalized === null ? String(input.emoji ?? '').trim() : normalized
  const collapsed = collapseWhitespace(typeof input.messagePreview === 'string' ? input.messagePreview : '')
  const preview =
    collapsed.length > REACTION_PREVIEW_MAX_CHARS
      ? `${collapsed.slice(0, REACTION_PREVIEW_MAX_CHARS)}…`
      : collapsed

  const suffix =
    'If this reaction is simply a light acknowledgement or conversation-closing gesture (such as 👍, 👌, 👏, ✅, or ❤️ when nothing further is needed), reply with exact text "SILENT" and nothing else so no unnecessary follow-up message is sent. Otherwise, respond naturally and concisely in the conversation\'s language.'
  if (preview) {
    return `[User reacted with ${emoji} to your message: "${preview}"]\n${suffix}`
  }
  return `[User reacted with ${emoji} to your previous message]\n${suffix}`
}
