import { existsSync } from 'fs'
import { join } from 'path'
import { DEFAULT_BOT_ID, assertSafeBotId } from '../bots/types'

// ── Per-bot main chat ids (#249) ─────────────────────────────────────────────
//
// Every bot owns ONE persistent, non-deletable main session. `default` keeps the
// historical id `main` (so `<dataRoot>/sessions/main` does not move and every
// pre-#249 install is byte-identical); a custom bot gets `main_<botId>`.
//
// These three helpers are the ONLY definition; the renderer keeps a mirror in
// `src/renderer/src/state/mainChat.ts` (it cannot import main) and
// `session/multiBotSession.selfcheck.mjs` pins that the two agree.

export const MAIN_CHAT_ID = 'main'

const MAIN_CHAT_SUFFIX = /^main_([A-Za-z0-9_-]+)$/

/** `<botId>` → its main chat session id. Round-trips through `botIdFromMainChatId`. */
export function mainChatId(botId: string = DEFAULT_BOT_ID): string {
  const safe = assertSafeBotId(botId)
  if (safe === DEFAULT_BOT_ID) return MAIN_CHAT_ID
  // assertSafeBotId already rejects `/`, `\`, `..` and >64 chars; the session
  // guard is the second lock (a future narrowing of the bot pattern must not
  // silently make a folder-traversing session id possible).
  return assertSafeSessionId(`main_${safe}`)
}

/** True for `main` and any `main_<safeBotId>`. Never true for an ordinary id. */
export function isMainChatId(id: string | null | undefined): boolean {
  if (typeof id !== 'string') return false
  return id === MAIN_CHAT_ID || MAIN_CHAT_SUFFIX.test(id)
}

/** `main` → `default`, `main_<botId>` → `<botId>`, anything else → null. */
export function botIdFromMainChatId(id: string | null | undefined): string | null {
  if (typeof id !== 'string') return null
  if (id === MAIN_CHAT_ID) return DEFAULT_BOT_ID
  return MAIN_CHAT_SUFFIX.exec(id)?.[1] ?? null
}

/**
 * Which bot a run/session belongs to. Precedence is the spec's, in one place:
 * explicit param → session metadata (`SessionIndexEntry.botId`) → the id shape
 * (`main_<botId>`) → `default`.
 */
export function resolveBotId(
  explicit: string | null | undefined,
  sessionMetaBotId?: string | null,
  sessionId?: string | null,
): string {
  if (typeof explicit === 'string' && explicit) return assertSafeBotId(explicit)
  if (typeof sessionMetaBotId === 'string' && sessionMetaBotId) return assertSafeBotId(sessionMetaBotId)
  return botIdFromMainChatId(sessionId) ?? DEFAULT_BOT_ID
}

/**
 * Local 时分秒 folder name HHmmss (24h, zero-padded).
 * Pure digits — never a Windows reserved device name.
 */
export function folderNameFromTime(now: Date = new Date()): string {
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  return `${hh}${mm}${ss}`
}

/** 14-digit session folder name YYYYMMDDHHmmss (local time). */
export function sessionFolderName(d: Date = new Date()): string {
  return dateStampLocal(d) + folderNameFromTime(d)
}

/** Local calendar date stamp YYYYMMDD */
export function dateStampLocal(d: Date = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

/**
 * Allocate a unique folder name inside dateDirAbs.
 * Starts with `base`, collides → `${base}_2`, `${base}_3`, …
 * Throws if >10000 attempts exhausted.
 */
export function allocateFolder(dateDirAbs: string, base: string): string {
  let candidate = base
  let n = 1

  while (existsSync(join(dateDirAbs, candidate))) {
    n++
    if (n > 10000) {
      throw new Error(`allocateFolder overflow in ${dateDirAbs} base="${base}"`)
    }
    candidate = `${base}_${n}`
  }

  return candidate
}

/**
 * Reject path separators, "..", empty, non-string — light mirror of
 * workflow id safety without the full id-format regex.
 */
export function assertSafeSessionId(id: string): string {
  if (typeof id !== 'string' || !id || id.length > 128) {
    throw new Error('Invalid session id')
  }
  if (id.includes('..') || /[/\\]/.test(id)) {
    throw new Error('Invalid session id')
  }
  return id
}
