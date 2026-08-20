import type { SessionAction } from '../types/session'

// Sessions already warmed (or currently warming) — double focus must not double-spawn.
const warmed = new Set<string>()
/** Hero has no sessionId yet; focus+first-key would otherwise create two UUIDs. */
let creatingNew: string | null = null

export function requestComposerWarmup(args: {
  activeSessionId: string | null
  dispatch: (a: SessionAction) => void
}): void {
  void (async () => {
    let sid = args.activeSessionId
    if (!sid) {
      if (!creatingNew) {
        creatingNew = crypto.randomUUID()
        // session/create makes it active — first send reuses this id instead of creating a second one.
        args.dispatch({ type: 'session/create', sessionId: creatingNew, modelOverride: null })
      }
      sid = creatingNew
    }
    if (warmed.has(sid)) return
    warmed.add(sid)
    try {
      const dirRes = (await window.api.sessionEnsureDir({ sessionId: sid, firstMessage: '' })) as {
        ok?: boolean
      }
      if (!dirRes?.ok) throw new Error('sessionEnsureDir failed')
    } catch {
      // Fail-open: drop the mark so a later keystroke/send retries ensureDir.
      warmed.delete(sid)
      return
    }
    window.api.agentWarmup({ sessionId: sid }).catch(() => {})
  })()
}
