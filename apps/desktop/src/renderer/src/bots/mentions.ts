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
  /** #256 — absent means `bot` (the #252 shape predates external CLI members). */
  kind?: 'user' | 'bot' | 'cli'
  driver?: CliDriverKind
}

/** The human seat in every group (#256). The host names it exactly this. */
export const LOCAL_USER_ID = 'user:local'

export function isLocalUser(participantId: string, userId = LOCAL_USER_ID): boolean {
  return participantId === userId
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
  /**
   * #256 — every participant of THIS group, in membership order (the human
   * seat, bots and external CLIs). Takes precedence over `groupMemberBotIds`
   * when present; callers that only know bot ids keep working unchanged.
   */
  groupParticipants?: readonly MentionBot[] | null
  /** The local human seat — never offered as a self-mention. */
  selfUserId?: string | null
}

export function mentionCandidates(scope: MentionScope, query = ''): MentionBot[] {
  const bots = Array.isArray(scope.bots) ? scope.bots : []
  const selfUserId = scope.selfUserId ?? LOCAL_USER_ID
  const members = scope.groupMemberBotIds
  const participants = Array.isArray(scope.groupParticipants) ? scope.groupParticipants : null
  const pool =
    participants != null
      ? // #256 group chat: bots AND CLI participants are addressable in this group.
        participants
          .filter((p) => p.kind === 'cli' || p.kind === 'bot' || p.kind === undefined)
          .map((p): MentionBot => {
            const bot = bots.find((b) => b.id === p.id)
            return bot ? { ...bot, ...p } : p
          })
      : members != null
        ? // Group chat: membership is the boundary, order comes from the group.
          members
            .map((id) => bots.find((b) => b.id === id))
            .filter((b): b is MentionBot => b !== undefined)
        : bots.filter((b) => b.id !== (scope.activeBotId ?? '') && !isLocalUser(b.id, selfUserId))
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

/** The pure half of the `@` toolbar trigger: open the popover with an empty query. */
export function triggerMention(text: string): string {
  const base = typeof text === 'string' ? text : ''
  if (base.length === 0) return '@'
  return /\s$/.test(base) ? `${base}@` : `${base} @`
}

/**
 * #256 — does this message @-mention the local human? The host records mentions as
 * a structured list (`GroupMessage.mentions`), so this NEVER re-parses text: an
 * `@You` inside a code block is not a mention, and a display-name change cannot
 * strand an old row.
 */
export function hasUserMention(
  message: Pick<GroupMessage, 'mentions'> | null | undefined,
  userId = LOCAL_USER_ID,
): boolean {
  const mentions = message?.mentions
  if (!Array.isArray(mentions)) return false
  return mentions.some((m) => m !== null && typeof m === 'object' && m.id === userId)
}

/**
 * Split message text into plain runs and `@participant` runs so the renderer can
 * draw a pill around a mention WITHOUT building HTML. Text never leaves this
 * function as markup: the caller renders `{seg.text}` per segment, which is what
 * makes a hostile display name (`<img onerror=…>`) inert.
 *
 * Keys come from the mention list (display name), plus the id form `@cli:x:ab12`
 * and `@user` — longest key first, so `@Alpha BotIV` never degrades into
 * `@Alpha Bot` + `IV`. A segment whose key is not in the list stays plain text.
 */
export function splitMentionSegments(
  text: string,
  mentions?: readonly GroupMention[],
): Array<{ text: string; mention?: GroupMention }> {
  const source = typeof text === 'string' ? text : ''
  if (source === '') return []
  const list = Array.isArray(mentions) ? mentions : []
  if (list.length === 0) return [{ text: source }]

  const byKey = new Map<string, GroupMention>()
  for (const mention of list) {
    const name = typeof mention?.displayName === 'string' ? mention.displayName.trim() : ''
    if (name && !byKey.has(name)) byKey.set(name, mention)
    if (mention?.id && !byKey.has(mention.id)) byKey.set(mention.id, mention)
  }
  if (byKey.size === 0) return [{ text: source }]
  const keys = [...byKey.keys()].sort((a, b) => b.length - a.length)
  const escaped = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))

  const out: Array<{ text: string; mention?: GroupMention }> = []
  // `(?![\p{L}\p{N}_-])` mirrors the host resolver: `@bo` inside `@body` is not a match.
  const re = new RegExp(`@(${escaped.join('|')})(?![\\p{L}\\p{N}_-])`, 'giu')
  let last = 0
  for (const match of source.matchAll(re)) {
    const index = match.index ?? 0
    if (index > last) out.push({ text: source.slice(last, index) })
    out.push({ text: match[0], mention: byKey.get(String(match[1])) ?? list[0] })
    last = index + match[0].length
  }
  if (last < source.length) out.push({ text: source.slice(last) })
  return out
}

/** Which row a key moves the popover cursor to (wrap-around, `-1` = keep). */
export function mentionMove(index: number, delta: -1 | 1, length: number): number {
  if (length <= 0) return -1
  return (index + delta + length) % length
}
