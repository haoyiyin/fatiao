/**
 * #252 / #253 — the `@bot` mention model. Pure on purpose: the rule is easy to
 * get subtly wrong (a single chat may address the PEER bots and never the bot
 * you are already talking to — mentioning yourself is an A2A cycle,
 * `E_A2A_CYCLE`), and `layout/multiBotUi.selfcheck.mjs` drives it directly.
 *
 * #276 — the group scope (`groupMemberBotIds` / `groupParticipants`) is gone with
 * group chat; a chat is one bot plus its peers.
 */

export interface MentionBot {
  id: string
  name: string
}

export interface MentionScope {
  bots: readonly MentionBot[]
  /** The bot the caller is already talking to. Excluded: that would be a self-mention. */
  activeBotId?: string | null
}

export function mentionCandidates(scope: MentionScope, query = ''): MentionBot[] {
  const bots = Array.isArray(scope.bots) ? scope.bots : []
  const pool = bots.filter((b) => b.id !== (scope.activeBotId ?? ''))
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const matched = q ? pool.filter((b) => (b.name ?? '').toLowerCase().includes(q)) : pool
  // Stable, locale-free order: the row order is a list, not a preference.
  return [...matched].sort((a, b) => (a.name === b.name ? a.id.localeCompare(b.id) : a.name.localeCompare(b.name)))
}

export interface MentionToken {
  /** Text typed after the `@` (may be empty). */
  query: string
  /** Index of the `@` in the source text. */
  start: number
}

/**
 * The mention being typed at the end of the draft, or null.
 *
 * `@` must start the draft or follow whitespace — `mail@host` is not a mention.
 * The token stops at whitespace and at a second `@`.
 */
export function mentionToken(text: string, cursorOffset?: number): MentionToken | null {
  if (typeof text !== 'string') return null
  const pos = typeof cursorOffset === 'number' ? cursorOffset : text.length
  const prefix = text.slice(0, pos)
  const m = /(?:^|\s)@([^\s@]*)$/.exec(prefix)
  if (!m) return null
  return { query: m[1], start: pos - m[1].length - 1 }
}

/** Replace the in-progress token with `@Name ` — or append one when none is open. */
export function withMention(text: string, name: string): string {
  const safeName = typeof name === 'string' ? name.trim() : ''
  if (!safeName) return text
  const base = typeof text === 'string' ? text : ''
  const token = mentionToken(base)
  const head = token ? base.slice(0, token.start) : base
  const separator = head.length === 0 || /\s$/.test(head) ? '' : ' '
  return `${head}${separator}@${safeName} `
}

/** Which row a key moves the popover cursor to (wrap-around, `-1` = keep). */
export function mentionMove(index: number, delta: -1 | 1, length: number): number {
  if (length <= 0) return -1
  return (index + delta + length) % length
}

// ── Structured mention types & helpers (issue #284 Lane A) ───────────────────

/** Canonical structured mention token for A2A routing. */
export interface BotMentionToken {
  botId: string
  name: string
}

/** Validation codes for mention targets. */
export type MentionValidationCode = 'self' | 'unknown' | 'duplicate' | 'malformed'

/** Warning emitted when a mention fails validation. */
export interface MentionValidationWarning {
  code: MentionValidationCode
  botId?: string
  name?: string
}

/**
 * Strip half-typed trailing `@query` from text.
 *
 * If `mentionToken(text)` is non-null, returns `text.slice(0, tok.start)`
 * (strips only the in-progress `@query` token); otherwise returns `text` unchanged.
 */
export function stripMentionTrigger(text: string): string {
  const tok = mentionToken(text)
  if (!tok) return text
  return text.slice(0, tok.start)
}

/**
 * Deduplicate mentions by `botId`, keeping first occurrence.
 *
 * Only valid `{ botId, name }` entries with trimmed non-empty strings are kept.
 */
export function dedupeMentions(mentions: readonly unknown[]): BotMentionToken[] {
  const out: BotMentionToken[] = []
  const seen = new Set<string>()
  for (const m of mentions) {
    if (!m || typeof m !== 'object') continue
    const botId = (m as { botId?: unknown }).botId
    const name = (m as { name?: unknown }).name
    if (typeof botId !== 'string' || typeof name !== 'string') continue
    const bid = botId.trim()
    const n = name.trim()
    if (bid.length === 0 || n.length === 0) continue
    if (seen.has(bid)) continue
    seen.add(bid)
    out.push({ botId: bid, name: n })
  }
  return out
}

/**
 * Validate mention targets against available bots and active bot.
 *
 * Fail-closed validation:
 *   · malformed (`!botId` or `!name` or non-object) -> warning `code: 'malformed'`
 *   · self (`activeBotId && botId === activeBotId`) -> warning `code: 'self'`
 *   · unknown (not in `bots` by `id`) -> warning `code: 'unknown'`
 *   · duplicate (`seen.has(botId)`) -> warning `code: 'duplicate'`
 *   · otherwise add canonical `{ botId: found.id, name: found.name }` to `valid`.
 */
export function validateMentionTargets(
  mentions: readonly unknown[],
  bots: readonly MentionBot[],
  activeBotId: string | null | undefined,
): { valid: BotMentionToken[]; warnings: MentionValidationWarning[] } {
  const valid: BotMentionToken[] = []
  const warnings: MentionValidationWarning[] = []
  const seen = new Set<string>()
  const botMap = new Map<string, MentionBot>()
  for (const b of bots) {
    if (b && typeof b === 'object' && typeof b.id === 'string' && b.id.length > 0) {
      botMap.set(b.id, b)
    }
  }
  for (const m of mentions) {
    if (!m || typeof m !== 'object') {
      warnings.push({ code: 'malformed' })
      continue
    }
    const botId = (m as { botId?: unknown }).botId
    const name = (m as { name?: unknown }).name
    if (typeof botId !== 'string' || typeof name !== 'string') {
      warnings.push({ code: 'malformed' })
      continue
    }
    const bid = botId.trim()
    const n = name.trim()
    if (bid.length === 0 || n.length === 0) {
      warnings.push({ code: 'malformed' })
      continue
    }
    if (activeBotId && bid === activeBotId) {
      warnings.push({ code: 'self', botId: bid, name: n })
      continue
    }
    if (!botMap.has(bid)) {
      warnings.push({ code: 'unknown', botId: bid, name: n })
      continue
    }
    if (seen.has(bid)) {
      warnings.push({ code: 'duplicate', botId: bid, name: n })
      continue
    }
    seen.add(bid)
    const found = botMap.get(bid)!
    valid.push({ botId: found.id, name: found.name })
  }
  return { valid, warnings }
}

/**
 * Format mention goal with visible `@Name` tags.
 *
 * Returns `text` unchanged when `mentions.length === 0`.
 * Otherwise prefixes visible `@${m.name}` tags (only for mentions whose
 * `@${m.name}` isn't already at the start) cleanly separated by spaces before
 * `text` (or just the `@Name` tags joined by space if `text.trim() === ''`).
 * Never alters ordinary email-like `@` text.
 */
export function formatMentionGoal(text: string, mentions: readonly BotMentionToken[]): string {
  if (mentions.length === 0) return text
  const tags = mentions.map((m) => `@${m.name}`)
  const trimmed = text.trim()
  if (trimmed.length === 0) return tags.join(' ')
  const missingTags = tags.filter((tag) => !trimmed.startsWith(tag) && !trimmed.includes(`${tag} `) && trimmed !== tag)
  if (missingTags.length === 0) return text
  return `${missingTags.join(' ')} ${trimmed}`
}
