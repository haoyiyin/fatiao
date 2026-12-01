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
export function mentionToken(text: string): MentionToken | null {
  if (typeof text !== 'string') return null
  const m = /(?:^|\s)@([^\s@]*)$/.exec(text)
  if (!m) return null
  return { query: m[1], start: text.length - m[1].length - 1 }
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
