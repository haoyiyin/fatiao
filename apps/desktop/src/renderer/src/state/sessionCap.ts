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
 * - Automation-history sessions (`auto_sess_*`) never compete for the cap.
 * - The active session is pinned BEFORE sorting/slicing, so it survives even
 *   when its `updatedAt` ranks below the cap (an old session the user has open
 *   right now). It is moved to the front of the kept list — a harmless display
 *   reorder, since the active session is what the user is looking at.
 * - When `normals.length <= maxSessions` nothing is trimmed and the original
 *   store is returned by identity.
 */
export function capSessions(store: SessionsStore, opts: SessionCapOptions = {}): SessionsStore {
  const maxSessions = opts.maxSessions ?? MAX_SESSIONS

  const autos = store.sessions.filter((s) => s.id.startsWith('auto_sess_'))
  const normals = store.sessions.filter((s) => !s.id.startsWith('auto_sess_'))
  if (normals.length <= maxSessions) return store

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
