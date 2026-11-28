import type { Session, SessionsStore } from '../types/session'
import { isMainChat } from './mainChat'

/**
 * Display-layer cap for the session-list sidebar.
 *
 * IMPORTANT — this function only shortens the LIST. It must NEVER delete a
 * session directory on disk. The list cap is a UI policy ("keep the sidebar
 * readable"), not a license to destroy user data. Deletion is a user-initiated
 * action (LeftSidebar → session:deleteDir) and must stay there.
 *
 * Historical bug (round10-F): capSessions fire-and-forget called
 * `window.api.sessionDeleteDir` for every user session trimmed past the cap.
 * That deleted real session directories (including, via the activeSessionId
 * gap, the session the user currently had open) and — combined with app exit
 * between rmSync and the index write — produced ghost index entries that made
 * deleted sessions "come back" after a restart. The delete call is gone; this
 * module stays PURE so a test can prove zero deletion side-effects.
 */
export const MAX_SESSIONS = 50

export interface SessionCapOptions {
  maxSessions?: number
}

/**
 * Trim the session list to at most `maxSessions` user sessions.
 *
 * - Automation-history sessions (`auto_sess_*`) and automation plugin runs
 *   (`plugin_sess_*`) never compete for the cap.
 * - The active session is pinned BEFORE sorting/slicing, so it survives even
 *   when its `updatedAt` ranks below the cap (an old session the user has open
 *   right now). It is moved to the front of the kept list — a harmless display
 *   reorder, since the active session is what the user is looking at.
 * - 主 chat（`MAIN_CHAT_ID`）与 active 同一层含义，但更强：它先摘出来、裁完放回
 *   kept 首位，而且**不占** maxSessions 名额，所以永远不会被列表裁剪掉。
 * - When the (main-exempt) `normals.length <= maxSessions` nothing is trimmed
 *   and the original store is returned by identity.
 */
/** Background (automation/plugin) history never competes for the user cap. */
export const MAX_BACKGROUND_SESSIONS = 50

/**
 * Host-generated background session ids (legacy scheduler `auto_sess_*`,
 * automation pack runs `plugin_sess_*`). They never compete for the 50-user
 * display cap, but they are bounded by MAX_BACKGROUND_SESSIONS so the sidebar
 * and localStorage cannot grow without limit over months of runs. New
 * background-id conventions belong in this predicate.
 */
export function isBackgroundSessionId(id: string): boolean {
  return typeof id === 'string' && (id.startsWith('auto_sess_') || id.startsWith('plugin_sess_'))
}

export function capSessions(store: SessionsStore, opts: SessionCapOptions = {}): SessionsStore {
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS

  // Bound the background list too: exempt from the USER cap, but capped so the
  // display list and localStorage stay finite (disk keeps every run; only the
  // list is trimmed). Newest wins.
  const background = store.sessions
    .filter((s) => isBackgroundSessionId(s.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const autos = background.slice(0, MAX_BACKGROUND_SESSIONS)
  const allNormals = store.sessions.filter((s) => !isBackgroundSessionId(s.id))

  // 主 chat 永远保留，而且**不占** maxSessions 的用户名额（spec §3 A4）。做法与下面
  // 「active session pinned」完全一致：先摘出来，裁完再放回 kept 首位，所以就算
  // 用户会话涨到 50 条以外，主 chat 也绝不会从列表／持久化里消失。
  // #249：每个 Bot 都有一条主 chat，**全部**都要钉住 —— 只钉第一条会让别的 Bot 的
  // 主 chat 被当普通会话裁掉（下次切过去就丢上下文页缓存）。
  const mainChats = allNormals.filter((s) => isMainChat(s.id))
  const normals = mainChats.length > 0 ? allNormals.filter((s) => !isMainChat(s.id)) : allNormals
  if (normals.length <= maxSessions && autos.length === background.length) return store

  const sorted = [...normals].sort((a, b) => b.updatedAt - a.updatedAt)

  // Pin the active session: pull it out of the sorted list and put it first so
  // the slice below can never drop it, even when it sorts past the cap.
  const activeIdx = sorted.findIndex((s) => s.id === store.activeSessionId)
  let keptNormals: Session[]
  if (activeIdx >= 0) {
    const active = sorted[activeIdx]
    keptNormals = [active, ...sorted.filter((_, i) => i !== activeIdx).slice(0, maxSessions - 1)]
  } else {
    keptNormals = sorted.slice(0, maxSessions)
  }
  // 主 chat 放回 kept 首位（active 的 pinning 仍排在它之后的用户会话里）。
  if (mainChats.length > 0) keptNormals = [...mainChats, ...keptNormals]

  const keptIds = new Set([...keptNormals, ...autos].map((s) => s.id))
  return {
    ...store,
    sessions: [...keptNormals, ...autos],
    activeSessionId:
      store.activeSessionId && keptIds.has(store.activeSessionId)
        ? store.activeSessionId
        : keptNormals.find((s) => !isMainChat(s.id))?.id ?? keptNormals[0]?.id ?? null,
  }
}
