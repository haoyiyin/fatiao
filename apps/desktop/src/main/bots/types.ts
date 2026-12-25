// bots/types.ts — the Bot entity as a frozen contract (issue #248).
//
// `bots` is the bot registry's public vocabulary: ids, records, inputs and
// results. It imports NOTHING (no electron, no fs side effects) so the
// selfcheck and both host seats can share one definition.
//
// Backward compatibility: every install from before #248 is one bot. That bot
// is `DEFAULT_BOT_ID` — reserved for bootstrap/fresh-install seeding and legacy
// directory mapping, not permanently undeletable: once another bot exists the
// user may delete it like any other bot (see lifecycle.deleteBot).

export const DEFAULT_BOT_ID = 'default'

/** Longest accepted botId. Mirrors the session/plugin slug bound (64). */
export const BOT_ID_MAX_CHARS = 64

/** Allowed id alphabet: letters, digits, `_`, `-`. No dots ⇒ no traversal, no spaces ⇒ no jail escapes. */
const BOT_ID_PATTERN = /^[A-Za-z0-9_-]+$/

export interface BotRecord {
  id: string
  name: string
  avatar?: string
  soul?: string
  /** null = follow the host default; undefined = same thing (normalized to null on read). */
  defaultModel?: { providerId: string; modelId: string } | null
  createdAt: number
  updatedAt: number
}

export interface CreateBotInput {
  /** Optional: omitted ⇒ a fresh id is generated. Never `default`. */
  id?: string
  name: string
  avatar?: string
  soul?: string
  defaultModel?: { providerId: string; modelId: string } | null
}

export interface UpdateBotInput {
  name?: string
  avatar?: string | null
  soul?: string | null
  defaultModel?: { providerId: string; modelId: string } | null
  /** Bump even when nothing visible changed (rename idempotency / touch). */
  touch?: boolean
}

export type DeleteBotResult =
  | { ok: true; botId: string; removed: true; steps: readonly string[] }
  | { ok: false; botId?: string; error: string; fatiaoCode?: string; steps?: readonly string[] }

export const BOT_NAME_MAX_CHARS = 64
export const BOT_AVATAR_MAX_CHARS = 262_144
export const BOT_SOUL_MAX_CHARS = 32_768

/** Reserved bot ids that `createBot` refuses to create; `default` is seeded by the store/bootstrap. */
export const IMMUTABLE_BOT_IDS: readonly string[] = [DEFAULT_BOT_ID]

/**
 * Validate a botId and return it unchanged.
 * Fail-closed: anything that could become a path segment, a directory escape or
 * an oversized filename throws. Callers on the write side MUST run this before
 * joining the id into a path — see `botDir()`.
 */
export function assertSafeBotId(id: string): string {
  if (typeof id !== 'string') throw new Error('botId must be a string')
  const value = id.trim()
  if (value.length === 0) throw new Error('botId must not be empty')
  if (value !== id) throw new Error(`botId must not contain surrounding whitespace: ${JSON.stringify(id)}`)
  if (value.length > BOT_ID_MAX_CHARS) {
    throw new Error(`botId is longer than ${BOT_ID_MAX_CHARS} characters`)
  }
  if (value === '.' || value === '..' || value.includes('..')) {
    throw new Error(`botId must not contain ".." : ${JSON.stringify(id)}`)
  }
  if (/[/\\]/.test(value) || value.includes('\0')) {
    throw new Error(`botId must not contain a path separator: ${JSON.stringify(id)}`)
  }
  if (!BOT_ID_PATTERN.test(value)) {
    throw new Error(`botId must match ${BOT_ID_PATTERN.source} : ${JSON.stringify(id)}`)
  }
  return value
}
