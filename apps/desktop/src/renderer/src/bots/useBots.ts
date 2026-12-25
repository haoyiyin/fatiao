/**
 * #252 — the renderer's bot list, loaded from the host registry.
 *
 * `refresh` is stable so `AppShell` can hand it to the `bots:changed` push
 * (#255) without re-subscribing on every render. Errors are swallowed into an
 * empty list plus a one-shot warn: the rail must never be the thing that breaks
 * boot because a pre-#248 data root has no `bots.json` yet (host seeds `default`
 * on first read anyway).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useSession } from '../state/SessionContext'
import { DEFAULT_BOT_ID } from '../state/mainChat'

export interface BotsSnapshot {
  bots: BotRecord[]
  loading: boolean
  refresh: () => void
}

function ok<T>(raw: unknown): T | null {
  if (raw && typeof raw === 'object' && (raw as { ok?: unknown }).ok === true) {
    return ((raw as { value?: T }).value ?? null) as T | null
  }
  return null
}

/* #268:DELETE-BOT-FALLBACK:START — `botDeleteEdgeCases.selfcheck.mjs` imports this block verbatim. */
/**
 * #268 — which bot the renderer has to fall back to after a re-list, or `null`
 * when the selected one is still there.
 *
 * A bot deleted by anything other than this window (an agent tool's `bots:delete`,
 * a plugin) reaches the renderer ONLY as a `bots:changed` push: there is no
 * `onDeleted` callback on that path. Without this, the rail keeps a bot the
 * registry no longer has and the composer keeps sending with `main_<deadBot>` — a
 * session the cascade already deleted on disk.
 *
 * `prevIds` is the list being replaced: on the FIRST load it is empty, nothing is
 * known to have gone away, so nothing is switched.
 */
export function botDeletedFallback(
  current: string | undefined,
  prevIds: readonly string[],
  next: readonly { id: string }[],
): string | null {
  const wanted = current || DEFAULT_BOT_ID
  if (!prevIds.includes(wanted)) return null
  if (next.some((bot) => bot.id === wanted)) return null
  if (next.length === 0) return null
  return next.some((bot) => bot.id === DEFAULT_BOT_ID) ? DEFAULT_BOT_ID : next[0].id
}
/* #268:DELETE-BOT-FALLBACK:END */

export function useBots(): BotsSnapshot {
  const { store, dispatch } = useSession()
  const [bots, setBots] = useState<BotRecord[]>([])
  const [loading, setLoading] = useState(true)
  // Late responses for a superseded refresh must not win.
  const seq = useRef(0)
  const alive = useRef(true)
  /** Ids from the list a refresh is replacing (the `prevIds` of the fallback). */
  const knownIds = useRef<string[]>([])
  const activeBotId = useRef<string | undefined>(undefined)
  activeBotId.current = store.activeBotId

  const refresh = useCallback(() => {
    const mine = ++seq.current
    void Promise.resolve(window.api.bots.list())
      .then((botsRaw) => {
        if (!alive.current || mine !== seq.current) return
        const nextBots = ok<BotRecord[]>(botsRaw)
        if (nextBots) {
          // #268 — a bot that vanished from the registry takes its sub-sessions with
          // it: land on `default`'s main chat instead of keeping a dead one selected.
          const fallback = botDeletedFallback(activeBotId.current, knownIds.current, nextBots)
          knownIds.current = nextBots.map((bot) => bot.id)
          setBots(nextBots)
          if (fallback) dispatch({ type: 'session/setActiveBot', botId: fallback })
        }
      })
      .catch((err) => console.warn('[bots] list failed', err))
      .finally(() => {
        if (alive.current && mine === seq.current) setLoading(false)
      })
    // `dispatch` is the reducer's stable dispatch; `refresh` must stay stable for
    // `AppShell`'s `bots:changed` subscription.
  }, [dispatch])

  useEffect(() => {
    alive.current = true
    refresh()
    return () => {
      alive.current = false
    }
  }, [refresh])

  return { bots, loading, refresh }
}

export default useBots
