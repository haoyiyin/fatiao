import type { Session, SessionsStore } from '../types/session'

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
 * - When `normals.length <= maxSessions` nothing is trimmed and the original
 *   store is returned by identity.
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
  const normals = store.sessions.filter((s) => !isBackgroundSessionId(s.id))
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

  const keptIds = new Set([...keptNormals, ...autos].map((s) => s.id))
  return {
    ...store,
    sessions: [...keptNormals, ...autos],
    activeSessionId:
      store.activeSessionId && keptIds.has(store.activeSessionId)
        ? store.activeSessionId
        : keptNormals[0]?.id ?? null,
  }
}
