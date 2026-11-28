/**
 * #252 / #253 — `@bot` mention model + group-creation guard. Pure on purpose:
 * both rules are easy to get subtly wrong (who may be mentioned where, and how
 * few members still make a group), and both are driven directly by
 * `layout/multiBotUi.selfcheck.mjs`.
 *
 *   · single-bot chat  → candidates are the PEER bots (the active bot is
 *     excluded: mentioning yourself is an A2A cycle, `E_A2A_CYCLE`);
 *   · group chat       → candidates are THAT group's members only — a bot the
 *     group does not contain cannot be addressed in it.
 */

export interface MentionBot {
  id: string
  name: string
}

/** A group with one member is just a chat; `groups:create` enforces the same floor. */
export const MIN_GROUP_MEMBERS = 2

export function canCreateGroup(memberCount: number): boolean {
  return Number.isFinite(memberCount) && memberCount >= MIN_GROUP_MEMBERS
}

export interface MentionScope {
  bots: readonly MentionBot[]
  /** The bot the caller is already talking to. Excluded in single-bot chat. */
  activeBotId?: string | null
  /** Group members. `null`/absent = single-bot chat (peers instead). */
  groupMemberBotIds?: readonly string[] | null
}

export function mentionCandidates(scope: MentionScope, query = ''): MentionBot[] {
  const bots = Array.isArray(scope.bots) ? scope.bots : []
  const members = scope.groupMemberBotIds
  const pool = members != null
    ? // Group chat: membership is the boundary, order comes from the group.
      members
        .map((id) => bots.find((b) => b.id === id))
        .filter((b): b is MentionBot => b !== undefined)
    : bots.filter((b) => b.id !== (scope.activeBotId ?? ''))
  const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
  const matched = q ? pool.filter((b) => b.name.toLowerCase().includes(q)) : pool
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

/** The pure half of the `@` toolbar trigger: open the popover with an empty query. */
export function triggerMention(text: string): string {
  const base = typeof text === 'string' ? text : ''
  if (base.length === 0) return '@'
  return /\s$/.test(base) ? `${base}@` : `${base} @`
}

/** Which row a key moves the popover cursor to (wrap-around, `-1` = keep). */
export function mentionMove(index: number, delta: -1 | 1, length: number): number {
  if (length <= 0) return -1
  return (index + delta + length) % length
}
